import Papa from "papaparse";
export class LatencyMonitor {
  constructor() {
    // this.ndnTimes = [];
    // this.aiTimes = [];
    this.history = [];
    this.latencyMap = {
      NDN: [],
      AI: [],
      THROUGHPUT: [],
    };
    this.avgNDN = null;
    this.avgAI = null;
    this.saving = null;
    this.ndnTimes = null;
    this.aiTimes = null;
    const selectElem = document.getElementById("selectAbr");

    if (selectElem) {
      selectElem.addEventListener("change", (e) => {
        const selectedValue = e.target.value;

        // Jika pindah ke mode yang bukan NDN, reset data latency
        // agar data lama tidak mengganggu perhitungan mode baru
        if (selectedValue !== "NDN_RL") {
          console.log(
            "LatencyMonitor: Non-NDN mode detected, resetting data...",
          );
          this.reset();
        }
      });
    }
    document
      .querySelector("#latency_download")
      .addEventListener("click", () => {
        this.downloadHistoryAsCSV("history2s.csv"); // pakai arrow function agar `this` tetap bound ke class
      });
  }

  record(type, duration) {
    if (!this.latencyMap[type]) {
      this.latencyMap[type] = [];
    }

    this.latencyMap[type].push(duration);
    // console.log(this.latencyMap[type]);
    const entry = {
      type,
      duration: Math.round(duration),
      time: new Date().toLocaleTimeString(),
    };
    this.history.push(entry);

    this.updateUI(entry); // 🔥 inject ke UI
  }

  getAverage(type) {
    const times = this.latencyMap[type] || [];
    if (times.length === 0) return 0;

    const sum = times.reduce((a, b) => a + b, 0);
    return Number((sum / times.length).toFixed(2));
  }

  calculateSavings() {
    const avgAI = parseFloat(this.getAverage("AI"));
    const avgNDN = parseFloat(this.getAverage("NDN"));
    if (avgAI === 0 || avgNDN === 0) return 0;

    const saved = ((avgAI - avgNDN) / avgAI) * 100;
    return saved.toFixed(2);
  }

  // 🔥 CORE UI SYNC
  updateUI(entry = null) {
    this.avgNDN = this.getAverage("NDN");
    this.avgAI = this.getAverage("AI");
    this.saving = this.calculateSavings();

    // ambil data array
    this.ndnTimes = this.latencyMap["NDN"] || [];
    this.aiTimes = this.latencyMap["AI"] || [];

    // update value
    document.getElementById("v-ndn").textContent =
      this.avgNDN === 0 ? "—" : this.avgNDN + "ms";

    document.getElementById("v-ai").textContent =
      this.avgAI === 0 ? "—" : this.avgAI + "ms";

    document.getElementById("v-save").textContent =
      this.saving === 0 ? "—" : this.saving + "%";

    // update count
    document.getElementById("c-ndn").textContent =
      `${this.ndnTimes.length} samples`;

    document.getElementById("c-ai").textContent =
      `${this.aiTimes.length} samples`;

    // normalize bar
    const max = Math.max(...this.ndnTimes, ...this.aiTimes, 1);

    const ndnWidth = this.avgNDN === 0 ? 0 : (this.avgNDN / max) * 100;
    const aiWidth = this.avgAI === 0 ? 0 : (this.avgAI / max) * 100;

    document.getElementById("bar-ndn").style.width = this.ndnWidth + "%";
    document.getElementById("bar-ai").style.width = this.aiWidth + "%";
    document.getElementById("bar-save").style.width = this.saving + "%";

    const logBox = document.getElementById("log-boxs");

    // state awal
    if (!entry) {
      logBox.innerHTML = `<span class="text-gray-400 text-[11px]">— waiting for latency events —</span>`;
      return;
    }

    // 🔥 color map (biar gak if-else terus)
    const colorMap = {
      NDN: "bg-[#E1F5EE] text-[#085041]",
      AI: "bg-[#EEEDFE] text-[#3C3489]",
      THROUGHPUT: "bg-[#FFF4E5] text-[#7A4F01]",
    };

    // 🔥 hapus placeholder kalau ini event pertama
    if (
      logBox.children.length === 1 &&
      logBox.textContent.includes("waiting")
    ) {
      logBox.innerHTML = "";
    }

    // create log row
    const el = document.createElement("div");
    el.className = "flex gap-2 items-baseline text-[12px]";

    el.innerHTML = `
  <span class="text-gray-400 min-w-[62px]">${entry.time}</span>
  <span class="text-[10px] px-[7px] py-[1px] rounded font-medium ${
    colorMap[entry.type] || "bg-gray-200 text-gray-800"
  }">
    ${entry.type}
  </span>
  <span class="text-gray-600">${entry.duration} ms</span>
`;

    logBox.appendChild(el);
    logBox.scrollTop = logBox.scrollHeight;
  }
  downloadHistoryAsCSV(filename = "latency-keputusan.csv") {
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
    link.href = url;
    link.setAttribute("href", url);
    link.setAttribute("download", `Latency_Report_${new Date().getTime()}.csv`);
    document.body.appendChild(link);
    link.click();

    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }
  reset() {
    this.history = [];
    this.latencyMap = {
      NDN: [],
      AI: [],
      THROUGHPUT: [],
    };
    this.avgNDN = null;
    this.avgAI = null;
    this.aiTimes = null;
    this.ndnTimes = null;
    this.saving = null;
    // Opsional: Bersihkan tampilan log di UI jika ada
    const logBox = document.getElementById("log-boxs");
    if (logBox) {
      logBox.innerHTML =
        '<div class="text-gray-400 italic text-[11px]">Data reset (Non-NDN mode)</div>';
    }
    document.getElementById("v-ndn").textContent = "—";
    document.getElementById("c-ndn").textContent = `${0} samples`;
    document.getElementById("v-ai").textContent = "—";
    document.getElementById("v-save").textContent = "—";
    document.getElementById("c-ai").textContent = `${0} samples`;
    console.log("LatencyMonitor: Data has been cleared.");
  }
}

// init
