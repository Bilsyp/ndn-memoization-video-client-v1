import Papa from "papaparse";

// CENTRALIZED DOM SELECTORS - 100% Match dengan index.html!
const DOM_IDS = {
  downloadBtn: "btn-download-latency",
  logBox: "log-box-latency",
  selectAbr: "select-abr-mode", // Fix: Sebelumnya "selectAbr"

  // Value text targets
  avgNdnVal: "v-ndn", // Fix: Sebelumnya "latency-ndn-avg"
  avgAiVal: "v-ai", // Fix: Sebelumnya "latency-ai-avg"
  savingVal: "v-save", // Fix: Sebelumnya "latency-saving"

  // Sample count text targets
  countNdn: "c-ndn", // Tambahan: Sinkronisasi jumlah sampel NDN
  countAi: "c-ai", // Tambahan: Sinkronisasi jumlah sampel AI

  // Progress bar targets
  barNdn: "bar-ndn", // Tambahan: Animasi progress bar NDN
  barAi: "bar-ai", // Tambahan: Animasi progress bar AI
  barSave: "bar-save", // Tambahan: Animasi progress bar Saving
};

export class LatencyMonitor {
  constructor() {
    this.history = [];
    this.latencyMap = {
      NDN: [],
      AI: [],
      THROUGHPUT: [],
    };
    this.avgNDN = null;
    this.avgAI = null;
    this.saving = null;

    // Sinkronisasi pendeteksi perubahan mode ABR yang sekarang sudah valid ID-nya
    const selectElem = document.getElementById(DOM_IDS.selectAbr);
    if (selectElem) {
      selectElem.addEventListener("change", (e) => {
        if (e.target.value !== "NDN_RL") {
          console.log(
            "LatencyMonitor: Non-NDN mode detected, resetting data...",
          );
          this.reset();
        }
      });
    }

    const downloadBtn = document.getElementById(DOM_IDS.downloadBtn);
    if (downloadBtn) {
      downloadBtn.addEventListener("click", () => {
        this.downloadHistoryAsCSV(`Latency_Report_${new Date().getTime()}.csv`);
      });
    }
  }

  record(type, duration) {
    if (!this.latencyMap[type]) {
      this.latencyMap[type] = [];
    }

    this.latencyMap[type].push(duration);
    this.calculateStats();

    const entry = {
      time: new Date().toLocaleTimeString(),
      type: type,
      duration: duration.toFixed(2) + "ms",
    };
    this.history.push(entry);

    this.updateLogBox(entry);
  }

  calculateStats() {
    const avg = (arr) =>
      arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;

    const ndnAvg = avg(this.latencyMap.NDN);
    const aiAvg = avg(this.latencyMap.AI);

    this.avgNDN = ndnAvg;
    this.avgAI = aiAvg;

    if (ndnAvg > 0 && aiAvg > 0) {
      this.saving = ((aiAvg - ndnAvg) / aiAvg) * 100;
    } else {
      this.saving = 0;
    }

    // 1. Update text angka utama ke UI
    this.setElementText(
      DOM_IDS.avgNdnVal,
      ndnAvg ? `${ndnAvg.toFixed(2)} ms` : "—",
    );
    this.setElementText(
      DOM_IDS.avgAiVal,
      aiAvg ? `${aiAvg.toFixed(2)} ms` : "—",
    );
    this.setElementText(
      DOM_IDS.savingVal,
      this.saving ? `${this.saving.toFixed(1)}%` : "—",
    );

    // 2. Update status jumlah counter sample text
    this.setElementText(
      DOM_IDS.countNdn,
      `${this.latencyMap.NDN.length} samples`,
    );
    this.setElementText(
      DOM_IDS.countAi,
      `${this.latencyMap.AI.length} samples`,
    );

    // 3. Update Progress Bar secara visual (Asumsi max nilai normal gauge latency 500ms untuk skala bar)
    const maxLatencyGauge = 500;
    const ndnPercentage = Math.min((ndnAvg / maxLatencyGauge) * 100, 100);
    const aiPercentage = Math.min((aiAvg / maxLatencyGauge) * 100, 100);

    this.setBarWidth(DOM_IDS.barNdn, ndnPercentage);
    this.setBarWidth(DOM_IDS.barAi, aiPercentage);
    this.setBarWidth(DOM_IDS.barSave, this.saving);
  }

  updateLogBox(entry) {
    const logBox = document.getElementById(DOM_IDS.logBox);
    if (!logBox) return;

    if (this.history.length === 1) {
      logBox.innerHTML = "";
    }

    const el = document.createElement("div");
    el.className = "flex gap-2 items-baseline text-[11px] font-mono mb-1";

    const badgeClass =
      entry.type === "NDN"
        ? "text-[#1D9E75] font-semibold"
        : "text-[#4F46E5] font-semibold";

    el.innerHTML = `
      <span class="text-gray-400 min-w-[60px]">${entry.time}</span>
      <span class="${badgeClass}">[${entry.type}]</span>
      <span class="text-gray-300 font-bold">${entry.duration}</span>
    `;

    logBox.appendChild(el);
    logBox.scrollTop = logBox.scrollHeight;
  }

  downloadHistoryAsCSV(filename = "latency_history.csv") {
    if (!this.history || this.history.length === 0) {
      alert("Tidak ada data latency untuk didownload!");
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

  setElementText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  // Helper baru untuk memanipulasi lebar tailwind progress bar
  setBarWidth(id, value) {
    const el = document.getElementById(id);
    if (el) el.style.width = `${Math.min(Math.max(value, 0), 100)}%`;
  }

  reset() {
    this.history = [];
    this.latencyMap = { NDN: [], AI: [], THROUGHPUT: [] };
    this.avgNDN = null;
    this.avgAI = null;
    this.saving = null;

    // Balikin ke default state
    this.setElementText(DOM_IDS.avgNdnVal, "—");
    this.setElementText(DOM_IDS.avgAiVal, "—");
    this.setElementText(DOM_IDS.savingVal, "—");
    this.setElementText(DOM_IDS.countNdn, "0 samples");
    this.setElementText(DOM_IDS.countAi, "0 samples");

    this.setBarWidth(DOM_IDS.barNdn, 0);
    this.setBarWidth(DOM_IDS.barAi, 0);
    this.setBarWidth(DOM_IDS.barSave, 0);

    const logBox = document.getElementById(DOM_IDS.logBox);
    if (logBox) {
      logBox.innerHTML =
        '<div class="text-gray-400 italic text-[11px]">Data reset (Non-NDN mode)</div>';
    }
  }
}
