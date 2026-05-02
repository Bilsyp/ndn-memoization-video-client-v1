/**
 * @file abr-ndn.js
 * @description ABR Manager berbasis AI + NDN Memo Cache untuk Shaka Player.
 *
 * Arsitektur Keputusan (Hybrid 2 Jalur):
 *   1. NDN Memo Cache  → cek cache di router NDN terdekat (latensi rendah)
 *   2. AI Bridge (RL)  → kirim observasi ke server PPO jika cache miss
 *
 * Kompatibel dengan model: hybrid_4bitrate_ndn_model
 *   - Action Space : Discrete(4) → indeks 0/1/2/3
 *   - Bitrate target: 240p / 360p / 480p / 720p
 *   - Observasi    : 7 dimensi (buffer, tp, lastBr, safety, vol, cwnd, rtt)
 *
 * PERUBAHAN dari versi 3-bitrate:
 *   - setVariants   : mengambil 4 track (bukan 3)
 *   - lastBrNorm    : dibagi 3.0 (n-1 = 3, bukan 2.0)
 *   - norm TP       : dibagi SCALE_TARGET = 5.10 (bukan 10.0)
 *   - Threshold quantized state disesuaikan dengan rentang TP baru
 *   - Threshold CWND quantized diturunkan (operasional lebih rendah)
 */

import BandwidthEstimator from "./Ewma_Estimator";
import { consume } from "@ndn/endpoint";
import { fromUtf8 } from "@ndn/util";
import { MemoStatsManager } from "../ndn/MemoStatsManager";
import { LatencyMonitor } from "../ndn/LatencyMonitor";

// ─────────────────────────────────────────────────────────────────────────────
// KONSTANTA — selaraskan dengan konfigurasi training Python
// ─────────────────────────────────────────────────────────────────────────────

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
const SWITCH_INTERVAL_MS = 5000;

/** Timeout Interest NDN Memo (ms) — pendek agar tidak menghambat streaming. */
const NDN_MEMO_LIFETIME_MS = 100;
// const BUFFER_DELTA = bufferInSeconds < 10 ? 0.8 : 1.5;
// const THROUGHPUT_DELTA = bufferInSeconds < 10 ? 0.3 : 0.6;
// ─────────────────────────────────────────────────────────────────────────────
// MAIN CLASS
// ─────────────────────────────────────────────────────────────────────────────
const COOLDOWN_MS = 2000; // Jeda minimum antar keputusan (ms)
const AI_LOCK_TIMEOUT = 4000; // Paksa lepas lock jika AI tidak jawab (ms)
export default class NdnAiAbrManager {
  /**
   * @param {shaka.Player} player - Instance Shaka Player.
   * @param {object} NdnPlugin   - Plugin NDN yang menyediakan getInternals().
   */
  constructor(player, NdnPlugin) {
    this.player_ = player;
    this.NdnPlugin_ = NdnPlugin;
    this._tpHistory = [];       // rolling window throughput
    this._TP_WINDOW = 3; 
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
    this.lastFilterThroughput = undefined;
    this.lastFilterBuffer = undefined;
    this.lastFilterMemoName = undefined;
    this.segmentCounter = 0;
  }

  // ───────────────────────────────────────────────────────────────────────────
  // INISIALISASI INTERNAL
  // ───────────────────────────────────────────────────────────────────────────

  /** Daftarkan filter respons jaringan untuk mengambil byte & waktu unduh. */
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

  /** Buka koneksi WebSocket ke server AI Bridge dan pasang event handler. */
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

  // ───────────────────────────────────────────────────────────────────────────
  // SHAKA ABR INTERFACE — metode wajib yang dipanggil Shaka Player
  // ───────────────────────────────────────────────────────────────────────────

  /** Dipanggil Shaka saat ABR Manager siap; menyimpan callback switch. */
  init(switchCallback) {
    this.switch_ = switchCallback;
  }

  /** Hentikan ABR (dipanggil saat playback berhenti). */
  stop() {
    this.switch_ = null;
    this.enabled_ = false;
    this.variants_ = [];
    this.playbackRate_ = 1;
  }

  /** Lepas semua resource (alias stop). */
  release() {
    this.stop();
  }

  /**
   * Terima daftar variant dari manifest, pilih tepat 4 track.
   *
   * Strategi pemilihan 4 track dari manifest yang bisa punya banyak track:
   *   - Indeks 0 : terendah  (240p)
   *   - Indeks 1 : rendah-menengah (360p)
   *   - Indeks 2 : menengah-atas   (480p)
   *   - Indeks 3 : tertinggi (720p)
   *
   * PERUBAHAN: sebelumnya hanya 3 track (Low/Mid/High).
   * Sekarang 4 track agar sesuai dengan Discrete(4) pada model.
   *
   * @param {Array} variants - Daftar variant dari manifest Shaka.
   */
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

  // Metode kosong yang diwajibkan interface Shaka ABR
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

  // ───────────────────────────────────────────────────────────────────────────
  // SEGMEN DOWNLOADED — titik masuk utama keputusan ABR
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Dipanggil Shaka setiap kali satu segmen selesai diunduh.
   * Alur: update estimator → bangun state → cek NDN Memo → atau kirim ke AI.
   */
  _getSmoothedTp(rawMbps) {
    this._tpHistory.push(rawMbps);
    if (this._tpHistory.length > this._TP_WINDOW)
      this._tpHistory.shift();
    return this._tpHistory.reduce((a, b) => a + b, 0) / this._tpHistory.length;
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

    // Inisialisasi state internal (aman dipanggil berulang)
    this.lastDecisionTime = this.lastDecisionTime ?? 0;
    this.isWaitingAI = this.isWaitingAI ?? false;
    this.lastMemoName = this.lastMemoName ?? null;
    this.lastAction = this.lastAction ?? null;
    this.aiLockTimer_ = this.aiLockTimer_ ?? null;


    // ── Lapis 1: GLOBAL LOCK ────────────────────────────────────────────────
    // Blokir total selama menunggu jawaban AI.
    // Lock ini di-reset di _onAiMessage() ATAU oleh aiLockTimer_ (safety net).

    // ── Lapis 2a: COOLDOWN ──────────────────────────────────────────────────
    const now = performance.now();
    const elapsed = now - this.lastDecisionTime;
    if (elapsed < COOLDOWN_MS) {
      console.log(
        `[GUARD] Cooldown aktif (${elapsed.toFixed(0)}ms < ${COOLDOWN_MS}ms).`,
      );
      return;
    }

    // ─── Kumpulkan state ────────────────────────────────────────────────────
    const { estimatedMbps: rawMbps, volatility } = this._getBandwidthInfo();
    const estimatedMbps = this._getSmoothedTp(rawMbps);  // ← pakai ini ke memoName
    const { lastExecIndex, lastBrNorm } = this._getTrackInfo();
    const { bufferInSeconds, bufferNorm, safetyNorm } = this._getBufferInfo();
    const ndnInternal = this.NdnPlugin_.getInternals();

    const rawState = this._buildRawState(
      bufferInSeconds,
      estimatedMbps,
      ndnInternal,
    );

    const memoName = this._getQuantizedMemoName(rawState);

    // ── Lapis 3: CATEGORY GATE ──────────────────────────────────────────────
    // Ini kunci anti-spam utama:
    // Selama kategori kuantisasi (memoName) tidak berubah DAN sudah ada
    // lastAction → pakai keputusan terakhir tanpa kirim request baru.
    //
    // Mengapa ini lebih baik dari delta numerik?
    //   - EWMA throughput selalu fluktuasi kecil → delta numerik mudah lolos
    //   - memoName hanya berubah jika kondisi benar-benar pindah kategori
    //     (misal: "mid" → "fast", atau "safe" → "panic")
    //   - Selama log menunjukkan nama sama (s14/full/fast/wide berulang)
    //     → tidak ada request baru yang dikirim

    if (memoName === this.lastMemoName && this.lastAction !== null) {
      console.log(
        `[GATE] State sama (${memoName}) → pakai lastAction: ${this.lastAction}`,
      );
      this._applyAction(this.lastAction, false); // false = hormati hysteresis
      return;
    }

    // State berubah — catat dan lanjut ke pengambilan keputusan
    console.log(`[GATE] State berubah: ${this.lastMemoName} → ${memoName}`);

    // ── NDN Cache Check ─────────────────────────────────────────────────────
    const ndnStart = performance.now();
    const cachedAction =  await this._checkNdnMemo(memoName);
    const ndnDuration = performance.now() - ndnStart;

    if (cachedAction !== null) {
      // Cache HIT — eksekusi langsung, tidak perlu ke AI
      this.MemoStatsManager_.recordResult(true);
      this.LatencyMonitor_.record("NDN", ndnDuration);

      this._applyAction(cachedAction, true);
      this._updateDecisionState(memoName, cachedAction, now);

      console.log(`[NDN HIT] action: ${cachedAction} | ${memoName}`);
      return;
    }

    // ── AI Request ──────────────────────────────────────────────────────────
    // Cache miss → kirim ke AI Bridge.
    // Set lock SEBELUM kirim agar tidak ada request lain masuk
    // selama menunggu jawaban (yang bisa memakan waktu 100–3000ms).

    this.MemoStatsManager_.recordResult(false);
    this.pendingAiStartTime = performance.now();
    if (this.isWaitingAI) {
      console.log("[GUARD] Menunggu jawaban AI — request diabaikan.");
      return;
    }
    this._updateDecisionState(memoName, null, now);
    this.isWaitingAI = true;

    // Safety net: paksa lepas lock setelah AI_LOCK_TIMEOUT ms
    // Mencegah lock permanen jika AI Bridge tidak pernah menjawab.
    if (this.aiLockTimer_) {
      clearTimeout(this.aiLockTimer_);
      this.aiLockTimer_ = null;
    }
    
    this.aiLockTimer_ = setTimeout(() => {
      if (this.isWaitingAI) {
        console.warn(`[LOCK] AI tidak jawab → lepas lock paksa.`);
        this.isWaitingAI = false;
      }
    }, AI_LOCK_TIMEOUT);

    this.requestToken = (this.requestToken || 0) + 1;
    const token = this.requestToken;

    // simpan token terakhir
    this.currentRequestToken = token;
    this._sendToBridge({
      type: "INFERENCE_REQUEST",
      observations: this._buildObservations(
        bufferNorm,
        estimatedMbps,
        lastBrNorm,
        safetyNorm,
        volatility,
        ndnInternal,
      ),
      memoName,
      raw: rawState,
      token,
    });
  }

  // ─── Method: _onAiMessage ────────────────────────────────────────────────────
  // WAJIB melepas isWaitingAI = false di sini!

  _onAiMessage(data) {
    if (data.type !== "INFERENCE_RESULT") return;

    // ❌ Guard: kalau bukan response terakhir → abaikan
    if (data.token !== this.currentRequestToken) {
      console.log(`[AI] ⚠️ Stale response diabaikan (token ${data.token})`);
      return;
    }

    // Lepas lock
    this.isWaitingAI = false;

    if (this.aiLockTimer_) {
      clearTimeout(this.aiLockTimer_);
      this.aiLockTimer_ = null;
    }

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

  // ─── Helper: _updateDecisionState ───────────────────────────────────────────
  // Catat state keputusan terakhir secara terpusat — dipanggil setelah
  // keputusan diambil (baik dari cache maupun AI).

  _updateDecisionState(memoName, action, timestamp) {
    this.lastMemoName = memoName;
    this.lastDecisionTime = timestamp ?? performance.now();
    if (action !== null && action !== undefined) {
      this.lastAction = action;
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // EKSEKUSI SWITCHING
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Terapkan aksi (indeks bitrate) ke player.
   * @param {number}  actionIndex - Indeks 0–3 yang dikembalikan model/cache.
   * @param {boolean} force       - Lewati hysteresis interval jika true.
   */
  _applyAction(actionIndex, force = false) {
    // Validasi indeks agar tidak pernah melebihi jumlah variant
    const safeIndex = Math.max(
      0,
      Math.min(actionIndex, this.variants_.length - 1),
    );
    this.nextBestVariant_ = this.variants_[safeIndex];
    this._suggestStreams(force);
  }

  /**
   * Eksekusi perpindahan variant dengan hysteresis.
   * @param {boolean} force - Jika true, lewati cek interval 5 detik.
   */
  _suggestStreams(force = false) {
    const now = Date.now();

    const elapsed = now - this.lastTimeChosenMs_;
    const SETTLE_TIME_MS = 2000;

    if (!force && elapsed < SWITCH_INTERVAL_MS) return;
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
    this.switch_(chosen,    
      this.config_.clearBufferSwitch,
      this.config_.safeMarginSwitch, );
  }
  chooseVariant() {
    return this.nextBestVariant_ || this.variants_[0];
  }

  // ───────────────────────────────────────────────────────────────────────────
  // NDN MEMO CACHE
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Kirim Interest NDN untuk mengambil aksi dari cache router.
   * Lifetime pendek (100ms) agar tidak memblokir streaming jika miss.
   *
   * @param {string} memoName - Nama NDN Interest (quantized state key).
   * @returns {number|null}   - Indeks aksi jika hit, null jika miss/error.
   */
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

  // ───────────────────────────────────────────────────────────────────────────
  // ESTIMASI BANDWIDTH
  // ───────────────────────────────────────────────────────────────────────────

  /** Update EWMA estimator dengan data unduhan segmen terakhir. */
  _updateBandwidthEstimator() {
    const { bytes, timeMs } = this.lastNdnStats;
    if (bytes > 0 && timeMs > 0) {
      this.bandwidthEstimator_.addSample(timeMs, bytes);
    }
  }

  /**
   * Ambil estimasi bandwidth dan volatilitas saat ini.
   * @returns {{ estimatedMbps: number, volatility: number }}
   */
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

  // ───────────────────────────────────────────────────────────────────────────
  // INFO TRACK & BUFFER
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Ambil indeks track aktif dan normalisasinya.
   *
   * PERUBAHAN: lastBrNorm sekarang dibagi (NUM_ACTIONS - 1) = 3.0.
   * Sebelumnya dibagi 2.0 (untuk 3 track). Ini harus konsisten
   * dengan norm_exec di training Python.
   *
   * @returns {{ lastExecIndex: number, lastBrNorm: number }}
   */
  _getTrackInfo() {
    const tracks = [...this.player_.getVariantTracks()].sort(
      (a, b) => a.bandwidth - b.bandwidth,
    );
    const activeIndex = tracks.findIndex((t) => t.active);
    const lastExecIndex = activeIndex !== -1 ? activeIndex : 0;

    return {
      lastExecIndex,
      lastBrNorm: lastExecIndex / (NUM_ACTIONS - 1), // dibagi 3.0
    };
  }

  /**
   * Ambil informasi buffer dan normalisasinya.
   * @returns {{ bufferInSeconds: number, bufferNorm: number, safetyNorm: number }}
   */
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

  /**
   * Hitung grup segmen berdasarkan posisi playhead (per 10 detik).
   * @returns {number}
   */
  _getSegmentGroup() {
    const dateObj = this.player_.getPlayheadTimeAsDate();
    const totalSeconds = Math.floor(dateObj.getTime() / 1000);
    return Math.floor(totalSeconds / 10);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // STATE BUILDER
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Bangun state mentah untuk pembuatan kunci NDN Memo.
   * @returns {{ buffer, throughput, cwnd, segment }}
   */
  _buildRawState(bufferInSeconds, estimatedMbps, ndnInternal) {
    return {
      buffer: bufferInSeconds,
      throughput: estimatedMbps,
      cwnd: ndnInternal.ca.cwnd,
      //   segment: segmentGroup, // opsional, bisa diabaikan jika tidak digunakan dalam kuantisasi
    };
  }

  /**
   * Bangun vektor observasi 7-dimensi untuk dikirim ke model RL.
   *
   * Dimensi (harus identik dengan _get_normalized_obs di Python):
   *   [0] bufferNorm   = buffer / 30.0
   *   [1] tpNorm       = estimatedMbps / SCALE_TARGET (5.10) ← PERUBAHAN
   *   [2] lastBrNorm   = lastExecIndex / 3.0            ← PERUBAHAN
   *   [3] safetyNorm   = (buffer - 5) / 15.0
   *   [4] volatility   = |fast - slow| / slow (EWMA)
   *   [5] cwndNorm     = cwnd / 100.0
   *   [6] rttNorm      = sRtt / 500.0
   *
   * @returns {number[]} Array 7 elemen dalam rentang [0, 1].
   */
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

  // ───────────────────────────────────────────────────────────────────────────
  // NDN MEMO KEY GENERATOR
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Kuantisasi state menjadi nama NDN Interest (string hirarkis).
   * Format: /ndn/memo/s{segmen}/{buffer}/{speed}/{cwnd}
   *
   * Threshold disesuaikan dengan rentang operasional baru:
   *   - Throughput maks ~5.10 Mbps (bukan 12 Mbps)
   *   - CWND operasional lebih rendah karena TP lebih kecil
   *
   * PERUBAHAN threshold vs versi lama:
   *   throughput : < 2 / < 6     → < 1.5 / < 3.5
   *   cwnd       : < 15 / < 45   → < 10 / < 30
   *
   * @param {{ buffer, throughput, cwnd, segment }} rawState
   * @returns {string} Nama NDN Interest.
   */
  _getQuantizedMemoName(rawState) {
    // Hysteresis: gunakan lastBufferCat untuk mencegah osilasi di batas
    const prev = this._lastBufferCat;
    let bufferCat;
  
    if (!prev || prev === 'panic') {
      bufferCat = rawState.buffer < 6   ? 'panic'
                 : rawState.buffer < 11 ? 'safe' : 'full';
    } else if (prev === 'safe') {
      // Perlu turun ke 4.5 untuk jadi panic, naik ke 11.5 untuk jadi full
      bufferCat = rawState.buffer < 4.5  ? 'panic'
                 : rawState.buffer < 11.5 ? 'safe' : 'full';
    } else { // full
      bufferCat = rawState.buffer < 4.5 ? 'panic'
                 : rawState.buffer < 9  ? 'safe' : 'full';
    }
  
    this._lastBufferCat = bufferCat;
  
    const speedCat = rawState.throughput < 1.5 ? 'slow'
                   : rawState.throughput < 3.5  ? 'mid' : 'fast';
    const cwndCat  = rawState.cwnd < 10 ? 'congested'
                   : rawState.cwnd < 30  ? 'stable' : 'wide';
  
    return `/ndn/memo/${bufferCat}/${speedCat}/${cwndCat}`;
  }

  // ───────────────────────────────────────────────────────────────────────────
  // KOMUNIKASI AI BRIDGE
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Kirim payload ke AI Bridge via WebSocket.
   * @param {object} payload - Data yang akan dikirim (akan di-JSON.stringify).
   */
  _sendToBridge(payload) {
    if (this.bridgeSocket.readyState === WebSocket.OPEN) {
      this.bridgeSocket.send(JSON.stringify(payload));
    }
  }
}
