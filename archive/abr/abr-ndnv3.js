import BandwidthEstimator from "./Ewma_Estimator";
import { consume } from "@ndn/endpoint";
import { fromUtf8 } from "@ndn/util";
import { MemoStatsManager } from "../ndn/MemoStatsManager";
import { LatencyMonitor } from "../ndn/LatencyMonitor";

// const WS_SOCKET_COONECTION_URL = "wss://bridge.ryvo.fun/ws/";
const WS_SOCKET_COONECTION_URL = "ws://192.168.1.13:5151/ws";
/** Jumlah level bitrate (harus sama dengan Discrete(N) di training). */
const NUM_ACTIONS = 4;

/**
 * Target scaling throughput saat training (Mbps).
 * = max_bitrate × 1.5 = 3.40 × 1.5 = 5.10 Mbps.
 * Digunakan untuk menormalisasi throughput agar konsisten dengan training.
 */
const SCALE_TARGET_MBPS = 5.1;

/** Ambang buffer bawah (detik) — sama dengan LOW_BUFFER_THRESHOLD training. */
const LOW_BUFFER_THRESHOLD = 15.0;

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
    // =============================================================================
    // ANTIDOTE UNTUK KLIK ACAK USER (SEEKING RESET BUTTON)
    // =============================================================================
    const videoElement = this.player_.getMediaElement();
    if (videoElement) {
      videoElement.addEventListener("seeking", () => {
        console.log(
          "[ABR] ↩️ User melakukan seeking/klik durasi! Flush semua gembok dan timer AI.",
        );

        // Hancurkan semua bentuk kuncian secara paksa
        this.isWaitingAI = false;
        this.lastAiRequestTimeMs = 0; // Izinkan langsung minta AI tanpa antre 4 detik

        // Bersihkan sisa timer yang sedang berjalan
        if (this.aiSafetyTimeoutTimer) {
          clearTimeout(this.aiSafetyTimeoutTimer);
          this.aiSafetyTimeoutTimer = null;
        }
      });
    }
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

  // =============================================================================
  // MODIFIKASI RE-DESIGN RUANG NAMA NDN (MULTI-TIER QUANTIZATION)
  // =============================================================================
  _getCacheKey(rawState) {
    const buffer = rawState.buffer;
    const tp = rawState.throughput;

    // 1. KLUSTERISASI BUFFER (Berdasarkan Batas Kritis Teoretis Agen)
    let bufferBucket = "safe";
    if (buffer <= 5.1) {
      bufferBucket = "panic";
    } else if (buffer > 5.1 && buffer <= 15.0) {
      bufferBucket = "low";
    } else if (buffer > 15.0 && buffer <= 25.0) {
      bufferBucket = "safe";
    } else {
      bufferBucket = "abundant";
    }

    // 2. KLUSTERISASI THROUGHPUT (Diselaraskan dengan Spesifikasi 4 Bitrate Track)
    let tpBucket = "good";
    if (tp < 1.2) {
      tpBucket = "critical";
    } else if (tp >= 1.2 && tp < 2.3) {
      tpBucket = "fair";
    } else if (tp >= 2.3 && tp < 3.8) {
      tpBucket = "good";
    } else {
      tpBucket = "excellent";
    }

    // Hasil Akhir menciptakan 4 x 4 = 16 Kombinasi Nama Unik yang Presisi
    return `/ndn/memo/${bufferBucket}/${tpBucket}`;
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
    console.log(tracks);
    const lastExecIndex = activeIndex !== -1 ? activeIndex : 0;

    return {
      lastBrNorm: lastExecIndex / (NUM_ACTIONS - 1), // dibagi 3.0
      lastExecIndex,
    };
  }
  _getBufferInfo() {
    const goal = this.player_.getConfiguration().streaming.bufferingGoal;
    const bufferInSeconds = this.player_.getBufferFullness() * goal;

    // Hitung rasio dasar linear terlebih dahulu
    const linearRatio = Math.min(
      Math.max(bufferInSeconds / MAX_BUFFER_SECONDS, 0.0),
      1.0,
    );

    return {
      bufferInSeconds,
      // ⭐ BINTANG 5: Inject fungsi kuadratik pangkat 2 agar sensitivitas gradien tajam!
      bufferNorm: Math.pow(linearRatio, 2),

      // ⭐ BINTANG 4: Menghitung jarak aman di atas 15 detik secara presisi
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
    // Memastikan replikasi np.clip(..., 0.0, 1.0) yang kokoh di semua lini
    return [
      bufferNorm, // Indeks 0: norm_buffer
      Math.min(Math.max(estimatedMbps / SCALE_TARGET_MBPS, 0.0), 1.0), // Indeks 1: norm_tp
      Math.min(Math.max(lastBrNorm, 0.0), 1.0), // Indeks 2: norm_exec
      Math.min(Math.max(safetyNorm, 0.0), 1.0), // Indeks 3: norm_safety
      Math.min(Math.max(volatility, 0.0), 1.0), // Indeks 4: norm_vol
      Math.min(Math.max(ndnInternal.ca.cwnd / MAX_CWND, 0.0), 1.0), // Indeks 5: norm_cwnd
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
  _requestAiInference(memoName, stateData) {
    // 1. Guard Check: Tolak HANYA jika memang benar-benar ada request lama yang masih mengambang di jaringan WS
    if (this.isWaitingAI) {
      console.log("[GUARD] Menunggu jawaban AI — request diabaikan.");
      return;
    }

    // 2. TOKEN & DATA MANAGEMENT (Dijalankan SEBELUM mengunci gembok)
    this.requestToken = (this.requestToken || 0) + 1;
    const token = this.requestToken;
    this.currentRequestToken = token;

    const observations = this._buildObservations(
      stateData.bufferNorm,
      stateData.estimatedMbps,
      stateData.lastBrNorm,
      stateData.safetyNorm,
      stateData.volatility,
      stateData.ndnInternal,
    );

    // 3. LOCK RESMI: Kunci gembok TEPAT sebelum masuk ke blok pengiriman!
    this.isWaitingAI = true;
    this._updateDecisionState(memoName, null);

    // 4. TIMEOUT ANTI-DEADLOCK (Jaring Pengaman jika paket WS hilang)
    if (this.aiSafetyTimeoutTimer) {
      clearTimeout(this.aiSafetyTimeoutTimer);
    }
    this.aiSafetyTimeoutTimer = setTimeout(() => {
      if (this.isWaitingAI && this.currentRequestToken === token) {
        console.warn(
          `[ANTI-DEADLOCK] Token #${token} timeout. Paksa buka gembok.`,
        );
        this.isWaitingAI = false;
      }
    }, 2500);

    // 5. EXECUTION BLOCK: Menembak data bersih ke Bridge
    try {
      this._sendToBridge({
        type: "INFERENCE_REQUEST",
        observations: observations,
        token: token,
        memoName,
      });
      console.log(
        `[AI] 🚀 Jalur Bersih! Berhasil mengirim request dengan token #${token}`,
      );
    } catch (error) {
      console.error(
        "[BRIDGE ERROR] Gagal kirim ke AI Bridge, langsung buka gembok:",
        error,
      );
      this.isWaitingAI = false;
      if (this.aiSafetyTimeoutTimer) {
        clearTimeout(this.aiSafetyTimeoutTimer);
      }
    }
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
    this.bridgeSocket = new WebSocket(WS_SOCKET_COONECTION_URL);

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

    // 1. Ekstraksi Sensor Sensor Mentah
    const { estimatedMbps, volatility } = this._getBandwidthInfo();
    const { lastBrNorm } = this._getTrackInfo();
    const { bufferInSeconds, bufferNorm, safetyNorm } = this._getBufferInfo();
    const ndnInternal = this.NdnPlugin_.getInternals();

    // =============================================================================
    // JARING PENGAMAN MUTLAK: REM DARURAT (PANIC MODE LOCAL)
    // =============================================================================
    if (bufferInSeconds <= 5.1) {
      console.log(
        "[ABR] 🚨 Panic! Buffer kritis di bawah 5.1s. Paksa turun kelas lokal tanpa AI.",
      );
      this._applyAction(0, true); // Langsung potong ke resolusi terendah (Varian 0)
      return;
    }

    // 2. Siapkan data untuk ruang nama dan inferensi
    const rawState = this._buildRawState(
      bufferInSeconds,
      estimatedMbps,
      ndnInternal,
    );
    const CacheKey = this._getCacheKey(rawState);
    const stateData = {
      bufferNorm,
      estimatedMbps,
      lastBrNorm,
      safetyNorm,
      volatility,
      ndnInternal,
    };

    const now = performance.now();
    const AI_THROTTLE_MS = 4000; // 🔒 Kunci batas: Maksimal hanya boleh tanya AI 4 detik sekali!
    // =============================================================================
    // LORONG 1: EVALUASI CACHE NDN
    // =============================================================================
    const isHandledByNdn = await this._processNdnCache(CacheKey);

    if (isHandledByNdn) {
      console.log("[ABR] Cache NDN menangani keputusan.");

      // Ambil data track aktif dan indeks resolusi saat ini
      const { lastExecIndex } = this._getTrackInfo(); // Pastikan fungsi ini mengembalikan indeks (0-3)
      const currentBwMbps = (this.currentVariant_?.bandwidth || 0) / 1e6;

      // KUNCI AMAN: Hitung Surge Bypass dengan syarat ketat
      // 1. currentBwMbps harus > 0 (bukan kondisi startup kosong)
      // 2. Internet saat ini harus melesat 2.2x lipat dari track sekarang
      // 3. Resolusi saat ini BELUM mencapai kasta tertinggi (720p / Indeks 3)
      // const isSurge =  currentBwMbps > 0 &&
      //   estimatedMbps > currentBwMbps * 2.2 &&
      //   lastExecIndex < 3;

      // const isThrottleExpired =
      //     !this.lastAiRequestTimeMs ||
      //     now - this.lastAiRequestTimeMs >= AI_THROTTLE_MS;

      //   if (isSurge && isThrottleExpired) {
      //     console.log(
      //       "[ABR] 🚀 Surge detected! Kondisi memenuhi syarat, dobrak cache untuk upgrade ke 720p.",
      //     );
      //     // Lolos ke bawah (Lorong 2) untuk meminta kalkulasi ulang dari AI Agent
      //   } else {
      //     // Jika tidak memenuhi syarat lonjakan radikal, kunci keputusan cache dan langsung KELUAR!
      //     return;
      //   }
      // } else {
      //   console.log("[ABR] Cache NDN tidak ada hasil, lanjut ke AI.");
      // }

      // =============================================================================
      // LORONG 2: JALUR AI INFERENCE DENGAN RATE LIMITER WAKTU MUTLAK (ANTI-SPAM)
      // =============================================================================
      if (this.isWaitingAI) return;

      if (
        this.lastAiRequestTimeMs &&
        now - this.lastAiRequestTimeMs < AI_THROTTLE_MS
      ) {
        return;
      }

      // Hanya catat statistika MISS jika sistem benar-benar tidak ditangani oleh NDN sejak awal
      if (!isHandledByNdn) {
        this.MemoStatsManager_.recordResult(false);
      }

      this.lastAiRequestTimeMs = now;
      this.pendingAiStartTime = performance.now();

      // Jalankan inferensi ke Python secara aman
      this._requestAiInference(CacheKey, stateData);
    }
  }
}
