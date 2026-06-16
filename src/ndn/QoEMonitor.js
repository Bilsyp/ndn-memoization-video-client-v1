import Papa from "papaparse";

// CENTRALIZED DOM SELECTORS - 100% Sinchronized with index_2.html!
const DOM_IDS = {
  downloadBtn: "btn-download-qoe",
  logBox: "log-box-qoe",
  score: "score",
  scoreMessage: "score-message", // Tambahan: Untuk styling container score
  bitrateVal: "v-br",
  rebuffVal: "v-rb",
  switchVal: "v-sw",
  rebuffSub: "sub-rb",
  switchSub: "sub-sw",
  bitrateBar: "bar-br",
  rebuffBar: "bar-rb",
  switchBar: "bar-sw",
  uptime: "uptime-badge",
  sparkline: "spark",
  sparkMax: "spark-max",
};

export class QoEMonitor {
  constructor() {
    this.startPlayTime = performance.now();
    this.lastSwitchTime = performance.now();
    this.records = [];
    this.totalStallTime = 0;
    this.stallStartTime = null;
    this.hasStartedPlayback = false;
    this.switchCount = 0;
    this.bitrateHistory = [];
    this.currentBitrate = 0;

    const downloadBtn = document.getElementById(DOM_IDS.downloadBtn);
    if (downloadBtn) {
      downloadBtn.addEventListener("click", () => this.exportToCSV());
    }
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
    URL.revokeObjectURL(url); // Clean up memory leak
  }

  getStats() {
    const now = performance.now();
    const totalTime = (now - this.startPlayTime) / 1000;

    let currentStallSession = 0;
    if (this.stallStartTime) {
      currentStallSession = (now - this.stallStartTime) / 1000;
    }
    const effectiveStallTime = this.totalStallTime + currentStallSession;

    let totalWeightedBitrate = 0;
    this.bitrateHistory.forEach((item) => {
      totalWeightedBitrate += item.bitrate * item.duration;
    });

    totalWeightedBitrate +=
      (this.currentBitrate * (now - this.lastSwitchTime)) / 1000;
    const avgBitrate = totalTime > 0 ? totalWeightedBitrate / totalTime : 0;

    const rebuffRatio =
      totalTime + effectiveStallTime > 0
        ? (effectiveStallTime / (totalTime + effectiveStallTime)) * 100
        : 0;
    const switchFreq = totalTime > 0 ? this.switchCount / (totalTime / 60) : 0;

    return {
      avgBitrate,
      rebuffRatio,
      switchFreq,
      totalTime,
      effectiveStallTime,
    };
  }

  calculateQoE(stats) {
    const { avgBitrate, rebuffRatio, switchFreq } = stats;
    // Standar rumus QoE linear sederhana
    const rawScore = avgBitrate / 1e6 - rebuffRatio * 0.5 - switchFreq * 0.1;
    return rawScore.toFixed(2);
  }

  updateUI(event = null) {
    const stats = this.getStats();
    const {
      avgBitrate,
      rebuffRatio,
      switchFreq,
      totalTime,
      effectiveStallTime,
    } = stats;
    const qoeScore = parseFloat(this.calculateQoE(stats));

    // 1. Update Score & Dinamis Warna Alert Bok Box
    const scoreEl = document.getElementById(DOM_IDS.score);
    const scoreMsgEl = document.getElementById(DOM_IDS.scoreMessage);

    if (scoreEl) scoreEl.textContent = qoeScore.toFixed(2);

    if (scoreMsgEl) {
      if (qoeScore > 1.5) {
        scoreMsgEl.className =
          "text-sm font-semibold p-2 rounded border font-mono bg-emerald-50 border-emerald-200 text-emerald-700";
      } else if (qoeScore > 0) {
        scoreMsgEl.className =
          "text-sm font-semibold p-2 rounded border font-mono bg-amber-50 border-amber-200 text-amber-700";
      } else {
        scoreMsgEl.className =
          "text-sm font-semibold p-2 rounded border font-mono bg-rose-50 border-rose-200 text-rose-700";
      }
    }

    if (event) {
      this.captureRecord(event.type, event.value);
    }

    // 2. Update Informasi Teks Indikator Utama
    this.setElementText(
      DOM_IDS.bitrateVal,
      avgBitrate ? `${(avgBitrate / 1e6).toFixed(2)} Mbps` : "—",
    );
    this.setElementText(DOM_IDS.rebuffVal, `${rebuffRatio.toFixed(2)}%`);
    this.setElementText(DOM_IDS.switchVal, `${switchFreq.toFixed(2)} /min`);
    this.setElementText(
      DOM_IDS.rebuffSub,
      `${effectiveStallTime.toFixed(2)}s total stall`,
    );
    this.setElementText(
      DOM_IDS.switchSub,
      `${this.switchCount} total switches`,
    );

    // 3. Update Lebar Grafik Progress Bar (Max Bitrate Gauge di-set ke 5 Mbps)
    this.setBarWidth(DOM_IDS.bitrateBar, (avgBitrate / 5_000_000) * 100);
    this.setBarWidth(DOM_IDS.rebuffBar, rebuffRatio * 5); // dikali multiplier agar stall kecil tetap keliatan bar-nya
    this.setBarWidth(DOM_IDS.switchBar, switchFreq * 20);

    // 4. Update Uptime Timer Dashboard
    const min = Math.floor(totalTime / 60)
      .toString()
      .padStart(2, "0");
    const sec = Math.floor(totalTime % 60)
      .toString()
      .padStart(2, "0");
    this.setElementText(DOM_IDS.uptime, `${min}:${sec}`);

    // Render Sparkline Mini-Chart
    this.renderSpark();

    // 5. Log Box Event Listener UI Handler
    const logBox = document.getElementById(DOM_IDS.logBox);
    if (!logBox) return;

    if (!event) {
      if (this.records.length === 0) {
        logBox.innerHTML = `<span class="text-gray-500 text-[11px] italic">— waiting for QoE events —</span>`;
      }
      return;
    }

    if (this.records.length === 1) {
      logBox.innerHTML = "";
    }

    const el = document.createElement("div");
    el.className = "flex gap-2 items-baseline text-[11px] font-mono mb-1";

    const badgeClass =
      event.type === "SWITCH"
        ? "bg-indigo-900/50 text-indigo-300 border border-indigo-700"
        : event.type.includes("STALL")
          ? "bg-amber-900/50 text-amber-300 border border-amber-700"
          : "bg-emerald-900/50 text-emerald-300 border border-emerald-700";

    el.innerHTML = `
      <span class="text-gray-500 min-w-[62px]">${new Date().toLocaleTimeString()}</span>
      <span class="text-[10px] px-1.5 py-[1px] rounded font-medium ${badgeClass}">
        ${event.type.replace("_", " ")}
      </span>
      ${event.value ? `<span class="text-gray-300">${event.value}</span>` : ""}
    `;

    logBox.appendChild(el);
    logBox.scrollTop = logBox.scrollHeight;
  }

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
    const container = document.getElementById(DOM_IDS.sparkline);
    if (!container) return;
    container.innerHTML = "";

    const data = this.bitrateHistory.slice(-20);
    if (data.length === 0 && this.currentBitrate === 0) return;

    const bitrates = [...data.map((d) => d.bitrate), this.currentBitrate];
    const max = Math.max(...bitrates);

    bitrates.forEach((br) => {
      const bar = document.createElement("div");
      bar.className = "flex-1 min-w-[4px] rounded-t";
      bar.style.height = max > 0 ? (br / max) * 100 + "%" : "10%";
      bar.style.background = "#3b82f6"; // Tailwind Blue-500
      container.appendChild(bar);
    });

    const maxEl = document.getElementById(DOM_IDS.sparkMax);
    if (maxEl) maxEl.textContent = (max / 1e6).toFixed(2) + " Mbps";
  }

  setElementText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  setBarWidth(id, value) {
    const el = document.getElementById(id);
    if (el) el.style.width = `${Math.min(Math.max(value, 0), 100)}%`;
  }

  reset() {
    this.startPlayTime = performance.now();
    this.lastSwitchTime = performance.now();
    this.totalStallTime = 0;
    this.stallStartTime = null;
    this.switchCount = 0;
    this.bitrateHistory = [];
    this.currentBitrate = 0;
    this.hasStartedPlayback = false;
    this.records = [];

    const logBox = document.getElementById(DOM_IDS.logBox);
    if (logBox)
      logBox.innerHTML = `<span class="text-gray-500 text-[11px] italic">— waiting for QoE events —</span>`;

    this.updateUI();
  }
}
