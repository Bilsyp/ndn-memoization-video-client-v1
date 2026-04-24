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
    document.querySelector("#btnDownload2").addEventListener("click", () => {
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
    const avgNDN = this.getAverage("NDN");
    const avgAI = this.getAverage("AI");
    const saving = this.calculateSavings();

    // ambil data array
    const ndnTimes = this.latencyMap["NDN"] || [];
    const aiTimes = this.latencyMap["AI"] || [];

    // update value
    document.getElementById("v-ndn").textContent =
      avgNDN === 0 ? "—" : avgNDN + "ms";

    document.getElementById("v-ai").textContent =
      avgAI === 0 ? "—" : avgAI + "ms";

    document.getElementById("v-save").textContent =
      saving === 0 ? "—" : saving + "%";

    // update count
    document.getElementById("c-ndn").textContent = `${ndnTimes.length} samples`;

    document.getElementById("c-ai").textContent = `${aiTimes.length} samples`;

    // normalize bar
    const max = Math.max(...ndnTimes, ...aiTimes, 1);

    const ndnWidth = avgNDN === 0 ? 0 : (avgNDN / max) * 100;
    const aiWidth = avgAI === 0 ? 0 : (avgAI / max) * 100;

    document.getElementById("bar-ndn").style.width = ndnWidth + "%";
    document.getElementById("bar-ai").style.width = aiWidth + "%";
    document.getElementById("bar-save").style.width = saving + "%";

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
    link.setAttribute("download", filename);
    document.body.appendChild(link);
    link.click();

    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }
}

// init
