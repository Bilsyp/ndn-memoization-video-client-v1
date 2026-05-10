import Papa from "papaparse";

export class MemoStatsManager {
  constructor() {
    this.hits = 0;
    this.misses = 0;
    this.history = [];
    const selectElem = document.getElementById("selectAbr");
    if (selectElem) {
      selectElem.addEventListener("change", (e) => {
        // Reset jika pindah ke mode selain NDN_RL
        // (asumsi Memoization hanya berjalan di mode NDN)
        if (e.target.value !== "NDN_RL") {
          this.reset();
        }
      });
    }
    document.querySelector("#memo_download").addEventListener("click", () => {
      this.downloadHistoryAsCSV("history.csv"); // pakai arrow function agar `this` tetap bound ke class
    });
  }

  recordResult(isHit) {
    if (isHit) {
      this.hits++;
    } else {
      this.misses++;
    }

    const ratio = this.getHitRatio();

    // simpan history
    const entry = {
      time: new Date().toLocaleTimeString(),
      isHit,
      ratio,
    };
    this.history.push(entry);

    // console.log(
    //   `📊 [Stats] Memo Hit: ${isHit ? "✅ YES" : "❌ NO"} | CHR: ${ratio}%`,
    // );

    // 🔥 update UI
    this.updateUI(entry);
  }

  getHitRatio() {
    const total = this.hits + this.misses;
    if (total === 0) return 0;
    return ((this.hits / total) * 100).toFixed(2);
  }

  reset() {
    this.hits = 0;
    this.misses = 0;
    this.history = [];
    console.log("MemoStatsManager: Statistics Reset.");
    this.updateUI();
  }

  // 🔥 CORE: sync ke HTML
  updateUI(entry = null) {
    // update angka
    document.getElementById("val-hits").textContent = this.hits;
    document.getElementById("val-misses").textContent = this.misses;

    const ratio = this.getHitRatio();
    document.getElementById("val-chr").textContent = ratio + "%";
    document.getElementById("chr-bar").style.width = ratio + "%";

    const logBox = document.getElementById("log-box");

    // kalau reset → kosongin
    if (!entry) {
      logBox.innerHTML = `<span class="text-gray-400 text-[11px]">— waiting for memo events —</span>`;
      return;
    }

    // hapus placeholder pertama
    if (this.history.length === 1) {
      logBox.innerHTML = "";
    }

    // bikin log entry
    const el = document.createElement("div");
    el.className = "flex gap-2 items-baseline text-[11px]";

    el.innerHTML = `
      <span class="text-gray-400 min-w-[60px]">${entry.time}</span>
      <span class="${entry.isHit ? "text-[#1D9E75]" : "text-[#D85A30]"}">
        ${entry.isHit ? "HIT" : "MISS"}
      </span>
      <span class="text-gray-500">CHR ${entry.ratio}%</span>
    `;

    logBox.appendChild(el);

    // auto scroll ke bawah
    logBox.scrollTop = logBox.scrollHeight;
  }
  downloadHistoryAsCSV(filename = "history.csv") {
    if (!this.history || this.history.length === 0) {
      alert("Tidak ada data untuk didownload!");
      return;
    }
    const formattedHistory = this.history.map((entry) => ({
      time: entry.time,
      isHit: entry.isHit ? "HIT" : "MISS",
      ratio: entry.ratio,
    }));
    const csv = Papa.unparse(formattedHistory, {
      header: true,
      quotes: true,
      newline: "\r\n",
    });

    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");
    link.href = url;
    link.setAttribute("download", `Memo_Report_${new Date().getTime()}.csv`);

    document.body.appendChild(link);
    link.click();

    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }
}

// init
