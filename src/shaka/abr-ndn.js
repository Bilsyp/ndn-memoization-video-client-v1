import BandwidthEstimator from "./Ewma_Estimator";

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

    this.lastNdnStats = { bytes: 0, timeMs: 0 }; // Tempat menyimpan data sementara
    this.tpHistory = [];

    // PASANG FILTER DI SINI (Cukup sekali seumur hidup objek ini)
    this.player_
      .getNetworkingEngine()
      .registerResponseFilter((type, response) => {
        // Kita hanya tertarik pada segmen video/audio, bukan manifest
        if (response.data && response.timeMs) {
          this.lastNdnStats = {
            bytes: response.data.byteLength,
            timeMs: response.timeMs,
          };
          // console.log("📊 Data NDN Tertangkap:", this.lastNdnStats);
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
  getQuantizedName(state) {
    // --- 1. KATEGORI BUFFER (Sisa nafas video) ---
    // Kita bagi jadi 3: Kritis (panic), Aman (safe), atau Sangat Cukup (full)
    let b;
    if (state.buffer < 5) {
      b = "panic"; // Sangat berbahaya, sebentar lagi buffering
    } else if (state.buffer < 10) {
      b = "safe"; // Cukup untuk nonton santai
    } else {
      b = "full"; // Sangat aman
    }

    // --- 2. KATEGORI SPEED (Throughput/Kecepatan Internet) ---
    // Internet 5.1 Mbps dan 5.8 Mbps itu mirip, kita anggap sama-sama "mid"
    let w;
    if (state.throughput < 2) {
      w = "slow";
    } else if (state.throughput < 6) {
      w = "mid";
    } else {
      w = "fast";
    }

    // --- 3. KATEGORI CWND (Kepadatan Jalur NDN) ---
    // Angka rata-rata 1 detik dari TcpCubic (misal: 10, 25, 50)
    let c;
    if (state.cwnd < 15) {
      c = "congested"; // Jalur lagi padat/sempit
    } else if (state.cwnd < 45) {
      c = "stable"; // Jalur normal
    } else {
      c = "wide"; // Jalur sangat lega
    }

    // --- 4. KATEGORI SEGMEN (Posisi Durasi Video) ---
    // Kita kelompokkan per 10 segmen agar cache lebih awet
    // Misal segmen 1-9 jadi group 0, segmen 10-19 jadi group 1
    const s = Math.floor((state.segment || 0) / 10);

    // HASILNYA: Nama unik untuk mencari di Mading (Router NDN)
    // Contoh: /ndn/memo/s1/safe/mid/stable
    return `/ndn/memo/s${s}/${b}/${w}/${c}`;
  }
  // Fungsi khusus untuk mengirim data
  sendStateToBridge(state) {
    if (this.bridgeSocket.readyState === WebSocket.OPEN) {
      const payload = {
        type: "STATE_UPDATE",
        timestamp: Date.now(),
        payload: {
          buffer: state.buffer,
          throughput: state.throughput,
          cwnd: state.cwnd,
          rtt: state.rtt,
          segment: state.segment,
        },
      };

      this.bridgeSocket.send(JSON.stringify(payload));
      // console.log("📤 State terkirim ke Bridge:", state.segment);
    }
  }
  segmentDownloaded(deltaTimeMs, numBytes, allowSwitch, request, context) {
    const { bytes, timeMs } = this.lastNdnStats;
    if (bytes > 0 && timeMs > 0) {
      this.bandwidthEstimator_.addSample(timeMs, bytes);
    }
    // 3. AMBIL HASIL ESTIMASI YANG SUDAH HALUS
    // Kita kasih default 500kbps (500,000 bps) jika data belum cukup
    const estimatedBps = this.bandwidthEstimator_.getEstimate(500000);
    const estimatedMbps = estimatedBps / 1e6;
    const fastEst = this.bandwidthEstimator_.fast.getEstimate();
    const slowEst = this.bandwidthEstimator_.slow.getEstimate();
    const volatility = Math.abs(fastEst - slowEst) / (slowEst + 0.1);

    const ndnInternal = this.NdnPlugin_.getInternals();
    // 2. Hitung Rata-rata CWND (Smoothing 5 data terakhir)
    const rawCwnd = ndnInternal.ca.cwnd;
    this.cwndHistory.push(rawCwnd);
    if (this.cwndHistory.length > 5) this.cwndHistory.shift();
    const avgCwnd =
      this.cwndHistory.reduce((a, b) => a + b, 0) / this.cwndHistory.length;
    // 3. Susun State (Sesuai draf kita)
    const state = {
      buffer: Math.min(this.player_.getBufferFullness(), 15), // Skala max 15s
      throughput: estimatedMbps, // Mbps
      cwnd: avgCwnd,
      rtt: ndnInternal.rtte.sRtt,
      segment: this.segmentCounter++,
    };

    // 4. KIRIM KE BRIDGE
    this.sendStateToBridge(state);
  }
}
