import BandwidthEstimator from "./bandwidth-estimator.js";

// Urutan indeks aksi naik menurut bitrate, berbeda dari ID Representation MPD.
// Contoh: currentIdx = 1 artinya 360p, sedangkan ID MPD untuk 360p adalah 4.
const LEVELS = ["240p", "360p", "480p", "720p"];
const BITRATES = [400643, 711692, 1395554, 2901659]; // bps dari playlist.mpd
const HORIZON = 5; // Lihat maksimal lima segmen mulai dari segmen yang akan diminta.

// Tolak data yang salah sejak awal agar skor NaN tidak masuk hasil eksperimen.
const positive = x => Number.isFinite(x) && x > 0;

export default class RobustMPC {
  constructor(segmentSizes, segmentDurations, {
    defaultBps = 1_000_000, // Asumsi awal jika belum ada sampel unduhan.
    quality = BITRATES.map(bps => bps / 1e6), // Utilitas linear dalam Mbps.
    rebufferPenalty = 4.3, // Biaya setiap detik playback terhenti.
    switchPenalty = 1, // Biaya per satuan selisih utilitas kualitas.
  } = {}) {
    // Setiap baris harus merujuk ke timeline video yang sama.
    if (!Array.isArray(segmentDurations) || !segmentDurations.length ||
        !Array.from(segmentDurations).every(positive)) {
      throw new TypeError("Durasi segmen harus berupa array detik positif.");
    }
    this.durations = [...segmentDurations];

    // Susun tabel [indeks kualitas][indeks segmen] berisi ukuran aktual dalam byte.
    this.sizes = LEVELS.map(label => {
      const row = segmentSizes?.[label];
      if (!Array.isArray(row) || row.length !== this.durations.length ||
          !Array.from(row).every(x => Number.isSafeInteger(x) && x > 0)) {
        throw new TypeError("Ukuran segmen tidak valid untuk " + label);
      }
      return [...row];
    });

    // Skor internal bisa dikonfigurasi tanpa mengubah algoritma pencarian.
    if (!positive(defaultBps) || !Array.isArray(quality) ||
        quality.length !== LEVELS.length || !Array.from(quality).every(Number.isFinite) ||
        ![rebufferPenalty, switchPenalty].every(x => Number.isFinite(x) && x >= 0)) {
      throw new RangeError("Periksa bandwidth awal, utilitas, dan penalti.");
    }
    this.defaultBps = defaultBps;
    this.quality = [...quality];
    this.rebufferPenalty = rebufferPenalty;
    this.switchPenalty = switchPenalty;
    this.estimator = new BandwidthEstimator(); // Satu estimator per sesi.
  }

  // Panggil sekali per unduhan segmen video, bukan untuk audio atau init.webm.
  addSample(durationMs, numBytes) {
    return this.estimator.addSample(durationMs, numBytes);
  }

  // Bersihkan riwayat saat pindah trace atau memulai sesi baru.
  reset() {
    this.estimator.reset();
  }

  /**
   * buffer: detik video yang siap diputar.
   * currentIdx: indeks kualitas segmen terakhir yang diunduh, null saat mulai.
   * nextSegment: nomor file MPD mulai 1. Contoh 5 berarti 00000005.webm.
   * Mengembalikan null tepat setelah segmen terakhir.
   */
  selectBitrate({ buffer, currentIdx = null, nextSegment }) {
    if (!Number.isFinite(buffer) || buffer < 0) throw new RangeError("Buffer harus >= 0 detik.");
    if (currentIdx !== null && (!Number.isInteger(currentIdx) ||
        currentIdx < 0 || currentIdx >= LEVELS.length)) {
      throw new RangeError("currentIdx harus null atau indeks 0 sampai 3.");
    }
    const start = nextSegment - 1; // Nomor file 1 cocok dengan indeks JSON 0.
    if (!Number.isInteger(nextSegment) || start < 0 || start > this.durations.length) {
      throw new RangeError("Nomor segmen di luar timeline.");
    }
    if (start === this.durations.length) return null;

    // Dekat akhir video, evaluasi hanya segmen yang benar-benar tersedia.
    const horizon = Math.min(HORIZON, this.durations.length - start);
    const bandwidthBps = this.estimator.getEstimate(this.defaultBps);

    // Prediksi bandwidth dianggap tetap selama satu putaran optimasi.
    // Hitung sekali per pasangan kualitas dan segmen agar hemat operasi.
    const times = this.sizes.map(row =>
      row.slice(start, start + horizon).map(bytes => bytes * 8 / bandwidthBps)
    );

    let bestScore = -Infinity; // Semua skor bisa negatif jika jaringan sangat lambat.
    let bestPlan;
    let bestStall;
    let combinations = 0;
    const path = new Array(horizon); // Tempat sementara untuk satu kandidat.

    // Telusuri semua urutan kualitas. Cabang dengan awalan sama berbagi simulasi.
    const search = (depth, remaining, previous, score, totalStall) => {
      if (depth === horizon) {
        combinations++; // Satu kandidat lengkap selesai disimulasikan.
        // Jika seri, pertahankan urutan pertama (indeks lebih rendah lebih dulu).
        if (score > bestScore) {
          bestScore = score;
          bestPlan = [...path]; // Salin karena path dipakai lagi oleh cabang lain.
          bestStall = totalStall;
        }
        return;
      }

      for (let idx = 0; idx < LEVELS.length; idx++) {
        const download = times[idx][depth]; // Detik untuk mengunduh segmen ini.
        const stall = Math.max(0, download - remaining); // Waktu tanpa video siap putar.
        // Buffer berkurang selama transfer lalu bertambah sesuai durasi segmen aktual.
        const after = Math.max(0, remaining - download) + this.durations[start + depth];

        // Segmen pertama sesi tidak punya kualitas sebelumnya untuk dibandingkan.
        const change = previous === null ? 0 :
          Math.abs(this.quality[idx] - this.quality[previous]);
        // Skor per langkah untuk optimasi, terpisah dari metrik QoE evaluasi.
        const reward = this.quality[idx] - this.rebufferPenalty * stall
          - this.switchPenalty * change;

        // Coba kualitas ini lalu lanjutkan simulasi dari kondisi buffer terbaru.
        path[depth] = idx;
        search(depth + 1, after, idx, score + reward, totalStall + stall);
      }
    };

    // Mulai simulasi dari kondisi player saat ini, tanpa mengubah buffer asli.
    search(0, buffer, currentIdx, 0, 0);
    const idx = bestPlan[0]; // Terapkan hanya keputusan pertama, lalu optimasi ulang.
    return {
      idx, level: LEVELS[idx], bitrateBps: BITRATES[idx],
      bandwidthBps, // Estimasi jaringan setelah koreksi, atau fallback awal.
      plan: bestPlan.map(i => LEVELS[i]), // Untuk inspeksi, bukan antrean unduhan.
      score: bestScore, predictedStallSeconds: bestStall, combinations,
    };
  }
}
