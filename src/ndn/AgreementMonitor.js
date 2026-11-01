/**
 * AgreementMonitor.js — match / mismatch rate keputusan reuse vs AI (shadow inference)
 * =============================================================================
 * Setiap kali client MEMAKAI keputusan reuse (NDN hit di client, bridge_hit, coalesced),
 * obs client yang persis saat itu juga dikirim ke AI sebagai shadow (tanpa cache, tanpa publish).
 * Satu record = satu pasangan (aksi reuse, aksi AI untuk state yang sama).
 *
 * Dua level kecocokan:
 *   proposal  : aksi reuse == aksi AI (sebelum governor)
 *   executed  : hasil governor dari aksi reuse == hasil governor dari aksi AI,
 *               dihitung dengan state yang SAMA (snapshot saat keputusan reuse dipakai).
 *               Ini yang memengaruhi bitrate yang benar-benar diputar.
 *
 * Keputusan AI langsung (cache miss) tidak dihitung: pasti cocok dengan dirinya sendiri.
 *
 * UI opsional (diisi kalau elemen dengan id ini ada di halaman):
 *   agree-val-rate, agree-val-exec, agree-val-n, agree-val-ci, agree-bar, log-box-agree,
 *   btn-download-agree
 * =============================================================================
 */

const DOM_IDS = {
  rate: "agree-val-rate",
  exec: "agree-val-exec",
  n: "agree-val-n",
  ci: "agree-val-ci",
  bar: "agree-bar",
  logBox: "log-box-agree",
  downloadBtn: "btn-download-agree",
};

const LOG_MAX = 5000;
const HIGH_CONFIDENCE_MARGIN = 0.3; // mismatch dengan margin AI >= ini = AI cukup yakin cache salah

const hasDom = () => typeof document !== "undefined";

/** Wilson score interval 95% untuk proporsi. */
export function wilson(k, n, z = 1.96) {
  if (n === 0) return [0, 0];
  const p = k / n;
  const den = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / den;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / den;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

export class AgreementMonitor {
  constructor() {
    this.records = [];
    this._onDownload = () => this.downloadCSV(`Agreement_Report_${Date.now()}.csv`);
    if (hasDom()) {
      document.getElementById(DOM_IDS.downloadBtn)?.addEventListener("click", this._onDownload);
    }
  }

  /**
   * @param {object} r
   * @param {string} r.reuseSource      "ndn_hit" | "bridge_hit" | "coalesced"
   * @param {string} r.memoName
   * @param {number} r.cachedIdx        aksi dari reuse
   * @param {number} r.aiIdx            aksi shadow AI
   * @param {number} r.execCachedIdx    governor(cachedIdx) pada snapshot
   * @param {number} r.execAiIdx        governor(aiIdx) pada snapshot
   * @param {number[]} [r.aiProbs]
   * @param {number} [r.aiConfidence]
   * @param {number} [r.aiMargin]
   * @param {number} [r.shadowLatencyMs]
   * @param {object} [r.extra]          field tambahan untuk CSV (obs, buffer, dll)
   */
  record(r) {
    const rec = {
      t: Date.now(),
      time: new Date().toLocaleTimeString(),
      reuseSource: r.reuseSource,
      memoName: r.memoName,
      cachedIdx: r.cachedIdx,
      aiIdx: r.aiIdx,
      match: r.cachedIdx === r.aiIdx,
      diff: r.cachedIdx - r.aiIdx, // > 0: cache lebih agresif dari AI
      execCachedIdx: r.execCachedIdx,
      execAiIdx: r.execAiIdx,
      execMatch: r.execCachedIdx === r.execAiIdx,
      aiConfidence: r.aiConfidence ?? null,
      aiMargin: r.aiMargin ?? null,
      aiProbCached: Array.isArray(r.aiProbs) ? r.aiProbs[r.cachedIdx] ?? null : null,
      shadowLatencyMs: r.shadowLatencyMs ?? null,
      ...(r.extra ?? {}),
    };
    this.records.push(rec);
    if (this.records.length > LOG_MAX) this.records.shift();
    this._render(rec);
    return rec;
  }

  getStats() {
    const R = this.records;
    const n = R.length;
    const count = (f) => R.reduce((a, r) => a + (f(r) ? 1 : 0), 0);
    const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);

    const k = count((r) => r.match);
    const kExec = count((r) => r.execMatch);
    const mismatches = R.filter((r) => !r.match);

    const group = (keyFn) => {
      const out = {};
      for (const r of R) {
        const key = keyFn(r);
        out[key] ??= { n: 0, match: 0, execMatch: 0 };
        out[key].n++;
        out[key].match += r.match ? 1 : 0;
        out[key].execMatch += r.execMatch ? 1 : 0;
      }
      for (const v of Object.values(out)) {
        v.matchRate = v.match / v.n;
        v.execMatchRate = v.execMatch / v.n;
      }
      return out;
    };

    // Matriks kebingungan cache (baris) x AI (kolom)
    const confusion = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
    for (const r of R) {
      if (confusion[r.cachedIdx] && r.aiIdx >= 0 && r.aiIdx < 4) confusion[r.cachedIdx][r.aiIdx]++;
    }

    return {
      n,
      matchRate: n ? k / n : null,
      matchCI95: wilson(k, n),
      execMatchRate: n ? kExec / n : null,
      execMatchCI95: wilson(kExec, n),
      withinOneRate: n ? count((r) => Math.abs(r.diff) <= 1) / n : null,
      cacheHigherRate: n ? count((r) => r.diff > 0) / n : null, // reuse lebih berisiko dari AI
      cacheLowerRate: n ? count((r) => r.diff < 0) / n : null, // reuse lebih konservatif dari AI
      meanSignedDiff: mean(R.map((r) => r.diff)),
      // mismatch yang "murah": AI sendiri ragu (margin kecil) -> wajar beda
      meanAiMarginOnMatch: mean(R.filter((r) => r.match && r.aiMargin != null).map((r) => r.aiMargin)),
      meanAiMarginOnMismatch: mean(mismatches.filter((r) => r.aiMargin != null).map((r) => r.aiMargin)),
      highConfidenceMismatchRate: n
        ? count((r) => !r.match && (r.aiMargin ?? 0) >= HIGH_CONFIDENCE_MARGIN) / n
        : null,
      meanAiProbOfCachedAction: mean(R.filter((r) => r.aiProbCached != null).map((r) => r.aiProbCached)),
      bySource: group((r) => r.reuseSource),
      byBucket: group((r) => r.memoName),
      confusion,
    };
  }

  getRecords() {
    return [...this.records];
  }

  reset() {
    this.records = [];
    if (!hasDom()) return;
    this._setText(DOM_IDS.rate, "—");
    this._setText(DOM_IDS.exec, "—");
    this._setText(DOM_IDS.n, "0");
    this._setText(DOM_IDS.ci, "");
    this._setWidth(DOM_IDS.bar, 0);
    const box = document.getElementById(DOM_IDS.logBox);
    if (box) box.innerHTML = '<span class="text-gray-500 text-[11px] italic">— waiting for shadow results —</span>';
  }

  dispose() {
    if (hasDom()) document.getElementById(DOM_IDS.downloadBtn)?.removeEventListener("click", this._onDownload);
  }

  toCSV() {
    if (this.records.length === 0) return "";
    const cols = [...new Set(this.records.flatMap((r) => Object.keys(r)))];
    const cell = (v) => {
      if (v === null || v === undefined) return "";
      const s = typeof v === "object" ? JSON.stringify(v) : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return [cols.join(","), ...this.records.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\r\n");
  }

  downloadCSV(filename = "agreement.csv") {
    if (!hasDom() || this.records.length === 0) return;
    const blob = new Blob([this.toCSV()], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  // ---------------------------------------------------------------------------
  _render(rec) {
    if (!hasDom()) return;
    const s = this.getStats();
    const pct = (x) => (x == null ? "—" : `${(x * 100).toFixed(1)}%`);
    this._setText(DOM_IDS.rate, pct(s.matchRate));
    this._setText(DOM_IDS.exec, pct(s.execMatchRate));
    this._setText(DOM_IDS.n, String(s.n));
    this._setText(DOM_IDS.ci, `CI95 ${pct(s.matchCI95[0])}–${pct(s.matchCI95[1])}`);
    this._setWidth(DOM_IDS.bar, (s.matchRate ?? 0) * 100);

    const box = document.getElementById(DOM_IDS.logBox);
    if (!box) return;
    if (this.records.length === 1) box.innerHTML = "";
    const el = document.createElement("div");
    el.className = "flex gap-2 items-baseline text-[11px] font-mono mb-1";
    const tag = rec.match
      ? '<span class="text-[#1D9E75] font-bold">MATCH</span>'
      : `<span class="text-[#D85A30] font-bold">MISS ${rec.diff > 0 ? "▲" : "▼"}</span>`;
    el.innerHTML = `
      <span class="text-gray-400 min-w-15">${rec.time}</span>
      ${tag}
      <span class="text-gray-300">${rec.reuseSource} ${rec.cachedIdx}→AI ${rec.aiIdx}</span>
      <span class="text-gray-500">exec ${rec.execMatch ? "=" : "≠"} · m ${rec.aiMargin?.toFixed?.(2) ?? "—"}</span>`;
    box.appendChild(el);
    box.scrollTop = box.scrollHeight;
  }

  _setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  _setWidth(id, pct) {
    const el = document.getElementById(id);
    if (el) el.style.width = `${Math.min(Math.max(pct, 0), 100)}%`;
  }
}
