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
    console.log("test");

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
  segmentDownloaded(deltaTimeMs, numBytes, allowSwitch, request, context) {
    // 1. Ambil data internal dari Plugin NDN (Data Paling Jujur)
    const ndnInternal = this.NdnPlugin_.getInternals();

    // 2. Ambil metrik real-time
    const currentRtt = ndnInternal.rtte.sRtt; // smoothed RTT
    const currentCwnd = ndnInternal.ca.cwnd; // Congestion Window
    // Simpan ke history (maksimal 5 data terakhir)
    this.cwndHistory.push(currentCwnd);
    if (this.cwndHistory.length > 5) this.cwndHistory.shift();

    // Hitung rata-rata agar stabil
    const avgCwnd =
      this.cwndHistory.reduce((a, b) => a + b, 0) / this.cwndHistory.length;
    // 3. Ambil Throughput (Bandwidth) dari statistik Shaka
    // Shaka sudah menghitung estimasi bandwidth yang lebih stabil di getStats()
    const stats = this.player_.getStats();
    const currentThroughput = stats.estimatedBandwidth / 1e6; // Ubah ke Mbps

    // 4. Ambil Buffer
    const currentBuffer = this.getBufferFullnessScaled(this.player_, 15);
    console.log(currentBuffer);
    // --- SEKARANG KITA PUNYA STATE UNTUK DETEKTIF ---
    const state = {
      buffer: currentBuffer,
      throughput: currentThroughput,
      cwnd: avgCwnd,
      rtt: currentRtt,
      segment: this.segmentCounter++, // Kita hitung sendiri segmen ke-berapa
    };

    // Jalankan Quantization
    const quantizedName = this.getQuantizedName(state);
    console.log("Mencari di Mading NDN:", quantizedName);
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
}
