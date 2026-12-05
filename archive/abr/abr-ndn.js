import BandwidthEstimator from "./Ewma_Estimator";
import { consume } from "@ndn/endpoint";
import { fromUtf8 } from "@ndn/util";
import { MemoStatsManager } from "../ndn/MemoStatsManager";
import { LatencyMonitor } from "../ndn/LatencyMonitor";
// import { StabilityMonitor } from "../ndn/StabilityMonitor";
export default class NdnAiAbrManager {
  constructor(player, NdnPlugin) {
    this.player_ = player;
    this.NdnPlugin_ = NdnPlugin;
    this.switch_ = null;
    this.enabled_ = false;
    this.variants_ = [];
    this.playbackRate_ = 1;
    this.config_ = null;
    this.cwndHistory = [];
    this.segmentCounter = 0;
    this.nextBestVariant = null;
    this.pendingAiStartTime = null;
    this.MemoStatsManager_ = new MemoStatsManager();
    this.LatencyMonitor_ = new LatencyMonitor();
    // this.StabilityMonitor_ = new StabilityMonitor();
    // this.bridgeSocket = new WebSocket("wss://bridge.ryvo.fun/ws/");
    this.bridgeSocket = new WebSocket("ws://192.168.1.15:5151/ws/");

    this.bridgeSocket.onopen = () => console.log("✅ Terhubung ke AI Bridge");
    this.bridgeSocket.onerror = (err) => console.error("❌ Error Bridge:", err);
    this.bridgeSocket.onmessage = (message) => {
      const data = JSON.parse(message.data);
      // this.StabilityMonitor_.checkAdaptation(data.action);
      this.onAiMessage(data);
    };

    this.lastNdnStats = { bytes: 0, timeMs: 0 }; // Tempat menyimpan data sementara
    this.tpHistory = [];

    // PASANG FILTER DI SINI (Cukup sekali seumur hidup objek ini)x
    this.player_
      .getNetworkingEngine()
      .registerResponseFilter((type, response) => {
        // Kita hanya tertarik pada segmen video/audio, bukan manifest
        if (response.data && response.timeMs) {
          this.lastNdnStats = {
            bytes: response.data.byteLength,
            timeMs: response.timeMs,
          };
        }
      });
    this.bandwidthEstimator_ = new BandwidthEstimator();
    // document.getElementById("simEvent").addEventListener("click", () => {
    //   simEvent(this.StabilityMonitor_, "Fast→Slow", 0);
    //   // console.log("tset");
    // });
    // document.getElementById("simEvent2").addEventListener("click", () => {
    //   simEvent(this.StabilityMonitor_, "Slow→Fast", 3);
    // });
    // document.getElementById("simEvent3").addEventListener("click", () => {
    //   simCheck(this.StabilityMonitor_);
    // });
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
    // 1. Sortir: Rendah ke Tinggi (Agar Index 0 = Paling Kecil)
    const sortedVariants = variants.sort((a, b) => a.bandwidth - b.bandwidth);

    // 2. Ambil 3 track saja (Low, Mid, High)
    // Jika manifest punya 5 track, kita ambil index 0, tengah, dan terakhir
    if (sortedVariants.length > 3) {
      this.variants_ = [
        sortedVariants[0], // Low
        sortedVariants[Math.floor(sortedVariants.length / 2)], // Mid
        sortedVariants[sortedVariants.length - 1], // High
      ];
    } else {
      this.variants_ = sortedVariants;
    }
  }

  enable() {
    this.enabled_ = true;
    if (this.variants_.length) {
      this.trySuggestStreams();
    }
  }
  disable() {
    this.enabled_ = false;
  }

  trySuggestStreams() {}
  getBandwidthEstimate() {}
  playbackRateChanged(rate) {
    this.playbackRate_ = rate;
  }
  setMediaElement(mediaElement) {}
  setCmsdManager(cmsdManager) {}
  configure(config) {
    this.config_ = config;
  }
  getBufferFullnessScaled(player, max = 100) {
    const fullness = player.getBufferFullness(); // 0 - 1
    const safe = Math.min(Math.max(fullness, 0), 1);
    return Number((safe * max).toFixed(2));
  }
  getQuantizedName(rawState) {
    // 1. KATEGORI BUFFER (Detik)
    let b =
      rawState.buffer < 5 ? "panic" : rawState.buffer < 10 ? "safe" : "full";

    // 2. KATEGORI SPEED (Mbps)
    let w =
      rawState.throughput < 2
        ? "slow"
        : rawState.throughput < 6
          ? "mid"
          : "fast";

    // 3. KATEGORI CWND (Paket)
    let c =
      rawState.cwnd < 15 ? "congested" : rawState.cwnd < 45 ? "stable" : "wide";

    // 4. KATEGORI SEGMEN (Group per 10)
    const s = Math.floor(rawState.segment / 10);

    return `/ndn/memo/s${s}/${b}/${w}/${c}`;
  }
  // Fungsi khusus untuk mengirim data
  sendStateToBridge(state) {
    if (this.bridgeSocket.readyState === WebSocket.OPEN) {
      this.bridgeSocket.send(JSON.stringify(state));
    }
  }
  async segmentDownloaded(
    deltaTimeMs,
    numBytes,
    allowSwitch,
    request,
    context,
  ) {
    this._updateBandwidthEstimator();
    if (allowSwitch && this.enabled_) {
      const { estimatedMbps, volatility } = this._getBandwidthInfo();
      const { lastBrNorm } = this._getTrackInfo();
      const { bufferInSeconds, buffer_norm, safety_norm } =
        this._getBufferInfo();
      const ndnInternal = this.NdnPlugin_.getInternals();
      const dateObj = this.player_.getPlayheadTimeAsDate();

      // 1. Ambil total detik dari playhead (Epoch ms / 1000)
      // Untuk VOD, ini akan memberikan detik keberapa video diputar
      const totalSeconds = Math.floor(dateObj.getTime() / 1000);

      // 2. Buat grup segmen (misal per 10 detik agar cache lebih awet)
      // Jadi detik 0-9 = s0, detik 10-19 = s1, dst.
      const state = this._buildState(
        bufferInSeconds,
        estimatedMbps,
        ndnInternal,
        totalSeconds,
      );

      const memoName = this.getQuantizedName(state);
      const startNDN = performance.now();
      const cachedAction = await this.checkNDNMemo(memoName);
      const endNDN = performance.now();
      const observations = this._buildObservations(
        buffer_norm,
        estimatedMbps,
        lastBrNorm,
        safety_norm,
        volatility,
        ndnInternal,
      );
      if (cachedAction == null) {
        this.MemoStatsManager_.recordResult(false);
        this.pendingAiStartTime = performance.now();
        this.sendStateToBridge({
          type: "INFERENCE_REQUEST",
          observations,
          memoName,
          raw: state,
        });
      } else {
        this.MemoStatsManager_.recordResult(true);
        this.LatencyMonitor_.record("NDN", endNDN - startNDN);
        this.nextBestVariant_ = this.variants_[cachedAction];
        this.suggestStreams_(true); // Force switch!
      }
    }
  }
  onAiMessage(data) {
    if (data.type === "INFERENCE_RESULT") {
      const endAI = performance.now();
      const duration = endAI - this.pendingAiStartTime;
      this.LatencyMonitor_.record("AI", duration);
      this.nextBestVariant_ = this.variants_[data.action];
      this.suggestStreams_(true); // Force switch!
    }
  }
  suggestStreams_(force = false) {
    // Logika interval (Hysteresis) agar tidak pindah-pindah terlalu sering
    if (!force) {
      const now = Date.now();
      const delta = now - this.lastTimeChosenMs_;
      if (delta < 5000) return; // Tunggu minimal 5 detik antar perpindahan
    }

    const chosenVariant = this.chooseVariant();

    // EKSEKUSI PERPINDAHAN NYATA
    if (chosenVariant && this.switch_) {
      this.lastTimeChosenMs_ = Date.now();
      this.switch_(chosenVariant);
    }
  }
  chooseVariant() {
    // Mengembalikan saran terbaru dari NDN/AI
    // Mengembalikan saran terbaru dari NDN/AI

    return this.nextBestVariant_ || this.variants_[0];
  }
  async checkNDNMemo(memoName) {
    try {
      // Kita gunakan consume dari @ndn/endpoint atau library ndnts kamu
      // Set 'lifetime' yang pendek (misal 100ms) agar tidak menghambat streaming
      const consumer = consume(memoName, {
        retx: 0, // Tidak perlu retransmisi, kalau gak ada di cache router langsung skip saja
        lifetime: 100, // milideti
      });

      const data = await consumer;

      // Jika berhasil, decode content-nya (biasanya dalam format string/text)
      const contentText = fromUtf8(data.content);
      const bitrateIndex = parseInt(contentText);
      if (!isNaN(bitrateIndex)) {
        // this.StabilityMonitor_.checkAdaptation(bitrateIndex);
        return bitrateIndex;
      }

      return null;
    } catch (err) {
      // Jika timeout atau Interest dikembalikan dengan Nack (tidak ditemukan)
      // Kita anggap sebagai "Cache Miss"
      return null;
    }
  }
  // ─── 1. Estimasi Bandwidth ───────────────────────────────────────────
  _updateBandwidthEstimator() {
    const { bytes, timeMs } = this.lastNdnStats;
    if (bytes > 0 && timeMs > 0) {
      this.bandwidthEstimator_.addSample(timeMs, bytes);
    }
  }

  _getBandwidthInfo() {
    const estimatedMbps = this.bandwidthEstimator_.getEstimate(500000) / 1e6;
    const fastEst = this.bandwidthEstimator_.fast.getEstimate();
    const slowEst = this.bandwidthEstimator_.slow.getEstimate();
    const volRaw = Math.abs(fastEst - slowEst) / (slowEst + 1e-6);
    return {
      estimatedMbps,
      volatility: Math.min(volRaw, 1.0),
    };
  }
  // ─── 2. Info Track & Buffer ──────────────────────────────────────────
  _getTrackInfo() {
    const tracks = this.player_.getVariantTracks();
    tracks.sort((a, b) => a.bandwidth - b.bandwidth);
    const activeIndex = tracks.findIndex((t) => t.active);
    const lastExecIndex = activeIndex !== -1 ? activeIndex : 0;
    return {
      lastExecIndex,
      lastBrNorm: lastExecIndex / 3.0,
    };
  }
  // ─── 3. Build State & Observations ───────────────────────────────────
  _buildState(bufferInSeconds, estimatedMbps, ndnInternal, segmentGroup) {
    return {
      buffer: bufferInSeconds,
      throughput: estimatedMbps,
      cwnd: ndnInternal.ca.cwnd,
      segment: segmentGroup,
    };
  }

  _buildObservations(
    buffer_norm,
    estimatedMbps,
    lastBrNorm,
    safety_norm,
    volatility,
    ndnInternal,
  ) {
    return [
      buffer_norm,
      Math.min(estimatedMbps / 10.0, 1.0),
      lastBrNorm,
      safety_norm,
      volatility,
      Math.min(ndnInternal.ca.cwnd / 100.0, 1.0),
      // Math.min(ndnInternal.rtte.sRtt / 500.0, 1.0),
    ];
  }
  _getBufferInfo() {
    const goal = this.player_.getConfiguration().streaming.bufferingGoal;
    const bufferInSeconds = this.player_.getBufferFullness() * goal;

    // KOREKSI 1: Kembalikan fungsi kuadratik Bintang 5
    const rawBufferNorm = Math.pow(bufferInSeconds / 30.0, 2);
    const buffer_norm = Math.min(Math.max(rawBufferNorm, 0.0), 1.0);

    // KOREKSI 2: Samakan ambang batas LOW_BUFFER_THRESHOLD ke 15.0
    const safety_norm = Math.min(
      Math.max(0, bufferInSeconds - 15.0) / 15.0,
      1.0,
    );

    return {
      bufferInSeconds,
      buffer_norm,
      safety_norm,
    };
  }
}

function simEvent(stabilityMonitor, label, expectedIndex) {
  stabilityMonitor.triggerNetworkEvent(label, expectedIndex);
}

function simCheck(stabilityMonitor) {
  // random adapt (kadang cocok kadang enggak)
  const actual = Math.floor(Math.random() * 4);
  stabilityMonitor.checkAdaptation(actual);
}

function resetStability(stabilityMonitor) {
  stabilityMonitor.reset();
}
