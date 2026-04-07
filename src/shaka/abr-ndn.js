import BandwidthEstimator from "./Ewma_Estimator";
import { consume } from "@ndn/endpoint";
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

    this.bridgeSocket = new WebSocket("ws://192.168.1.43:5151/ws");
    this.bridgeSocket.onopen = () => console.log("✅ Terhubung ke AI Bridge");
    this.bridgeSocket.onerror = (err) => console.error("❌ Error Bridge:", err);
    this.bridgeSocket.onmessage = (message) => {
      // console.log(message);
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
    this.variants_ = variants;
  }
  chooseVariant(preferFastSwitching) {
    return this.variants_[0];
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
    // Ambil data sample terakhir untuk update bandwidth estimator
    const { bytes, timeMs } = this.lastNdnStats;

    // Kalau ada sample valid, masukkan ke estimator biar makin akurat
    if (bytes > 0 && timeMs > 0) {
      this.bandwidthEstimator_.addSample(timeMs, bytes);
    }

    // Ambil estimasi bandwidth (default 500kbps jika belum cukup data)
    // Convert ke Mbps biar sesuai dengan skala di model
    const estimatedMbps = this.bandwidthEstimator_.getEstimate(500000) / 1e6;

    // Ambil estimasi cepat & lambat untuk hitung kestabilan jaringan
    const fastEst = this.bandwidthEstimator_.fast.getEstimate();
    const slowEst = this.bandwidthEstimator_.slow.getEstimate();

    // Hitung volatility (0 = stabil, 1 = sangat fluktuatif)
    const volRaw = Math.abs(fastEst - slowEst) / (slowEst + 1e-6);
    const volatility = Math.min(volRaw, 1.0);

    // Ambil data internal NDN (cwnd, rtt, dll)
    const ndnInternal = this.NdnPlugin_.getInternals();

    // Ambil semua track lalu urutkan berdasarkan bandwidth (kecil → besar)
    const tracks = this.player_.getVariantTracks();
    tracks.sort((a, b) => a.bandwidth - b.bandwidth);
    // Cari index track yang sedang aktif (hasil: 0,1,2,...)
    const activeIndex = tracks.findIndex((t) => t.active);
    // Fallback ke 0 jika tidak ditemukan
    const lastExecIndex = activeIndex !== -1 ? activeIndex : 0;
    // Normalisasi index bitrate ke range 0–1 (asumsi max index = 2)
    const lastBrNorm = lastExecIndex / 2.0;
    // Ambil target buffer maksimum dari player (misal 30 detik)
    const goal = this.player_.getConfiguration().streaming.bufferingGoal;
    // Convert buffer fullness (0–1) menjadi detik
    const bufferInSeconds = this.player_.getBufferFullness() * goal;

    // Normalisasi buffer ke 0–1 (sesuai training: buffer / 30)
    const buffer_norm = Math.min(bufferInSeconds / 30.0, 1.0);

    const safety_norm = Math.min(
      Math.max(0, bufferInSeconds - 5.0) / 15.0,
      1.0,
    );

    const state = {
      buffer: bufferInSeconds,
      throughput: estimatedMbps,
      cwnd: ndnInternal.ca.cwnd,
      segment: this.segmentCounter++,
    };
    // =========================
    // OPSI: FORMAT ARRAY (SESUAI MODEL PPO)
    // =========================
    const stateNorm = {
      type: "INFERENCE_REQUEST",
      observations: [
        buffer_norm,
        Math.min(estimatedMbps / 10.0, 1.0),
        lastBrNorm,
        safety_norm,
        volatility,
        Math.min(ndnInternal.ca.cwnd / 100.0, 1.0),
        Math.min(ndnInternal.rtte.sRtt / 500.0, 1.0),
      ],
    };

    // Kirim state ke bridge untuk diproses model
    this.sendStateToBridge(stateNorm);
    const memoName = this.getQuantizedName(state);
    const cachedAction = await this.checkNDNMemo(memoName);
    if (cachedAction !== null) {
      console.log(
        `🎯 [NDN HIT] Menggunakan keputusan dari Router: Bitrate ${cachedAction}`,
      );
      this.nextBestVariant = this.variants_[cachedAction];
      // Berhenti di sini, tidak perlu repot-repot nanya AI
      return;
    }
    // 3. LANGKAH KEDUA: Jika Mading Kosong, Baru Tanya AI (Bridge)
    console.log("☁️ [NDN MISS] Bertanya ke Brain AI (Bridge)...");
  }

  async checkNDNMemo(memoName) {
    try {
      console.log(`📡 Mencari memo di jaringan: ${memoName}`);

      // Kita gunakan consume dari @ndn/endpoint atau library ndnts kamu
      // Set 'lifetime' yang pendek (misal 100ms) agar tidak menghambat streaming
      const consumer = consume(memoName, {
        retx: 0, // Tidak perlu retransmisi, kalau gak ada di cache router langsung skip saja
        lifetime: 100, // milidetik
      });

      const data = await consumer;

      // Jika berhasil, decode content-nya (biasanya dalam format string/text)
      const contentText = new TextDecoder().decode(data.content);
      const bitrateIndex = parseInt(contentText);

      if (!isNaN(bitrateIndex)) {
        return bitrateIndex;
      }

      return null;
    } catch (err) {
      // Jika timeout atau Interest dikembalikan dengan Nack (tidak ditemukan)
      // Kita anggap sebagai "Cache Miss"
      return null;
    }
  }
}
