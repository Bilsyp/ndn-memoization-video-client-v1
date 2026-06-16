import Papa from "papaparse";

// Centralizing DOM selectors biar sinkronisasi dengan index.html super gampang
const DOM_IDS = {
  downloadBtn: "btn-download-memo", // Menyesuaikan dengan pola penamaan di HTML
  logBox: "log-box-memo", // Container khusus log memoization
  hitRatioVal: "memo-chr-val", // Menampilkan persentase CHR
  hitCountVal: "memo-hit-val", // Menampilkan jumlah HIT
  missCountVal: "memo-miss-val", // Menampilkan jumlah MISS
};

export class MemoStatsManager {
  constructor() {
    this.hits = 0;
    this.misses = 0;
    this.history = [];

    const selectElem = document.getElementById("selectAbr");
    if (selectElem) {
      selectElem.addEventListener("change", (e) => {
        // Reset jika pindah ke mode selain NDN_RL
        if (e.target.value !== "NDN_RL") {
          this.reset();
        }
      });
    }

    // Fixed: Menggunakan ID tombol yang sinkron dan aman dari error null
    const downloadBtn = document.getElementById(DOM_IDS.downloadBtn);
    if (downloadBtn) {
      downloadBtn.addEventListener("click", () => {
        this.downloadHistoryAsCSV(`Memo_Report_${new Date().getTime()}.csv`);
      });
    }
  }

  getHitRatio() {
    const total = this.hits + this.misses;
    if (total === 0) return 0;
    return ((this.hits / total) * 100).toFixed(1);
  }

  recordResult(isHit) {
    if (isHit) {
      this.hits++;
    } else {
      this.misses++;
    }

    const ratio = this.getHitRatio();

    // Simpan data ke history untuk kebutuhan export CSV
    const entry = {
      time: new Date().toLocaleTimeString(),
      isHit: isHit ? "HIT" : "MISS",
      ratio: ratio,
    };
    this.history.push(entry);

    // Update elemen text di UI secara aman
    this.setElementText(DOM_IDS.hitRatioVal, `${ratio}%`);
    this.setElementText(DOM_IDS.hitCountVal, this.hits);
    this.setElementText(DOM_IDS.missCountVal, this.misses);

    // Jalankan update untuk boks log ringkas
    this.updateLogBox(entry);
  }

  // Helper method untuk update log box agar kodenya bersih dan scalable
  updateLogBox(entry) {
    const logBox = document.getElementById(DOM_IDS.logBox);
    if (!logBox) return;

    // Bersihkan placeholder awal jika ini adalah data pertama
    if (this.history.length === 1) {
      logBox.innerHTML = "";
    }

    const el = document.createElement("div");
    el.className = "flex gap-2 items-baseline text-[11px] font-mono mb-1";

    const statusClass =
      entry.isHit === "HIT"
        ? "text-[#1D9E75] font-bold"
        : "text-[#D85A30] font-bold";

    el.innerHTML = `
      <span class="text-gray-400 min-w-[60px]">${entry.time}</span>
      <span class="${statusClass}">${entry.isHit}</span>
      <span class="text-gray-500">CHR ${entry.ratio}%</span>
    `;

    logBox.appendChild(el);
    logBox.scrollTop = logBox.scrollHeight;
  }

  downloadHistoryAsCSV(filename = "memo_history.csv") {
    if (!this.history || this.history.length === 0) {
      alert("Tidak ada data untuk didownload!");
      return;
    }

    const csv = Papa.unparse(this.history, {
      header: true,
      quotes: true,
      newline: "\r\n",
    });

    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", filename);
    link.style.visibility = "hidden";
    document.body.appendChild(link);

    link.click();

    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  // Helper utility untuk menghindari repetitive document.getElementById
  setElementText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  reset() {
    this.hits = 0;
    this.misses = 0;
    this.history = [];

    // Reset teks di UI kembalikan ke state awal
    this.setElementText(DOM_IDS.hitRatioVal, "0%");
    this.setElementText(DOM_IDS.hitCountVal, "0");
    this.setElementText(DOM_IDS.missCountVal, "0");

    const logBox = document.getElementById(DOM_IDS.logBox);
    if (logBox) {
      logBox.innerHTML =
        '<div class="text-gray-400 italic text-[11px]">— data reset (Non-NDN mode) —</div>';
    }
  }
}
