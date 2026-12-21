/**
 * Estimator RobustMPC untuk satu sesi video. Semua nilai bandwidth dalam bps.
 * Acuan: HotDASH, abr_server/dash_server_robustMPC.py (baris 144–207).
 * Panggil addSample sekali per segmen video yang selesai diunduh dari jaringan.
 * Lewati audio, manifest, init segment, dan data dari cache lokal browser.
 */

// Gunakan paling banyak lima pengukuran dan lima error terbaru.
const WINDOW_SIZE = 5;

export default class BandwidthEstimator {
  constructor() {
    // Setiap instance punya riwayat sendiri agar data antarplayer tidak tercampur.
    this.reset();
  }

  // Panggil saat memulai sesi atau percobaan baru agar hasil sebelumnya tidak terbawa.
  reset() {
    this.throughputs = []; // Kecepatan aktual tiap unduhan, dalam bit per detik.
    this.errors = []; // Error relatif, misalnya 0.25 berarti meleset 25%.
    this.harmonicBps = null; // Belum ada prediksi mentah sebelum sampel pertama.
  }

  // durationMs = waktu unduh (ms), numBytes = ukuran segmen (byte).
  // Mengembalikan false jika sampel ditolak tanpa mengubah riwayat.
  addSample(durationMs, numBytes) {
    // Waktu nol membuat pembagian tidak valid. Ukuran nol tidak mengukur transfer.
    if (!Number.isFinite(durationMs) || durationMs <= 0 ||
        !Number.isFinite(numBytes) || numBytes <= 0) {
      return false;
    }

    // 1 byte = 8 bit dan 1 detik = 1000 ms. Contoh: 250000 byte / 1 s = 2 Mbps.
    const actualBps = (numBytes * 8 * 1000) / durationMs;
    if (!Number.isFinite(actualBps) || actualBps <= 0) return false;

    // Ukur kesalahan prediksi SEBELUM memasukkan sampel baru.
    // HotDASH membandingkan harmonic mean mentah sebelumnya dengan hasil aktual.
    // Memakai getEstimate() di sini akan memasukkan penalti lama ke error baru.
    const error = this.harmonicBps === null
      ? 0 // Pada unduhan pertama belum ada prediksi yang bisa dievaluasi.
      : Math.abs(this.harmonicBps - actualBps) / actualBps;

    // Tambahkan data terbaru di belakang kedua daftar.
    this.throughputs.push(actualBps);
    this.errors.push(error);

    // Saat sampel keenam masuk, buang sampel pertama beserta error-nya.
    if (this.throughputs.length > WINDOW_SIZE) {
      this.throughputs.shift();
      this.errors.shift();
    }

    // Harmonic mean H = n / (1/x1 + ... + 1/xn).
    // Throughput kecil menyumbang nilai 1/x yang besar sehingga H ikut turun.
    let reciprocalSum = 0;
    for (const bps of this.throughputs) {
      reciprocalSum += 1 / bps;
    }

    // Gunakan jumlah sampel yang tersedia, termasuk saat baru ada 1–4 segmen.
    this.harmonicBps = this.throughputs.length / reciprocalSum;
    return true; // Sampel diterima dan prediksi mentah sudah diperbarui.
  }

  // Satu segmen valid sudah cukup untuk membuat prediksi pertama.
  isReady() {
    return this.harmonicBps !== null;
  }

  // Baca prediksi untuk simulasi MPC. Pemanggilan berulang tidak mengubah riwayat.
  getEstimate(defaultEstimate = null) {
    // Sebelum ada data, gunakan fallback dari pemanggil (bps), atau null jika kosong.
    if (!this.isReady()) return defaultEstimate;

    // Ambil error terbesar agar prediksi lebih hati-hati saat jaringan berfluktuasi.
    const maxError = Math.max(...this.errors);

    // Contoh: H = 3 Mbps dan error maksimum = 0.5 menghasilkan 2 Mbps.
    return this.harmonicBps / (1 + maxError);
  }
}
