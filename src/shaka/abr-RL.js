import BandwidthEstimator from "./Ewma_Estimator";
import { consume } from "@ndn/endpoint";
import { fromUtf8 } from "@ndn/util";
import { MemoStatsManager } from "../ndn/MemoStatsManager";
import { LatencyMonitor } from "../ndn/LatencyMonitor";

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

/** Nilai RTT maksimum untuk normalisasi (ms). */
const MAX_RTT_MS = 500.0;

/** Interval hysteresis minimum antar perpindahan bitrate (ms). */
const SETTLE_TIME_MS = 5000;

/** Timeout Interest NDN Memo (ms) — pendek agar tidak menghambat streaming. */
// const BUFFER_DELTA = bufferInSeconds < 10 ? 0.8 : 1.5;
// const THROUGHPUT_DELTA = bufferInSeconds < 10 ? 0.3 : 0.6;
// ─────────────────────────────────────────────────────────────────────────────
// MAIN CLASS
// ─────────────────────────────────────────────────────────────────────────────

export default class RLAiAbrManagerv3 {
  constructor(player) {
    this.player_ = player;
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
    this.LatencyMonitor_ = new LatencyMonitor();

    // Bandwidth estimator (EWMA dual-speed)
    this.bandwidthEstimator_ = new BandwidthEstimator();

    // Cache stats NDN dari response filter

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
    };
  }
  _buildObservations(
    bufferNorm,
    estimatedMbps,
    lastBrNorm,
    safetyNorm,
    volatility,
  ) {
    // Memastikan replikasi np.clip(..., 0.0, 1.0) yang kokoh di semua lini
    return [
      bufferNorm, // Indeks 0: norm_buffer
      Math.min(Math.max(estimatedMbps / SCALE_TARGET_MBPS, 0.0), 1.0), // Indeks 1: norm_tp
      Math.min(Math.max(lastBrNorm, 0.0), 1.0), // Indeks 2: norm_exec
      Math.min(Math.max(safetyNorm, 0.0), 1.0), // Indeks 3: norm_safety
      Math.min(Math.max(volatility, 0.0), 1.0), // Indeks 4: norm_vol
    ];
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
    const rawState = this._buildRawState(bufferInSeconds, estimatedMbps);
    const stateData = {
      bufferNorm,
      estimatedMbps,
      lastBrNorm,
      safetyNorm,
      volatility,
    };
    const observations = this._buildObservations(stateData);

    const now = performance.now();
    const AI_THROTTLE_MS = 4000; // 🔒 Kunci batas: Maksimal hanya boleh tanya AI 4 detik
    // =============================================================================
    // LORONG 2: JALUR AI INFERENCE DENGAN RATE LIMITER WAKTU MUTLAK (ANTI-SPAM)
    // =============================================================================
  }
}
