import Papa from "papaparse";

export class QoEMonitor {
  constructor() {
    this.startPlayTime = performance.now();
    this.lastSwitchTime = performance.now();
    this.records = []; // Array untuk menampung history data
    this.totalStallTime = 0;
    this.stallStartTime = null;
    this.hasStartedPlayback = false;
    this.switchCount = 0;
    this.bitrateHistory = [];
    this.currentBitrate = 0;
    document.querySelector("#qoe_download").addEventListener("click", () => {
      this.exportToCSV("historyQOE.csv"); // pakai arrow function agar `this` tetap bound ke class
    });
  }

  captureRecord(eventType, eventValue) {
    const stats = this.getStats();
    const qoeScore = this.calculateQoE(stats);

    this.records.push({
      timestamp: new Date().toISOString(),
      uptime: stats.totalTime.toFixed(2),
      event: eventType || "PERIODIC_CHECK",
      value: eventValue || "-",
      qoe_score: qoeScore,
      avg_bitrate_mbps: (stats.avgBitrate / 1e6).toFixed(2),
      rebuff_ratio_percent: stats.rebuffRatio.toFixed(2),
      switch_count: this.switchCount,
      total_stall_sec: stats.effectiveStallTime.toFixed(2),
    });
  }
  exportToCSV() {
    if (this.records.length === 0) {
      alert("Belum ada data untuk diekspor!");
      return;
    }

    const csv = Papa.unparse(this.records);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `QoE_Report_${new Date().getTime()}.csv`);
    link.style.visibility = "hidden";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }
  // --- STATS LOGIC (DIPERBARUI) ---
  getStats() {
    const now = performance.now();
    const totalTime = (now - this.startPlayTime) / 1000;

    // Menghitung stall yang sedang berlangsung (real-time)
    let currentStallSession = 0;
    if (this.stallStartTime) {
      currentStallSession = (now - this.stallStartTime) / 1000;
    }
    const effectiveStallTime = this.totalStallTime + currentStallSession;

    // Menghitung weighted bitrate
    let totalWeightedBitrate = 0;
    this.bitrateHistory.forEach((item) => {
      totalWeightedBitrate += item.bitrate * item.duration;
    });

    // Menambahkan durasi bitrate saat ini
    totalWeightedBitrate +=
      (this.currentBitrate * (now - this.lastSwitchTime)) / 1000;

    const avgBitrate = totalWeightedBitrate / totalTime;

    // Rumus Ratio: (Macet / (Tonton + Macet))
    const rebuffRatio =
      (effectiveStallTime / (totalTime + effectiveStallTime)) * 100;

    const switchFreq = this.switchCount / (totalTime / 60); // per menit

    return {
      avgBitrate,
      rebuffRatio,
      switchFreq,
      totalTime,
      effectiveStallTime,
    };
  }

  // --- QOE SCORE CALCULATION ---
  calculateQoE(stats) {
    const { avgBitrate, rebuffRatio, switchFreq } = stats;

    // Rumus tanpa Math.max(0, ...) agar nilai negatif terlihat
    const rawScore = avgBitrate / 1e6 - rebuffRatio * 0.5 - switchFreq * 0.1;

    return rawScore.toFixed(2); // Mengembalikan nilai apa adanya
  }
  // --- UI CORE (DIPERBARUI) ---
  updateUI(event = null) {
    const stats = this.getStats();
    const {
      avgBitrate,
      rebuffRatio,
      switchFreq,
      totalTime,
      effectiveStallTime,
    } = stats;

    // Update QoE Score Utama
    const qoeScore = this.calculateQoE(stats);
    const scoreEl = document.getElementById("score");
    if (scoreEl) {
      scoreEl.textContent = qoeScore;
      // Feedback visual berdasarkan angka
      if (qoeScore > 1.5) scoreEl.className = "text-green-600";
      else if (qoeScore > 0) scoreEl.className = "text-yellow-600";
      else scoreEl.className = "text-red-600";
    }
    if (event) {
      this.captureRecord(event.type, event.value);
    }
    // Update Label Values
    document.getElementById("v-br").textContent = avgBitrate
      ? (avgBitrate / 1e6).toFixed(2) + " Mbps"
      : "—";

    document.getElementById("v-rb").textContent = rebuffRatio
      ? rebuffRatio.toFixed(2) + "%"
      : "—";

    document.getElementById("v-sw").textContent = switchFreq
      ? switchFreq.toFixed(2)
      : "—";

    // Update Sub-info Detail
    document.getElementById("sub-rb").textContent =
      effectiveStallTime.toFixed(2) + "s total stall";

    document.getElementById("sub-sw").textContent =
      this.switchCount + " total switches";

    // Update Progress Bars
    document.getElementById("bar-br").style.width =
      Math.min((avgBitrate / 5_000_000) * 100, 100) + "%";

    document.getElementById("bar-rb").style.width =
      Math.min(rebuffRatio, 100) + "%";

    document.getElementById("bar-sw").style.width =
      Math.min(switchFreq * 20, 100) + "%";

    // Update Uptime Badge
    const min = Math.floor(totalTime / 60)
      .toString()
      .padStart(2, "0");
    const sec = Math.floor(totalTime % 60)
      .toString()
      .padStart(2, "0");
    document.getElementById("uptime-badge").textContent = `${min}:${sec}`;

    this.renderSpark();

    // Log Logic
    const logBox = document.getElementById("log-boxs3");
    if (!event) {
      if (!logBox.innerHTML) {
        logBox.innerHTML = `<span class="text-gray-400 text-[11px]">— waiting for QoE events —</span>`;
      }
      return;
    }

    if (this.bitrateHistory.length === 0 && this.switchCount === 0) {
      logBox.innerHTML = "";
    }

    const el = document.createElement("div");
    el.className = "flex gap-2 items-baseline text-[11px] font-mono mb-1";

    const badgeClass =
      event.type === "SWITCH"
        ? "bg-[#EEEDFE] text-[#3C3489]"
        : event.type.includes("STALL")
          ? "bg-[#FAEEDA] text-[#633806]"
          : "bg-[#E1F5EE] text-[#085041]";

    el.innerHTML = `
      <span class="text-gray-400 min-w-[62px]">${new Date().toLocaleTimeString()}</span>
      <span class="text-[10px] px-[7px] py-[1px] rounded font-medium ${badgeClass}">
        ${event.type.replace("_", " ")}
      </span>
      ${event.value ? `<span class="text-gray-600">${event.value}</span>` : ""}
    `;

    logBox.appendChild(el);
    logBox.scrollTop = logBox.scrollHeight;
  }

  // --- METODE LAINNYA ---
  recordSwitch(newBitrate) {
    const now = performance.now();
    const duration = (now - this.lastSwitchTime) / 1000;
    if (this.currentBitrate > 0) {
      this.bitrateHistory.push({ bitrate: this.currentBitrate, duration });
      this.switchCount++;
    }
    this.currentBitrate = newBitrate;
    this.lastSwitchTime = now;
    this.updateUI({
      type: "SWITCH",
      value: (newBitrate / 1e6).toFixed(2) + " Mbps",
    });
  }

  recordStallStart() {
    this.stallStartTime = performance.now();
    this.updateUI({ type: "STALL_START" });
  }

  recordStallEnd() {
    if (this.stallStartTime) {
      const stallDuration = (performance.now() - this.stallStartTime) / 1000;
      this.totalStallTime += stallDuration;
      this.stallStartTime = null;
      this.updateUI({
        type: "STALL_END",
        value: stallDuration.toFixed(2) + "s",
      });
    }
  }

  renderSpark() {
    const container = document.getElementById("spark");
    if (!container) return;
    container.innerHTML = "";
    const data = this.bitrateHistory.slice(-20);
    if (data.length === 0) return;
    const max = Math.max(...data.map((d) => d.bitrate), this.currentBitrate);
    data.forEach((d) => {
      const bar = document.createElement("div");
      bar.className = "flex-1 min-w-[4px] rounded-t";
      bar.style.height = (d.bitrate / max) * 100 + "%";
      bar.style.background = "#378ADD";
      container.appendChild(bar);
    });
    document.getElementById("spark-max").textContent =
      (max / 1e6).toFixed(2) + " Mbps";
  }
  reset() {
    this.startPlayTime = performance.now();
    this.lastSwitchTime = performance.now();
    this.totalStallTime = 0;
    this.stallStartTime = null;
    this.switchCount = 0;
    this.bitrateHistory = [];
    this.currentBitrate = 0;
    this.hasStartedPlayback = false; // <-- Pastikan ini direset jadi false

    // Bersihkan log box secara manual agar tampilan bersih
    const logBox = document.getElementById("log-boxs3");
    if (logBox) logBox.innerHTML = "";

    this.updateUI();
  }
}
