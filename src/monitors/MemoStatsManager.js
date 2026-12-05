import Papa from "papaparse";

/**
 * MemoStatsManager — reuse hit / miss per KEPUTUSAN ABR
 *
 * Perbaikan:
 *  - W3: ID DOM disamakan dengan index.html (memo-val-hits, memo-val-misses, memo-val-chr, chr-bar)
 *  - Listener tombol download dipasang SEKALI per halaman dan selalu menunjuk instance aktif
 *    (dulu tiap instance ABR menambah listener -> CSV dobel dari run lama)
 *  - Listener select lama dihapus; reset dilakukan media-player saat ganti run
 *  - Hit dicatat bersama sumbernya: ndn_hit (cache NDN client) | bridge_hit | coalesced.
 *    CHR total + CHR client (NDN saja) dipisah, karena dua lapis cache itu klaim yang berbeda.
 *  - Log box dibatasi jumlah barisnya
 *
 * API lama tetap jalan: recordResult(true|false). abr-ndnv6 memanggil recordResult(isHit, source).
 */

const DOM_IDS = {
  downloadBtn: "btn-download-memo",
  logBox: "log-box-memo",
  hitCountVal: "memo-val-hits",
  missCountVal: "memo-val-misses",
  hitRatioVal: "memo-val-chr",
  hitRatioBar: "chr-bar",
  splitVal: "memo-val-split",
};

const LOG_BOX_MAX_LINES = 200;
const HIT_SOURCES = ["ndn_hit", "bridge_hit", "coalesced"];

let activeInstance = null;
let downloadWired = false;

function wireDownloadOnce() {
  if (downloadWired || typeof document === "undefined") return;
  const btn = document.getElementById(DOM_IDS.downloadBtn);
  if (!btn) return;
  btn.addEventListener("click", () => activeInstance?.downloadHistoryAsCSV());
  downloadWired = true;
}

export class MemoStatsManager {
  constructor() {
    this.runId = null;
    this.resetCounters_();
    activeInstance = this;
    wireDownloadOnce();
  }

  resetCounters_() {
    this.hits = 0;
    this.misses = 0;
    this.bySource = {
      ndn_hit: 0,
      bridge_hit: 0,
      coalesced: 0,
      ai: 0,
      unknown_hit: 0,
    };
    this.history = [];
  }

  setRunId(runId) {
    this.runId = runId;
  }

  /** @returns {number} CHR 0..100 */
  getHitRatio() {
    const total = this.hits + this.misses;
    return total === 0 ? 0 : (this.hits / total) * 100;
  }

  getStats() {
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      total,
      chr: total ? this.hits / total : null,
      // hanya cache NDN di client (tanpa bantuan bridge)
      chrClient: total ? this.bySource.ndn_hit / total : null,
      // hit dari bridge (repo bridge + coalescing)
      chrBridge: total
        ? (this.bySource.bridge_hit + this.bySource.coalesced) / total
        : null,
      bySource: { ...this.bySource },
    };
  }

  /**
   * @param {boolean} isHit
   * @param {string} [source] ndn_hit | bridge_hit | coalesced | ai
   */
  recordResult(isHit, source) {
    let src = source;
    if (isHit) {
      this.hits++;
      if (!HIT_SOURCES.includes(src)) src = "unknown_hit";
    } else {
      this.misses++;
      src = "ai";
    }
    this.bySource[src] = (this.bySource[src] ?? 0) + 1;

    const chr = this.getHitRatio();
    const entry = {
      run_id: this.runId ?? "",
      ts_iso: new Date().toISOString(),
      time: new Date().toLocaleTimeString(),
      result: isHit ? "HIT" : "MISS",
      source: src,
      hits: this.hits,
      misses: this.misses,
      chr_percent: chr.toFixed(2),
    };
    this.history.push(entry);

    if (activeInstance === this) this.render_(entry);
  }

  render_(entry) {
    const chr = this.getHitRatio();
    this.setElementText(DOM_IDS.hitRatioVal, `${chr.toFixed(1)}%`);
    this.setElementText(DOM_IDS.hitCountVal, String(this.hits));
    this.setElementText(DOM_IDS.missCountVal, String(this.misses));
    this.setBarWidth(DOM_IDS.hitRatioBar, chr);
    const s = this.getStats();
    this.setElementText(
      DOM_IDS.splitVal,
      `NDN ${(s.chrClient * 100).toFixed(1)}% / bridge ${(s.chrBridge * 100).toFixed(1)}%`,
    );

    const logBox =
      typeof document !== "undefined"
        ? document.getElementById(DOM_IDS.logBox)
        : null;
    if (!logBox) return;
    if (this.history.length === 1) logBox.innerHTML = "";

    const el = document.createElement("div");
    el.className = "flex gap-2 items-baseline text-[11px] font-mono mb-1";
    const statusClass =
      entry.result === "HIT"
        ? "text-[#1D9E75] font-bold"
        : "text-[#D85A30] font-bold";
    const srcLabel =
      { ndn_hit: "NDN", bridge_hit: "BRIDGE", coalesced: "COALESCE", ai: "AI" }[
        entry.source
      ] ?? entry.source;
    el.innerHTML = `
      <span class="text-gray-400 min-w-15">${entry.time}</span>
      <span class="${statusClass}">${entry.result}</span>
      <span class="text-gray-400">${srcLabel}</span>
      <span class="text-gray-500">CHR ${Number(entry.chr_percent).toFixed(1)}%</span>`;
    logBox.appendChild(el);
    while (logBox.childElementCount > LOG_BOX_MAX_LINES)
      logBox.firstElementChild.remove();
    logBox.scrollTop = logBox.scrollHeight;
  }

  downloadHistoryAsCSV(
    filename = `Memo_Report_${this.runId ?? Date.now()}.csv`,
  ) {
    if (this.history.length === 0) {
      alert("Tidak ada data memo untuk didownload!");
      return;
    }
    downloadCSV(
      Papa.unparse(this.history, {
        header: true,
        quotes: true,
        newline: "\r\n",
      }),
      filename,
    );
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

  /** Dipanggil saat run baru dimulai. Instance ini jadi pemilik panel. */
  reset(placeholder = "— waiting for memo events —") {
    this.resetCounters_();
    activeInstance = this;
    this.setElementText(DOM_IDS.hitRatioVal, "0%");
    this.setElementText(DOM_IDS.hitCountVal, "0");
    this.setElementText(DOM_IDS.missCountVal, "0");
    this.setBarWidth(DOM_IDS.hitRatioBar, 0);
    this.setElementText(DOM_IDS.splitVal, "NDN 0% / bridge 0%");
    const logBox =
      typeof document !== "undefined"
        ? document.getElementById(DOM_IDS.logBox)
        : null;
    if (logBox)
      logBox.innerHTML = `<span class="text-gray-500 text-[11px] italic">${placeholder}</span>`;
  }
}

function downloadCSV(csv, filename) {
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
