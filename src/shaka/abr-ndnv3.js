import BandwidthEstimator from "./Ewma_Estimator";
import { consume } from "@ndn/endpoint";
import { fromUtf8 } from "@ndn/util";
import { MemoStatsManager } from "../ndn/MemoStatsManager";
import { LatencyMonitor } from "../ndn/LatencyMonitor";

/** Jumlah level bitrate (harus sama dengan Discrete(N) di training). */
const NUM_ACTIONS = 4;

/**
 * Target scaling throughput saat training (Mbps).
 * = max_bitrate × 1.5 = 3.40 × 1.5 = 5.10 Mbps.
 * Digunakan untuk menormalisasi throughput agar konsisten dengan training.
 */
const SCALE_TARGET_MBPS = 5.1;

/** Ambang buffer bawah (detik) — sama dengan LOW_BUFFER_THRESHOLD training. */
const LOW_BUFFER_THRESHOLD = 5.0;

/** Buffer maksimum yang digunakan untuk normalisasi (detik). */
const MAX_BUFFER_SECONDS = 30.0;

/** Buffer safety range untuk normalisasi safety_norm. */
const BUFFER_SAFETY_RANGE = 15.0;

/** Nilai CWND maksimum untuk normalisasi. */
const MAX_CWND = 100.0;

/** Nilai RTT maksimum untuk normalisasi (ms). */
const MAX_RTT_MS = 500.0;

/** Interval hysteresis minimum antar perpindahan bitrate (ms). */
const SETTLE_TIME_MS = 5000;

/** Timeout Interest NDN Memo (ms) — pendek agar tidak menghambat streaming. */
const NDN_MEMO_LIFETIME_MS = 100;
// const BUFFER_DELTA = bufferInSeconds < 10 ? 0.8 : 1.5;
// const THROUGHPUT_DELTA = bufferInSeconds < 10 ? 0.3 : 0.6;
// ─────────────────────────────────────────────────────────────────────────────
// MAIN CLASS
// ─────────────────────────────────────────────────────────────────────────────

export default class NdnAiAbrManagerv3 {
  constructor(player, NdnPlugin) {
    this.player_ = player;
    this.NdnPlugin_ = NdnPlugin;
    // Shaka internal
    this.switch_ = null;
    this.enabled_ = false;
    this.variants_ = [];
    this.playbackRate_ = 1;
    this.config_ = null;

    // State switching
    this.nextBestVariant_ = null;
    this.lastTimeChosenMs_ = 0;

    // Timing AI inference
    this.pendingAiStartTime = null;

    // Stats & monitoring
    this.MemoStatsManager_ = new MemoStatsManager();
    this.LatencyMonitor_ = new LatencyMonitor();

    // Bandwidth estimator (EWMA dual-speed)
    this.bandwidthEstimator_ = new BandwidthEstimator();

    // Cache stats NDN dari response filter
    this.lastNdnStats = { bytes: 0, timeMs: 0 };

    // Daftarkan response filter — dipasang sekali seumur hidup objek
    this._registerResponseFilter();

    // Koneksi WebSocket ke AI Bridge (server PPO)
    this._initBridgeSocket();
    // Init filter state
  }
  init(switchCallback) {
    this.switch_ = switchCallback;
  }
  stop() {
    this.switch_ = null;
    this.enabled_ = false;
    this.variants_ = [];
    this.playbackRate_ = 1;
  }
  release() {
    this.stop();
  }
  setVariants(variants) {
    const sorted = [...variants].sort((a, b) => a.bandwidth - b.bandwidth);
    const n = sorted.length;

    if (n >= NUM_ACTIONS) {
      // Ambil 4 titik yang tersebar merata dari seluruh daftar
      const step = (n - 1) / (NUM_ACTIONS - 1);
      this.variants_ = Array.from(
        { length: NUM_ACTIONS },
        (_, i) => sorted[Math.round(i * step)],
      );
    } else {
      // Jika manifest punya kurang dari 4 track, pakai semua
      this.variants_ = sorted;
    }

    console.log(
      "[ABR-NDN] Variants dipilih:",
      this.variants_.map(
        (v, i) => `[${i}] ${(v.bandwidth / 1e6).toFixed(2)} Mbps`,
      ),
    );
  }
  enable() {
    this.enabled_ = true;
    if (this.variants_.length) this._suggestStreams(false);
  }
  disable() {
    this.enabled_ = false;
  }
  trySuggestStreams() {}
  getBandwidthEstimate() {}
  setMediaElement(mediaElement) {}
  setCmsdManager(cmsdManager) {}
  playbackRateChanged(rate) {
    this.playbackRate_ = rate;
  }
  configure(config) {
    this.config_ = config;
  }

  // Nama NDN: kasar, untuk cache hit antar client
  _getCacheKey(rawState) {
    const b = rawState.buffer < 8 ? "low" : "high"; // 1 threshold saja
    const s = rawState.throughput < 2.5 ? "slow" : "fast"; // 1 threshold saja
    return `/ndn/abr/${b}/${s}`;
  }
  _updateBandwidthEstimator() {
    const { bytes, timeMs } = this.lastNdnStats;
    if (bytes > 0 && timeMs > 0) {
      this.bandwidthEstimator_.addSample(timeMs, bytes);
    }
  }
  _getBandwidthInfo() {
    const estimatedMbps = this.bandwidthEstimator_.getEstimate(500_000) / 1e6;
    const fastEst = this.bandwidthEstimator_.fast.getEstimate();
    const slowEst = this.bandwidthEstimator_.slow.getEstimate();
    const volRaw = Math.abs(fastEst - slowEst) / (slowEst + 1e-6);

    return {
      estimatedMbps,
      volatility: Math.min(volRaw, 1.0),
    };
  }
  _getTrackInfo() {
    const tracks = [...this.player_.getVariantTracks()].sort(
      (a, b) => a.bandwidth - b.bandwidth,
    );
    const activeIndex = tracks.findIndex((t) => t.active);
    const lastExecIndex = activeIndex !== -1 ? activeIndex : 0;

    return {
      lastBrNorm: lastExecIndex / (NUM_ACTIONS - 1), // dibagi 3.0
    };
  }
  _getBufferInfo() {
    const goal = this.player_.getConfiguration().streaming.bufferingGoal;
    const bufferInSeconds = this.player_.getBufferFullness() * goal;

    return {
      bufferInSeconds,
      bufferNorm: Math.min(bufferInSeconds / MAX_BUFFER_SECONDS, 1.0),
      safetyNorm: Math.min(
        Math.max(0, bufferInSeconds - LOW_BUFFER_THRESHOLD) /
          BUFFER_SAFETY_RANGE,
        1.0,
      ),
    };
  }
  _buildRawState(bufferInSeconds, estimatedMbps, ndnInternal) {
    return {
      buffer: bufferInSeconds,
      throughput: estimatedMbps,
      cwnd: ndnInternal.ca.cwnd,
    };
  }
  _buildObservations(
    bufferNorm,
    estimatedMbps,
    lastBrNorm,
    safetyNorm,
    volatility,
    ndnInternal,
  ) {
    return [
      bufferNorm,
      Math.min(estimatedMbps / SCALE_TARGET_MBPS, 1.0), // ← dibagi 5.10, bukan 10.0
      lastBrNorm, // ← dibagi 3.0, bukan 2.0
      safetyNorm,
      volatility,
      Math.min(ndnInternal.ca.cwnd / MAX_CWND, 1.0),
      Math.min(ndnInternal.rtte.sRtt / MAX_RTT_MS, 1.0),
    ];
  }
  _sendToBridge(payload) {
    if (this.bridgeSocket.readyState === WebSocket.OPEN) {
      this.bridgeSocket.send(JSON.stringify(payload));
    }
  }
  async _checkNdnMemo(memoName) {
    try {
      const data = await consume(memoName, {
        retx: 0,
        lifetime: NDN_MEMO_LIFETIME_MS,
      });

      const actionIndex = parseInt(fromUtf8(data.content));
      return isNaN(actionIndex) ? null : actionIndex;
    } catch {
      return null; // Cache miss atau Nack → lewati ke AI Bridge
    }
  }
  _handleNdnCacheHit(cachedAction, ndnDuration, memoName, now) {
    // Cache HIT — eksekusi langsung, tidak perlu ke AI
    this.MemoStatsManager_.recordResult(true);
    this.LatencyMonitor_.record("NDN", ndnDuration);

    // Eksekusi bitrate yang tersimpan
    this._applyAction(cachedAction, true);

    // Perbarui state internal agar tetap sinkron dengan keputusan terakhir
    this._updateDecisionState(memoName, cachedAction);

    console.log(`[NDN HIT] action: ${cachedAction} | ${memoName}`);
  }
  async _processNdnCache(cacheKey) {
    const ndnStart = performance.now();

    // Melakukan pengecekan ke layer NDN
    const cachedAction = await this._checkNdnMemo(cacheKey);

    const ndnDuration = performance.now() - ndnStart;

    if (cachedAction !== null) {
      // Menggunakan fungsi handler yang kita buat sebelumnya
      this._handleNdnCacheHit(cachedAction, ndnDuration, cacheKey, Date.now());
      return true;
    }

    return false;
  }
  _requestAiInference(memoName, stateData, now) {
    // 1. Guard Check: Jangan mengirim request jika yang lama belum selesai
    if (this.isWaitingAI) {
      console.log("[GUARD] Menunggu jawaban AI — request diabaikan.");
      return;
    }

    // 2. Lock & State Update: Kunci status segera setelah lolos guard
    this.isWaitingAI = true;
    this._updateDecisionState(memoName, null);

    // 3. Token Management: Gunakan token untuk validasi respon asinkron
    this.requestToken = (this.requestToken || 0) + 1;
    const token = this.requestToken;
    this.currentRequestToken = token;

    // 4. Data Preparation: Pastikan observasi sesuai dengan 7 dimensi di Python
    const observations = this._buildObservations(
      stateData.bufferNorm,
      stateData.estimatedMbps,
      stateData.lastBrNorm,
      stateData.safetyNorm,
      stateData.volatility,
      stateData.ndnInternal,
    );

    // 5. Execution: Kirim data ke Bridge
    this._sendToBridge({
      type: "INFERENCE_REQUEST",
      observations: observations,
      token: token,
      memoName,
    });
  }
  _updateDecisionState(memoName, action) {
    this.lastMemoName = memoName;

    // Jika timestamp tidak ada, gunakan Date.now() (milidetik absolut)
    this.lastDecisionTime = Date.now();

    if (action !== null && action !== undefined) {
      this.lastAction = action;
    }
  }
  chooseVariant() {
    return this.nextBestVariant_ || this.variants_[0];
  }
  _suggestStreams(force = false) {
    const now = Date.now();

    const elapsed = now - this.lastTimeChosenMs_;

    if (!force && elapsed < SETTLE_TIME_MS) return;

    const chosen = this.chooseVariant();
    if (!chosen || !this.switch_) return;

    const buffer = this._getBufferInfo().bufferInSeconds;

    const currentBw = this.currentVariant_?.bandwidth || 0;
    const nextBw = chosen.bandwidth;

    const isUpgrade = nextBw > currentBw;

    // 🔥 Buffer guard
    if (isUpgrade && buffer < 10) {
      console.log("[ABR] ⏳ Tahan upgrade, buffer belum cukup:", buffer);
      return;
    }

    this.lastTimeChosenMs_ = now;
    this.switch_(
      chosen,
      this.config_.clearBufferSwitch,
      this.config_.safeMarginSwitch,
    );
  }
  _applyAction(actionIndex, force = false) {
    // Validasi indeks agar tidak pernah melebihi jumlah variant
    const safeIndex = Math.max(
      0,
      Math.min(actionIndex, this.variants_.length - 1),
    );
    this.nextBestVariant_ = this.variants_[safeIndex];
    this._suggestStreams(force);
  }
  _registerResponseFilter() {
    this.player_
      .getNetworkingEngine()
      .registerResponseFilter((type, response) => {
        if (response.data && response.timeMs) {
          this.lastNdnStats = {
            bytes: response.data.byteLength,
            timeMs: response.timeMs,
          };
        }
      });
  }
  _initBridgeSocket() {
    // this.bridgeSocket = new WebSocket("wss://wss-bridge.ryvo.fun/ws/");
    this.bridgeSocket = new WebSocket("ws://192.168.1.43:5151/ws/");

    this.bridgeSocket.onopen = () =>
      console.log("[ABR-NDN] ✅ Terhubung ke AI Bridge");

    this.bridgeSocket.onerror = (err) =>
      console.error("[ABR-NDN] ❌ Error WebSocket Bridge:", err);

    this.bridgeSocket.onmessage = (message) => {
      try {
        const data = JSON.parse(message.data);
        this._onAiMessage(data);
      } catch (e) {
        console.warn("[ABR-NDN] Pesan Bridge tidak valid:", e);
      }
    };
  }
  _onAiMessage(data) {
    if (data.type !== "INFERENCE_RESULT") return;

    // ❌ Guard: kalau bukan response terakhir → abaikan
    if (data.token !== this.currentRequestToken) {
      console.log(`[AI] ⚠️ Stale response diabaikan (token ${data.token})`);
      return;
    }

    // Lepas lock
    this.isWaitingAI = false;

    const latency = performance.now() - this.pendingAiStartTime;
    this.LatencyMonitor_.record("AI", latency);

    // Update lastAction
    if (data.action !== undefined && data.action !== null) {
      this.lastAction = data.action;
    }

    console.log(
      `[AI] ✅ Jawaban diterima: action=${data.action} | latency=${latency.toFixed(0)}ms`,
    );

    this._applyAction(data.action, true);
  }
  async segmentDownloaded(
    deltaTimeMs,
    numBytes,
    allowSwitch,
    request,
    context,
  ) {
    this._updateBandwidthEstimator();
    if (!allowSwitch || !this.enabled_) return;
    const { estimatedMbps, volatility } = this._getBandwidthInfo();
    const { lastBrNorm } = this._getTrackInfo();
    const { bufferInSeconds, bufferNorm, safetyNorm } = this._getBufferInfo();
    const ndnInternal = this.NdnPlugin_.getInternals();
    const rawState = this._buildRawState(
      bufferInSeconds,
      estimatedMbps,
      ndnInternal,
    );
    const CacheKey = this._getCacheKey(rawState);
    const isHandledByNdn = await this._processNdnCache(CacheKey);
    if (isHandledByNdn) return;
    this.MemoStatsManager_.recordResult(false);
    this.pendingAiStartTime = performance.now();

    const stateData = {
      bufferNorm,
      estimatedMbps,
      lastBrNorm,
      safetyNorm,
      volatility,
      ndnInternal,
    };
    this._requestAiInference(CacheKey, stateData);
  }
}
