import Papa from "papaparse";
export class LatencyMonitor {
  constructor() {
    this.ndnTimes = [];
    this.aiTimes = [];
    this.history = [];
    document.querySelector("#btnDownload2").addEventListener("click", () => {
      this.downloadHistoryAsCSV("history2s.csv"); // pakai arrow function agar `this` tetap bound ke class
    });
  }

  record(type, duration) {
    if (type === "NDN") {
      this.ndnTimes.push(duration);
    } else {
      this.aiTimes.push(duration);
    }

    const entry = {
      time: new Date().toLocaleTimeString(),
      type,
      duration,
    };
    this.history.push(entry);

    this.logAverages();
    this.updateUI(entry); // 🔥 inject ke UI
  }

  getAverage(type) {
    const times = type === "NDN" ? this.ndnTimes : this.aiTimes;
    if (times.length === 0) return 0;
    const sum = times.reduce((a, b) => a + b, 0);
    return (sum / times.length).toFixed(2);
  }

  calculateSavings() {
    const avgAI = parseFloat(this.getAverage("AI"));
    const avgNDN = parseFloat(this.getAverage("NDN"));
    if (avgAI === 0 || avgNDN === 0) return 0;

    const saved = ((avgAI - avgNDN) / avgAI) * 100;
    return saved.toFixed(2);
  }

  logAverages() {
    // console.log(
    //   `⏱️ Avg NDN: ${this.getAverage("NDN")}ms | Avg AI: ${this.getAverage("AI")}ms`,
    // );
    // console.log(`🚀 NDN faster: ${this.calculateSavings()}%`);
  }

  reset() {
    this.ndnTimes = [];
    this.aiTimes = [];
    this.updateUI(); // reset UI
  }

  // 🔥 CORE UI SYNC
  updateUI(entry = null) {
    const avgNDN = this.getAverage("NDN");
    const avgAI = this.getAverage("AI");
    const saving = this.calculateSavings();

    // update value
    document.getElementById("v-ndn").textContent =
      avgNDN == 0 ? "—" : avgNDN + "ms";
    document.getElementById("v-ai").textContent =
      avgAI == 0 ? "—" : avgAI + "ms";
    document.getElementById("v-save").textContent =
      saving == 0 ? "—" : saving + "%";

    // update count
    document.getElementById("c-ndn").textContent =
      `${this.ndnTimes.length} samples`;
    document.getElementById("c-ai").textContent =
      `${this.aiTimes.length} samples`;

    // normalize bar (biar proporsional)
    const max = Math.max(...this.ndnTimes, ...this.aiTimes, 1);

    const ndnWidth = (avgNDN / max) * 100;
    const aiWidth = (avgAI / max) * 100;

    document.getElementById("bar-ndn").style.width = ndnWidth + "%";
    document.getElementById("bar-ai").style.width = aiWidth + "%";
    document.getElementById("bar-save").style.width = saving + "%";

    const logBox = document.getElementById("log-boxs");
    // reset state
    if (!entry) {
      logBox.innerHTML = `<span class="text-gray-400 text-[11px]">— waiting for latency events —</span>`;
      return;
    } else {
      // create log row
      const el = document.createElement("div");
      el.className = "flex gap-2 items-baseline text-[12px]";

      el.innerHTML = `
      <span class="text-gray-400 min-w-[62px]">${entry.time}</span>
      <span class="text-[10px] px-[7px] py-[1px] rounded font-medium ${
        entry.type === "NDN"
          ? "bg-[#E1F5EE] text-[#085041]"
          : "bg-[#EEEDFE] text-[#3C3489]"
      }">
        ${entry.type}
      </span>
      <span class="text-gray-600">${entry.duration} ms</span>
    `;

      logBox.appendChild(el);
      logBox.scrollTop = logBox.scrollHeight;
    }

    // hapus placeholder pertama
    if (this.ndnTimes.length + this.aiTimes.length === 1) {
      logBox.innerHTML = "";
    }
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
