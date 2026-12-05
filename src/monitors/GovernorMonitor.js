/**
 * GovernorMonitor.js — intervensi governor V41c per keputusan (mode B & D)
 * =============================================================================
 * Satu record = satu keputusan yang dieksekusi abr-ndnv6 (_execute).
 * Nama metrik sama dengan kolom eval ModelV42 (eval_summary.csv) supaya bisa disandingkan:
 *   veto_rate          veto / keputusan
 *   upgrade_req_rate   usulan naik / keputusan
 *   veto_of_upgrades   veto / usulan naik
 *   clamp_rate         usulan naik >1 tingkat dipotong jadi +1 / keputusan
 *   down_clamp_rate    usulan turun >1 tingkat dipotong jadi -1 / keputusan
 *   veto_<gate>_rate   veto karena gate itu gagal / keputusan (satu veto bisa >1 gate)
 *   panic_steps        keputusan yang dipaksa ke index 0 (buffer <= 5.1 s)
 *
 * Beda dengan sim: di sim tiap segmen = 1 keputusan. Di browser, keputusan hanya dihitung
 * saat ABR benar-benar memutuskan (segmen yang kena throttle / menunggu AI tidak masuk).
 *
 * Mode A & C (governor "none"): panel menampilkan status off, semua metrik 0.
 * =============================================================================
 */

const DOM_IDS = {
  status: "gov-val-status",
  vetoRate: "gov-val-veto",
  vetoBar: "gov-veto-bar",
  vetoOfUp: "gov-val-veto-up",
  clamp: "gov-val-clamp",
  downClamp: "gov-val-downclamp",
  panic: "gov-val-panic",
  gateMargin: "gov-gate-margin",
  gateBuffer: "gov-gate-buffer",
  gateTrend: "gov-gate-trend",
  gateMarginBar: "gov-gate-margin-bar",
  gateBufferBar: "gov-gate-buffer-bar",
  gateTrendBar: "gov-gate-trend-bar",
  logBox: "log-box-gov",
  downloadBtn: "btn-download-gov",
};

const GATES = ["margin", "buffer", "trend"];
const RECORD_MAX = 5000;
const LOG_BOX_MAX_LINES = 200;

const hasDom = () => typeof document !== "undefined";
const $ = (id) => (hasDom() ? document.getElementById(id) : null);

let activeInstance = null;
let downloadWired = false;

function wireDownloadOnce() {
  if (downloadWired || !hasDom()) return;
  const btn = $(DOM_IDS.downloadBtn);
  if (!btn) return;
  btn.addEventListener("click", () => activeInstance?.downloadCSV());
  downloadWired = true;
}

function setText(id, text) {
  const el = $(id);
  if (el) el.textContent = text;
}

function setWidth(id, pct) {
  const el = $(id);
  if (el) el.style.width = `${Math.min(Math.max(Number(pct) || 0, 0), 100)}%`;
}

function setLogPlaceholder(text) {
  const box = $(DOM_IDS.logBox);
  if (box) box.innerHTML = `<span class="text-gray-500 text-[11px] italic">${text}</span>`;
}

const pct = (x) => (x == null ? "—" : `${(x * 100).toFixed(1)}%`);

export class GovernorMonitor {
  /** @param {"full"|"panic"|"none"} mode */
  constructor(mode = "full") {
    this.mode = mode;
    this.runId = null;
    this.records = [];
    activeInstance = this;
    wireDownloadOnce();
  }

  get enabled() {
    return this.mode !== "none";
  }

  setRunId(runId) {
    this.runId = runId;
  }

  /**
   * @param {object} d  entri decision log abr-ndnv6
   *   (source, prev_idx, proposed_idx, executed_idx, vetoed, clamped, down_clamped, panic,
   *    violated{margin,buffer,trend}, buffer_s, est_mbps, buffer_req)
   */
  record(d) {
    const rec = {
      run_id: this.runId ?? "",
      ts_iso: new Date(d.t_ms ?? Date.now()).toISOString(),
      time: new Date(d.t_ms ?? Date.now()).toLocaleTimeString(),
      source: d.source,
      prev_idx: d.prev_idx,
      proposed_idx: d.proposed_idx,
      executed_idx: d.executed_idx,
      upgrade_req: d.proposed_idx > d.prev_idx,
      vetoed: !!d.vetoed,
      clamped: !!d.clamped,
      down_clamped: !!d.down_clamped,
      panic: !!d.panic,
      veto_margin: !!(d.vetoed && d.violated?.margin),
      veto_buffer: !!(d.vetoed && d.violated?.buffer),
      veto_trend: !!(d.vetoed && d.violated?.trend),
      buffer_s: d.buffer_s,
      est_mbps: d.est_mbps,
      buffer_req_s: d.buffer_req,
    };
    this.records.push(rec);
    if (this.records.length > RECORD_MAX) this.records.shift();
    if (activeInstance === this) this.render_(rec);
    return rec;
  }

  getStats() {
    const R = this.records;
    const n = R.length;
    const count = (k) => R.reduce((a, r) => a + (r[k] ? 1 : 0), 0);
    const nVeto = count("vetoed");
    const nUp = count("upgrade_req");
    const out = {
      mode: this.mode,
      enabled: this.enabled,
      decisions: n,
      n_veto: nVeto,
      upgrade_req_rate: n ? nUp / n : null,
      veto_rate: n ? nVeto / n : null,
      veto_of_upgrades: nUp ? nVeto / nUp : null,
      clamp_rate: n ? count("clamped") / n : null,
      down_clamp_rate: n ? count("down_clamped") / n : null,
      panic_steps: count("panic"),
    };
    for (const g of GATES) {
      const k = count(`veto_${g}`);
      out[`veto_${g}_rate`] = n ? k / n : null;
      out[`veto_${g}_share`] = nVeto ? k / nVeto : null; // >1 total bisa, satu veto bisa >1 gate
      out[`veto_${g}_count`] = k;
    }
    return out;
  }

  getRecords() {
    return [...this.records];
  }

  // ---------------------------------------------------------------------------
  render_(rec) {
    if (!hasDom()) return;
    if (!this.enabled) return; // panel off tetap off; panic tetap dihitung di stats

    const s = this.getStats();
    setText(DOM_IDS.vetoRate, pct(s.veto_rate));
    setWidth(DOM_IDS.vetoBar, (s.veto_rate ?? 0) * 100);
    setText(
      DOM_IDS.vetoOfUp,
      s.veto_of_upgrades == null
        ? "No upgrade proposals yet"
        : `${pct(s.veto_of_upgrades)} of upgrade proposals blocked`,
    );
    setText(DOM_IDS.clamp, pct(s.clamp_rate));
    setText(DOM_IDS.downClamp, pct(s.down_clamp_rate));
    setText(DOM_IDS.panic, String(s.panic_steps));

    for (const g of GATES) {
      const k = s[`veto_${g}_count`];
      const id = DOM_IDS[`gate${g[0].toUpperCase()}${g.slice(1)}`];
      setText(id, s.n_veto ? `${k} · ${pct(s[`veto_${g}_share`])}` : "0");
      setWidth(`${id}-bar`, (s[`veto_${g}_share`] ?? 0) * 100);
    }

    // Log hanya event yang menarik: veto, clamp, panic
    if (!(rec.vetoed || rec.clamped || rec.down_clamped || rec.panic)) return;
    const box = $(DOM_IDS.logBox);
    if (!box) return;
    if (box.dataset.empty !== "0") {
      box.innerHTML = "";
      box.dataset.empty = "0";
    }
    let tag;
    let detail;
    if (rec.panic) {
      tag = '<span class="text-[#D85A30] font-bold">PANIC</span>';
      detail = `buffer ${rec.buffer_s?.toFixed?.(1) ?? "?"}s → 0`;
    } else if (rec.vetoed) {
      const gates = GATES.filter((g) => rec[`veto_${g}`]).join("+");
      tag = '<span class="text-[#D85A30] font-bold">VETO</span>';
      detail = `${rec.prev_idx}→${rec.proposed_idx} held at ${rec.executed_idx} · ${gates}`;
    } else if (rec.clamped) {
      tag = '<span class="text-[#B7791F] font-bold">CLAMP</span>';
      detail = `${rec.prev_idx}→${rec.proposed_idx} limited to ${rec.executed_idx}`;
    } else {
      tag = '<span class="text-[#B7791F] font-bold">CLAMP ▼</span>';
      detail = `${rec.prev_idx}→${rec.proposed_idx} limited to ${rec.executed_idx}`;
    }
    const el = document.createElement("div");
    el.className = "flex gap-2 items-baseline text-[11px] font-mono mb-1";
    el.innerHTML = `
      <span class="text-gray-400 min-w-15">${rec.time}</span>
      ${tag}
      <span class="text-gray-300">${detail}</span>
      <span class="text-gray-500">${rec.source}</span>`;
    box.appendChild(el);
    while (box.childElementCount > LOG_BOX_MAX_LINES) box.firstElementChild.remove();
    box.scrollTop = box.scrollHeight;
  }

  /** Dipanggil saat run baru dimulai. */
  reset() {
    this.records = [];
    activeInstance = this;
    if (!hasDom()) return;

    if (this.enabled) {
      setText(DOM_IDS.status, "On: V41c rules check every proposal");
      setText(DOM_IDS.vetoRate, "0%");
      setText(DOM_IDS.vetoOfUp, "No upgrade proposals yet");
      setText(DOM_IDS.clamp, "0%");
      setText(DOM_IDS.downClamp, "0%");
      setText(DOM_IDS.panic, "0");
      for (const g of GATES) {
        const id = DOM_IDS[`gate${g[0].toUpperCase()}${g.slice(1)}`];
        setText(id, "0");
        setWidth(`${id}-bar`, 0);
      }
      setLogPlaceholder("Vetoes, clamps and panic switches appear here.");
    } else {
      GovernorMonitor.showUnavailable(
        "Off in this mode",
        "The model's proposal is played as-is, with no veto, clamp or panic switch.",
      );
    }
    setWidth(DOM_IDS.vetoBar, 0);
    const box = $(DOM_IDS.logBox);
    if (box) box.dataset.empty = "1";
  }

  /** Untuk mode tanpa abr-ndnv6 (baseline, legacy v4) atau governor off. */
  static showUnavailable(status, note) {
    activeInstance = null;
    if (!hasDom()) return;
    setText(DOM_IDS.status, status);
    for (const id of [DOM_IDS.vetoRate, DOM_IDS.clamp, DOM_IDS.downClamp, DOM_IDS.panic]) setText(id, "—");
    setText(DOM_IDS.vetoOfUp, note);
    for (const g of GATES) {
      const id = DOM_IDS[`gate${g[0].toUpperCase()}${g.slice(1)}`];
      setText(id, "—");
      setWidth(`${id}-bar`, 0);
    }
    setWidth(DOM_IDS.vetoBar, 0);
    setLogPlaceholder(note);
    const box = $(DOM_IDS.logBox);
    if (box) box.dataset.empty = "1";
  }

  toCSV() {
    if (this.records.length === 0) return "";
    const cols = Object.keys(this.records[0]);
    const cell = (v) => {
      if (v === null || v === undefined) return "";
      const s = String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return [cols.join(","), ...this.records.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\r\n");
  }

  downloadCSV(filename = `Governor_Report_${this.runId ?? Date.now()}.csv`) {
    if (!hasDom()) return;
    if (this.records.length === 0) {
      alert("Belum ada keputusan governor untuk diekspor!");
      return;
    }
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
}
