export class StabilityMonitor {
  constructor() {
    this.networkChangeEventTime = null;
    this.targetBitrateReached = false;
    this.convergenceHistory = [];
  }

  triggerNetworkEvent(eventLabel, expectedBitrateIndex) {
    this.networkChangeEventTime = performance.now();
    this.expectedIndex = expectedBitrateIndex;
    this.targetBitrateReached = false;
    this.currentEventLabel = eventLabel;

    this.updateUI({
      type: "EVENT",
      label: eventLabel,
    });
  }

  checkAdaptation(actualBitrateIndex) {
    if (this.networkChangeEventTime && !this.targetBitrateReached) {
      if (actualBitrateIndex === this.expectedIndex) {
        const duration =
          (performance.now() - this.networkChangeEventTime) / 1000;

        this.targetBitrateReached = true;

        this.convergenceHistory.push({
          event: this.currentEventLabel,
          duration: duration.toFixed(2),
        });

        this.networkChangeEventTime = null;

        this.updateUI({
          type: "CONVERGED",
          label: this.currentEventLabel,
          duration: duration.toFixed(2),
        });
      }
    }
  }

  getAverageConvergence() {
    if (this.convergenceHistory.length === 0) return 0;
    const sum = this.convergenceHistory.reduce(
      (a, b) => a + parseFloat(b.duration),
      0,
    );
    return (sum / this.convergenceHistory.length).toFixed(2);
  }

  reset() {
    this.networkChangeEventTime = null;
    this.targetBitrateReached = false;
    this.convergenceHistory = [];

    this.updateUI(); // reset UI
  }

  // 🔥 UI CORE
  updateUI(event = null) {
    const avg = this.getAverageConvergence();
    const last = this.convergenceHistory[this.convergenceHistory.length - 1];

    // values
    document.getElementById("v-avg").textContent = avg == 0 ? "—" : avg + "s";

    document.getElementById("v-last").textContent = last
      ? last.duration + "s"
      : "—";

    document.getElementById("sub-last").textContent = last
      ? last.event
      : "no data yet";

    document.getElementById("v-count").textContent =
      this.convergenceHistory.length;

    document.getElementById("sub-count").textContent =
      `${this.convergenceHistory.length} converged`;

    // bars (simple normalize)
    const max = Math.max(
      ...this.convergenceHistory.map((c) => parseFloat(c.duration)),
      1,
    );

    const avgWidth = (avg / max) * 100;
    const lastWidth = last ? (last.duration / max) * 100 : 0;

    document.getElementById("bar-avg").style.width = avgWidth + "%";
    document.getElementById("bar-last").style.width = lastWidth + "%";
    document.getElementById("bar-count").style.width =
      Math.min(this.convergenceHistory.length * 20, 100) + "%";

    // status pill
    const status = document.getElementById("status-pill");

    if (this.networkChangeEventTime && !this.targetBitrateReached) {
      status.textContent = "adapting";
      status.className =
        "text-[10px] px-2 py-[2px] rounded-full font-medium bg-[#FAECE7] text-[#993C1D]";
    } else {
      status.textContent = "stable";
      status.className =
        "text-[10px] px-2 py-[2px] rounded-full font-medium bg-[#E1F5EE] text-[#085041]";
    }

    const timeline = document.getElementById("timeline");
    const logBox = document.getElementById("log-boxs4");

    if (!event) {
      timeline.innerHTML = `<span class="text-[11px] text-gray-400 font-mono">— no events yet —</span>`;
      logBox.innerHTML = `<span class="text-gray-400 text-[11px]">— waiting for stability events —</span>`;
      return;
    }

    // clear placeholder
    if (this.convergenceHistory.length === 1 || event.type === "EVENT") {
      timeline.innerHTML = "";
      logBox.innerHTML = "";
    }

    // --- TIMELINE ---
    const tl = document.createElement("div");
    tl.className = "flex flex-col gap-[2px]";

    const dotColor = event.type === "EVENT" ? "bg-[#EF9F27]" : "bg-[#1D9E75]";

    tl.innerHTML = `
      <div class="flex items-center gap-2 text-[11px] font-mono">
        <div class="w-2 h-2 rounded-full ${dotColor}"></div>
        <span class="text-gray-500">${event.label}</span>
        ${
          event.duration
            ? `<span class="text-gray-400">(${event.duration}s)</span>`
            : ""
        }
      </div>
    `;

    timeline.appendChild(tl);

    // --- LOG ---
    const row = document.createElement("div");
    row.className = "flex gap-2 items-baseline text-[11px] font-mono";

    const badgeClass =
      event.type === "EVENT"
        ? "bg-[#FAEEDA] text-[#633806]"
        : "bg-[#E1F5EE] text-[#085041]";

    row.innerHTML = `
      <span class="text-gray-400 min-w-[62px]">${new Date().toLocaleTimeString()}</span>
      <span class="text-[10px] px-[7px] py-[1px] rounded font-medium ${badgeClass}">
        ${event.type}
      </span>
      <span class="text-gray-600">${event.label}</span>
      ${
        event.duration
          ? `<span class="text-gray-400">${event.duration}s</span>`
          : ""
      }
    `;

    logBox.appendChild(row);
    logBox.scrollTop = logBox.scrollHeight;
  }
}

const stabilityMonitor = new StabilityMonitor();
