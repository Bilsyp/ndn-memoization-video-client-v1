import Papa from "papaparse";

/**
 * QoEMonitor — QoE sesi playback
 * =============================================================================
 * Waktu dibagi dua: PLAY (video jalan) dan STALL (rebuffering setelah playback mulai).
 * Keduanya diintegrasikan terus-menerus, jadi:
 *   sessionTime  = playTime + stallTime
 *   rebuffRatio  = stallTime / sessionTime            (dulu stall terhitung dua kali)
 *   avgBitrate   = Σ bitrate·dt selama PLAY / playTime (stall tidak ikut membobot bitrate)
 *
 * Skor utama = QoE linear yang SAMA dengan eval sim (ModelV42.summarize, per segmen):
 *   QoE = mean_seg(bitrate) − 3.4 · Σstall / N − Σ|Δbitrate| / N,   N = playTime / 5 s
 *   (bitrate Mbps; 3.4 = bitrate tertinggi; 5 s = durasi segmen)
 * Skor lama tetap diekspor sebagai `qoe_legacy` supaya bisa dibandingkan.
 *
 * Catatan: event `adaptation` Shaka terjadi saat segmen bitrate baru mulai DIUNDUH, bukan saat
 * mulai DIPUTAR. Untuk avg bitrate selisihnya kecil (± isi buffer), tapi perlu disebut di paper.
 *
 * Alur yang diharapkan (media-player.js):
 *   reset() -> setRunId(id) -> recordSwitch(bw) (startup, tidak dihitung) -> startPlayback(bw)
 *   -> recordSwitch / recordStallStart / recordStallEnd ... -> markEnded()
 * =============================================================================
 */

const DOM_IDS = {
  downloadBtn: "btn-download-qoe",
  logBox: "log-box-qoe",
  score: "score",
  scoreMessage: "score-message",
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

export const QOE_PARAMS = Object.freeze({
  SEGMENT_DURATION_S: 5.0,
  REBUF_PENALTY: 3.4, // = max(BITRATES), sama dengan ModelV42.REBUF_PENALTY
  SMOOTH_PENALTY: 1.0,
});

const BITRATE_GAUGE_BPS = 5_000_000;
const LOG_BOX_MAX_LINES = 200;
const TICK_MS = 1000;

let activeInstance = null;
let downloadWired = false;

function wireDownloadOnce() {
  if (downloadWired || typeof document === "undefined") return;
  const btn = document.getElementById(DOM_IDS.downloadBtn);
  if (!btn) return;
  btn.addEventListener("click", () => activeInstance?.exportToCSV());
  downloadWired = true;
}

/** QoE linear per segmen, rumus eval sim. null kalau belum ada waktu putar. */
export function qoeLinear({
  playTimeS,
  avgBitrateMbps,
  stallTimeS,
  sumAbsDeltaMbps,
}) {
  const n = playTimeS / QOE_PARAMS.SEGMENT_DURATION_S;
  if (!(n > 0)) return null;
  return (
    avgBitrateMbps -
    (QOE_PARAMS.REBUF_PENALTY * stallTimeS) / n -
    (QOE_PARAMS.SMOOTH_PENALTY * sumAbsDeltaMbps) / n
  );
}

export class QoEMonitor {
  constructor() {
    this.runId = null;
    this.ticker_ = null;
    this.resetState_();
    activeInstance = this;
    wireDownloadOnce();
  }

  resetState_() {
    this.hasStartedPlayback = false;
    this.ended = false;
    this.playStartMs = null;
    this.lastTickMs = null;

    this.playMs = 0;
    this.weightedBitrateMs = 0; // Σ bitrate(bps) · dt(ms) selama play

    this.currentBitrate = 0;
    this.lastSwitchTime = null;
    this.switchCount = 0;
    this.sumAbsDeltaMbps = 0;
    this.bitrateHistory = []; // [{bitrate, duration}] untuk sparkline

    this.stallStartTime = null;
    this.totalStallTime = 0; // detik
    this.stallCount = 0;

    this.records = [];
  }

  setRunId(runId) {
    this.runId = runId;
  }

  // ---------------------------------------------------------------------------
  // Integrasi waktu
  // ---------------------------------------------------------------------------
  accumulate_(now = performance.now()) {
    if (!this.hasStartedPlayback || this.ended || this.lastTickMs === null)
      return;
    const dt = now - this.lastTickMs;
    if (dt > 0 && this.stallStartTime === null) {
      this.playMs += dt;
      this.weightedBitrateMs += this.currentBitrate * dt;
    }
    this.lastTickMs = now;
  }

  // ---------------------------------------------------------------------------
  // Event
  // ---------------------------------------------------------------------------
  /** Dipanggil di event `playing` PERTAMA run ini. */
  startPlayback(initialBitrate) {
    if (this.hasStartedPlayback) return;
    const now = performance.now();
    this.hasStartedPlayback = true;
    this.playStartMs = now;
    this.lastTickMs = now;
    this.lastSwitchTime = now;
    if (initialBitrate > 0) this.currentBitrate = initialBitrate;
    this.startTicker_();
    this.updateUI({
      type: "PLAYING",
      value: this.currentBitrate
        ? `${(this.currentBitrate / 1e6).toFixed(2)} Mbps`
        : "",
    });
  }

  recordSwitch(newBitrate) {
    if (!(newBitrate > 0)) return;

    // Sebelum playback: hanya menentukan bitrate awal, bukan switch
    if (!this.hasStartedPlayback) {
      this.currentBitrate = newBitrate;
      return;
    }
    if (this.ended || newBitrate === this.currentBitrate) return;

    const now = performance.now();
    this.accumulate_(now);
    if (this.currentBitrate > 0) {
      this.bitrateHistory.push({
        bitrate: this.currentBitrate,
        duration: (now - this.lastSwitchTime) / 1000,
      });
      this.switchCount++;
      this.sumAbsDeltaMbps += Math.abs(newBitrate - this.currentBitrate) / 1e6;
    }
    const from = this.currentBitrate;
    this.currentBitrate = newBitrate;
    this.lastSwitchTime = now;
    this.updateUI({
      type: "SWITCH",
      value: `${(from / 1e6).toFixed(2)} → ${(newBitrate / 1e6).toFixed(2)} Mbps`,
    });
  }

  recordStallStart() {
    if (!this.hasStartedPlayback || this.ended || this.stallStartTime !== null)
      return; // tidak dobel
    const now = performance.now();
    this.accumulate_(now);
    this.stallStartTime = now;
    this.stallCount++;
    this.updateUI({ type: "STALL_START" });
  }

  recordStallEnd() {
    if (this.stallStartTime === null) return;
    const now = performance.now();
    const stallS = (now - this.stallStartTime) / 1000;
    this.totalStallTime += stallS;
    this.stallStartTime = null;
    this.lastTickMs = now; // waktu stall tidak masuk play
    this.updateUI({ type: "STALL_END", value: `${stallS.toFixed(2)}s` });
  }

  markEnded() {
    if (this.ended) return;
    this.recordStallEnd();
    this.accumulate_();
    this.updateUI({ type: "ENDED" });
    this.ended = true;
    this.stopTicker_();
  }

  // ---------------------------------------------------------------------------
  // Statistik
  // ---------------------------------------------------------------------------
  getStats() {
    const now = performance.now();
    this.accumulate_(now);

    const currentStall =
      this.stallStartTime !== null ? (now - this.stallStartTime) / 1000 : 0;
    const stallTimeS = this.totalStallTime + currentStall;
    const playTimeS = this.playMs / 1000;
    const sessionTimeS = playTimeS + stallTimeS;

    const avgBitrate =
      this.playMs > 0
        ? this.weightedBitrateMs / this.playMs
        : this.currentBitrate;
    const avgBitrateMbps = avgBitrate / 1e6;
    const rebuffRatio =
      sessionTimeS > 0 ? (stallTimeS / sessionTimeS) * 100 : 0;
    const switchFreq =
      sessionTimeS > 0 ? this.switchCount / (sessionTimeS / 60) : 0;

    const stats = {
      // nama lama (dipakai UI / kode lain)
      avgBitrate,
      rebuffRatio,
      switchFreq,
      totalTime: sessionTimeS,
      effectiveStallTime: stallTimeS,
      // tambahan
      playTimeS,
      stallTimeS,
      sessionTimeS,
      stallCount: this.stallCount,
      switchCount: this.switchCount,
      avgBitrateMbps,
      sumAbsDeltaMbps: this.sumAbsDeltaMbps,
      segmentsEquivalent: playTimeS / QOE_PARAMS.SEGMENT_DURATION_S,
    };
    stats.qoeLinear = qoeLinear(stats);
    stats.qoeLegacy = avgBitrateMbps - rebuffRatio * 0.5 - switchFreq * 0.1;
    return stats;
  }

  /** Skor yang ditampilkan = QoE linear (sama dengan eval sim). */
  calculateQoE(stats = this.getStats()) {
    return (stats.qoeLinear ?? 0).toFixed(2);
  }

  getSummary() {
    return {
      runId: this.runId,
      params: QOE_PARAMS,
      stats: this.getStats(),
      records: [...this.records],
    };
  }

  captureRecord(eventType, eventValue, stats) {
    this.records.push({
      run_id: this.runId ?? "",
      timestamp: new Date().toISOString(),
      session_s: stats.sessionTimeS.toFixed(2),
      play_s: stats.playTimeS.toFixed(2),
      event: eventType || "PERIODIC_CHECK",
      value: eventValue || "-",
      qoe_linear: stats.qoeLinear == null ? "" : stats.qoeLinear.toFixed(4),
      qoe_legacy: stats.qoeLegacy.toFixed(4),
      avg_bitrate_mbps: stats.avgBitrateMbps.toFixed(4),
      current_bitrate_mbps: (this.currentBitrate / 1e6).toFixed(4),
      rebuff_ratio_percent: stats.rebuffRatio.toFixed(3),
      stall_count: stats.stallCount,
      total_stall_sec: stats.stallTimeS.toFixed(3),
      switch_count: stats.switchCount,
      sum_abs_delta_mbps: stats.sumAbsDeltaMbps.toFixed(4),
    });
  }

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------
  startTicker_() {
    this.stopTicker_();
    if (typeof setInterval === "undefined") return;
    this.ticker_ = setInterval(() => {
      if (activeInstance === this) this.updateUI();
    }, TICK_MS);
  }

  stopTicker_() {
    if (this.ticker_) clearInterval(this.ticker_);
    this.ticker_ = null;
  }

  updateUI(event = null) {
    const stats = this.getStats();
    if (event) this.captureRecord(event.type, event.value, stats);
    if (activeInstance !== this || typeof document === "undefined") return;

    const score = stats.qoeLinear;
    this.setElementText(DOM_IDS.score, score == null ? "—" : score.toFixed(2));
    const msg = document.getElementById(DOM_IDS.scoreMessage);
    if (msg) {
      const base = "text-sm font-semibold p-4 rounded border ";
      if (score == null)
        msg.className = base + "bg-gray-50 border-gray-200 text-gray-700";
      else if (score > 1.5)
        msg.className =
          base + "bg-emerald-50 border-emerald-200 text-emerald-700";
      else if (score > 0)
        msg.className = base + "bg-amber-50 border-amber-200 text-amber-700";
      else msg.className = base + "bg-rose-50 border-rose-200 text-rose-700";
    }

    this.setElementText(
      DOM_IDS.bitrateVal,
      stats.avgBitrate ? `${stats.avgBitrateMbps.toFixed(2)} Mbps` : "—",
    );
    this.setElementText(DOM_IDS.rebuffVal, `${stats.rebuffRatio.toFixed(2)}%`);
    this.setElementText(
      DOM_IDS.switchVal,
      `${stats.switchFreq.toFixed(2)} /min`,
    );
    this.setElementText(
      DOM_IDS.rebuffSub,
      `${stats.stallTimeS.toFixed(2)}s total stall · ${stats.stallCount}×`,
    );
    this.setElementText(
      DOM_IDS.switchSub,
      `${stats.switchCount} total switches`,
    );

    this.setBarWidth(
      DOM_IDS.bitrateBar,
      (stats.avgBitrate / BITRATE_GAUGE_BPS) * 100,
    );
    this.setBarWidth(DOM_IDS.rebuffBar, stats.rebuffRatio * 5);
    this.setBarWidth(DOM_IDS.switchBar, stats.switchFreq * 20);

    const t = stats.sessionTimeS;
    this.setElementText(
      DOM_IDS.uptime,
      `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(Math.floor(t % 60)).padStart(2, "0")}`,
    );
    this.renderSpark();

    const logBox = document.getElementById(DOM_IDS.logBox);
    if (!logBox || !event) return;
    if (this.records.length === 1) logBox.innerHTML = "";
    const el = document.createElement("div");
    el.className = "flex gap-2 items-baseline text-[11px] font-mono mb-1";
    const badge =
      event.type === "SWITCH"
        ? "bg-indigo-900/50 text-indigo-300 border border-indigo-700"
        : event.type.includes("STALL")
          ? "bg-amber-900/50 text-amber-300 border border-amber-700"
          : "bg-emerald-900/50 text-emerald-300 border border-emerald-700";
    el.innerHTML = `
      <span class="text-gray-500 min-w-15.5">${new Date().toLocaleTimeString()}</span>
      <span class="text-[10px] px-1.5 py-px rounded font-medium ${badge}">${event.type.replace("_", " ")}</span>
      ${event.value ? `<span class="text-gray-300">${event.value}</span>` : ""}`;
    logBox.appendChild(el);
    while (logBox.childElementCount > LOG_BOX_MAX_LINES)
      logBox.firstElementChild.remove();
    logBox.scrollTop = logBox.scrollHeight;
  }

  renderSpark() {
    const container =
      typeof document !== "undefined"
        ? document.getElementById(DOM_IDS.sparkline)
        : null;
    if (!container) return;
    container.innerHTML = "";
    const bitrates = [
      ...this.bitrateHistory.slice(-20).map((d) => d.bitrate),
      this.currentBitrate,
    ].filter((b) => b > 0);
    if (bitrates.length === 0) return;
    const max = Math.max(...bitrates);
    for (const br of bitrates) {
      const bar = document.createElement("div");
      bar.className = "flex-1 min-w-[4px] rounded-t";
      bar.style.height = `${(br / max) * 100}%`;
      bar.style.background = "#5b6776"; // netral: bukan warna sumber keputusan
      container.appendChild(bar);
    }
    this.setElementText(DOM_IDS.sparkMax, `${(max / 1e6).toFixed(2)} Mbps`);
  }

  exportToCSV(filename = `QoE_Report_${this.runId ?? Date.now()}.csv`) {
    if (this.records.length === 0) {
      alert("Belum ada data QoE untuk diekspor!");
      return;
    }
    const csv = Papa.unparse(this.records);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.style.visibility = "hidden";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  setElementText(id, text) {
    const el =
      typeof document !== "undefined" ? document.getElementById(id) : null;
    if (el) el.textContent = text;
  }

  setBarWidth(id, value) {
    const el =
      typeof document !== "undefined" ? document.getElementById(id) : null;
    if (el)
      el.style.width = `${Math.min(Math.max(Number(value) || 0, 0), 100)}%`;
  }

  reset() {
    this.stopTicker_();
    this.resetState_();
    activeInstance = this;
    if (typeof document !== "undefined") {
      const logBox = document.getElementById(DOM_IDS.logBox);
      if (logBox)
        logBox.innerHTML = `<span class="text-gray-500 text-[11px] italic">— waiting for QoE events —</span>`;
    }
    this.updateUI();
  }
}
