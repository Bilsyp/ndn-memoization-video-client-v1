import Papa from "papaparse";

/**
 * LatencyMonitor — latency keputusan per sumber
 *
 * Tipe:
 *   NDN     memo dari cache NDN di client (consume)
 *   BRIDGE  bridge_hit / coalesced (lewat WebSocket, tanpa inferensi baru)
 *   AI      inferensi baru (WebSocket -> bridge -> inference server)
 *
 * Perbaikan:
 *  - Statistik lengkap per tipe: n, mean, p50, p95, max (dulu cuma mean, mean rentan outlier)
 *  - "NDN saving" = (mean AI - mean NDN) / mean AI, juga versi median di getStats()
 *  - BRIDGE tidak lagi tercampur ke AI (dulu bridge hit tercatat sebagai latency AI, bug B1)
 *  - Listener tombol download dipasang sekali per halaman, menunjuk instance aktif
 *  - Listener select lama dihapus; reset dari media-player
 */

const DOM_IDS = {
  downloadBtn: "btn-download-latency",
  logBox: "log-box-latency",
  avgNdnVal: "v-ndn",
  avgAiVal: "v-ai",
  savingVal: "v-save",
  countNdn: "c-ndn",
  countAi: "c-ai",
  barNdn: "bar-ndn",
  barAi: "bar-ai",
  barSave: "bar-save",
};

const GAUGE_MAX_MS = 500;
const LOG_BOX_MAX_LINES = 200;
const TYPE_COLOR = {
  NDN: "text-[#1D9E75]",
  BRIDGE: "text-[#B7791F]",
  AI: "text-[#4F46E5]",
};

let activeInstance = null;
let downloadWired = false;

function wireDownloadOnce() {
  if (downloadWired || typeof document === "undefined") return;
  const btn = document.getElementById(DOM_IDS.downloadBtn);
  if (!btn) return;
  btn.addEventListener("click", () => activeInstance?.downloadHistoryAsCSV());
  downloadWired = true;
}

export function summarize(arr) {
  if (!arr.length) return { n: 0, mean: null, p50: null, p95: null, max: null };
  const s = [...arr].sort((a, b) => a - b);
  const q = (p) => {
    const i = (s.length - 1) * p;
    const lo = Math.floor(i);
    const hi = Math.ceil(i);
    return s[lo] + (s[hi] - s[lo]) * (i - lo);
  };
  return {
    n: s.length,
    mean: s.reduce((a, b) => a + b, 0) / s.length,
    p50: q(0.5),
    p95: q(0.95),
    max: s[s.length - 1],
  };
}

export class LatencyMonitor {
  constructor() {
    this.runId = null;
    this.resetData_();
    activeInstance = this;
    wireDownloadOnce();
  }

  resetData_() {
    this.history = [];
    this.latencyMap = { NDN: [], BRIDGE: [], AI: [] };
  }

  setRunId(runId) {
    this.runId = runId;
  }

  record(type, duration) {
    if (!Number.isFinite(duration)) return;
    (this.latencyMap[type] ??= []).push(duration);

    const entry = {
      run_id: this.runId ?? "",
      ts_iso: new Date().toISOString(),
      time: new Date().toLocaleTimeString(),
      type,
      duration_ms: Number(duration.toFixed(3)),
    };
    this.history.push(entry);
    if (activeInstance === this) this.render_(entry);
  }

  getStats() {
    const out = {};
    for (const [type, arr] of Object.entries(this.latencyMap))
      out[type] = summarize(arr);
    const ndn = out.NDN ?? summarize([]);
    const ai = out.AI ?? summarize([]);
    out.savingMean =
      ndn.n && ai.n && ai.mean > 0 ? (ai.mean - ndn.mean) / ai.mean : null;
    out.savingMedian =
      ndn.n && ai.n && ai.p50 > 0 ? (ai.p50 - ndn.p50) / ai.p50 : null;
    return out;
  }

  render_(entry) {
    const s = this.getStats();
    const ms = (x) => (x == null ? "—" : `${x.toFixed(1)} ms`);
    const sub = (x) =>
      x.n ? `${x.n} samples · p95 ${x.p95.toFixed(0)} ms` : "0 samples";

    this.setElementText(DOM_IDS.avgNdnVal, ms(s.NDN.mean));
    this.setElementText(DOM_IDS.avgAiVal, ms(s.AI.mean));
    this.setElementText(DOM_IDS.countNdn, sub(s.NDN));
    this.setElementText(
      DOM_IDS.countAi,
      s.BRIDGE.n ? `${sub(s.AI)} · bridge ${s.BRIDGE.n}` : sub(s.AI),
    );
    this.setElementText(
      DOM_IDS.savingVal,
      s.savingMean == null ? "—" : `${(s.savingMean * 100).toFixed(1)}%`,
    );

    this.setBarWidth(DOM_IDS.barNdn, ((s.NDN.mean ?? 0) / GAUGE_MAX_MS) * 100);
    this.setBarWidth(DOM_IDS.barAi, ((s.AI.mean ?? 0) / GAUGE_MAX_MS) * 100);
    this.setBarWidth(DOM_IDS.barSave, (s.savingMean ?? 0) * 100);

    const logBox =
      typeof document !== "undefined"
        ? document.getElementById(DOM_IDS.logBox)
        : null;
    if (!logBox) return;
    if (this.history.length === 1) logBox.innerHTML = "";
    const el = document.createElement("div");
    el.className = "flex gap-2 items-baseline text-[11px] font-mono mb-1";
    el.innerHTML = `
      <span class="text-gray-400 min-w-15">${entry.time}</span>
      <span class="${TYPE_COLOR[entry.type] ?? "text-gray-300"} font-semibold">[${entry.type}]</span>
      <span class="text-gray-300 font-bold">${entry.duration_ms.toFixed(2)}ms</span>`;
    logBox.appendChild(el);
    while (logBox.childElementCount > LOG_BOX_MAX_LINES)
      logBox.firstElementChild.remove();
    logBox.scrollTop = logBox.scrollHeight;
  }

  downloadHistoryAsCSV(
    filename = `Latency_Report_${this.runId ?? Date.now()}.csv`,
  ) {
    if (this.history.length === 0) {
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

  reset(placeholder = "— waiting for latency events —") {
    this.resetData_();
    activeInstance = this;
    this.setElementText(DOM_IDS.avgNdnVal, "—");
    this.setElementText(DOM_IDS.avgAiVal, "—");
    this.setElementText(DOM_IDS.savingVal, "—");
    this.setElementText(DOM_IDS.countNdn, "0 samples");
    this.setElementText(DOM_IDS.countAi, "0 samples");
    this.setBarWidth(DOM_IDS.barNdn, 0);
    this.setBarWidth(DOM_IDS.barAi, 0);
    this.setBarWidth(DOM_IDS.barSave, 0);
    const logBox =
      typeof document !== "undefined"
        ? document.getElementById(DOM_IDS.logBox)
        : null;
    if (logBox)
      logBox.innerHTML = `<span class="text-gray-500 text-[11px] italic">${placeholder}</span>`;
  }
}
