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

    // =========================
    // LAST BITRATE (INDEX)
    // =========================

    // Ambil semua track lalu urutkan berdasarkan bandwidth (kecil → besar)
    const tracks = this.player_.getVariantTracks();
    tracks.sort((a, b) => a.bandwidth - b.bandwidth);

    // Cari index track yang sedang aktif (hasil: 0,1,2,...)
    const activeIndex = tracks.findIndex((t) => t.active);

    // Fallback ke 0 jika tidak ditemukan
    const lastExecIndex = activeIndex !== -1 ? activeIndex : 0;

    // Normalisasi index bitrate ke range 0–1 (asumsi max index = 2)
    const lastBrNorm = lastExecIndex / 2.0;

    // =========================
    // BUFFER (DALAM DETIK)
    // =========================

    // Ambil target buffer maksimum dari player (misal 30 detik)
    const goal = this.player_.getConfiguration().streaming.bufferingGoal;

    // Convert buffer fullness (0–1) menjadi detik
    const bufferInSeconds = this.player_.getBufferFullness() * goal;

    // Normalisasi buffer ke 0–1 (sesuai training: buffer / 30)
    const buffer_norm = Math.min(bufferInSeconds / 30.0, 1.0);

    // =========================
    // SAFETY BUFFER
    // =========================

    // Hitung jarak dari zona bahaya (threshold = 5 detik)
    // Jika buffer < 5 → hasil 0 (bahaya)
    // Jika > 5 → semakin besar nilainya semakin aman
    const safety_norm = Math.min(
      Math.max(0, bufferInSeconds - 5.0) / 15.0,
      1.0,
    );

    // =========================
    // FINAL STATE (OBJECT - mudah debug)
    // =========================
    const state = {
      buffer: buffer_norm, // Level buffer (0–1)
      throughput: Math.min(estimatedMbps / 10.0, 1.0), // Kapasitas network (0–1)
      last_bitrate: lastBrNorm, // Posisi kualitas saat ini (0–1)
      safety: safety_norm, // Jarak dari zona rebuffer (0–1)
      volatility: volatility, // Stabilitas jaringan (0–1)
      cwnd: Math.min(ndnInternal.ca.cwnd / 100.0, 1.0), // Congestion window (0–1)
      rtt: Math.min(ndnInternal.rtte.sRtt / 500.0, 1.0), // Latency (0–1)
    };

    // =========================
    // OPSI: FORMAT ARRAY (SESUAI MODEL PPO)
    // =========================
    /*
  const state = {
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
  */

    // Kirim state ke bridge untuk diproses model
    this.sendStateToBridge(state);
  }
}
