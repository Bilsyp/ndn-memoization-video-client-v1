export class QoEMonitor {
  constructor() {
    this.startPlayTime = performance.now();
    this.lastSwitchTime = performance.now();

    this.totalStallTime = 0;
    this.stallStartTime = null;

    this.switchCount = 0;
    this.bitrateHistory = [];
    this.currentBitrate = 0;
  }

  // --- BITRATE ---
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

  // --- BUFFER ---
  recordStallStart() {
    this.stallStartTime = performance.now();

    this.updateUI({
      type: "STALL_START",
    });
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

  // --- STATS ---
  getStats() {
    const totalTime = (performance.now() - this.startPlayTime) / 1000;

    let totalWeightedBitrate = 0;
    this.bitrateHistory.forEach((item) => {
      totalWeightedBitrate += item.bitrate * item.duration;
    });

    totalWeightedBitrate +=
      (this.currentBitrate * (performance.now() - this.lastSwitchTime)) / 1000;

    const avgBitrate = totalWeightedBitrate / totalTime;
    const rebuffRatio =
      (this.totalStallTime / (totalTime + this.totalStallTime)) * 100;
    const switchFreq = this.switchCount / (totalTime / 60);

    return {
      avgBitrate,
      rebuffRatio,
      switchFreq,
      totalTime,
    };
  }

  reset() {
    this.startPlayTime = performance.now();
    this.lastSwitchTime = performance.now();
    this.totalStallTime = 0;
    this.stallStartTime = null;
    this.switchCount = 0;
    this.bitrateHistory = [];
    this.currentBitrate = 0;

    this.updateUI(); // reset UI
  }

  // --- UI CORE ---
  updateUI(event = null) {
    const { avgBitrate, rebuffRatio, switchFreq, totalTime } = this.getStats();

    // values
    document.getElementById("v-br").textContent = avgBitrate
      ? (avgBitrate / 1e6).toFixed(2) + " Mbps"
      : "—";

    document.getElementById("v-rb").textContent = rebuffRatio
      ? rebuffRatio.toFixed(2) + "%"
      : "—";

    document.getElementById("v-sw").textContent = switchFreq
      ? switchFreq.toFixed(2)
      : "—";

    // sub info
    document.getElementById("sub-rb").textContent =
      this.totalStallTime.toFixed(2) + "s total stall";

    document.getElementById("sub-sw").textContent =
      this.switchCount + " total switches";

    // bars (simple normalize)
    document.getElementById("bar-br").style.width =
      Math.min((avgBitrate / 5_000_000) * 100, 100) + "%"; // assume 5Mbps max

    document.getElementById("bar-rb").style.width =
      Math.min(rebuffRatio, 100) + "%";

    document.getElementById("bar-sw").style.width =
      Math.min(switchFreq * 20, 100) + "%";

    // uptime
    const min = Math.floor(totalTime / 60)
      .toString()
      .padStart(2, "0");
    const sec = Math.floor(totalTime % 60)
      .toString()
      .padStart(2, "0");
    document.getElementById("uptime-badge").textContent = `${min}:${sec}`;

    // --- SPARKLINE ---
    this.renderSpark();

    // --- LOG ---
    const logBox = document.getElementById("log-boxs3");

    if (!event) {
      logBox.innerHTML = `<span class="text-gray-400 text-[11px]">— waiting for QoE events —</span>`;
      document.getElementById("spark").innerHTML = "";
      return;
    }

    if (this.bitrateHistory.length === 0 && this.switchCount === 0) {
      logBox.innerHTML = "";
    }

    const el = document.createElement("div");
    el.className = "flex gap-2 items-baseline text-[11px] font-mono";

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

  renderSpark() {
    const container = document.getElementById("spark");
    container.innerHTML = "";

    const data = this.bitrateHistory.slice(-20); // last 20
    if (data.length === 0) return;

    const max = Math.max(...data.map((d) => d.bitrate));

    data.forEach((d) => {
      const bar = document.createElement("div");
      const h = (d.bitrate / max) * 100;

      bar.className = "flex-1 min-w-[4px] rounded-t";
      bar.style.height = h + "%";
      bar.style.background = "#378ADD";

      container.appendChild(bar);
    });

    document.getElementById("spark-max").textContent =
      (max / 1e6).toFixed(2) + " Mbps";
  }
}

const qoeMonitor = new QoEMonitor();
