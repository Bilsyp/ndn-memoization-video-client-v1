/**
 * Setelan eksperimen yang bisa diubah dari panel Configuration dan disimpan di localStorage
 * (satu key JSON: ndn.settings). Default = perilaku kode sebelum panel ini ada, jadi
 * localStorage kosong tidak mengubah apa pun.
 *
 * Prioritas nilai (tinggi -> rendah):
 *   options.config di kode  >  parameter URL (?shadow=, ?lifetime=)  >  setelan ini  >  default
 * Parameter URL sengaja menang supaya run otomatis (mm-run-one.sh) tetap reproducible.
 *
 * Alamat router / bridge / opsi testbed TIDAK di sini: tetap di endpoints.js (key lama).
 */

const STORAGE_KEY = "ndn.settings";

/**
 * @typedef {{
 *   type: "bool" | "int" | "number",
 *   group: string,
 *   label: string,
 *   help: string,
 *   default: boolean | number | null,
 *   min?: number, max?: number, step?: number, unit?: string,
 *   nullable?: boolean,
 * }} SettingSpec
 */

/** Urutan grup di panel. */
export const SETTING_GROUPS = Object.freeze([
  { id: "memo", title: "Decision memo (· NDN modes)" },
  { id: "video", title: "Video segments" },
  { id: "ai", title: "AI bridge timing (· Server and · NDN modes)" },
]);

/** @type {Readonly<Record<string, SettingSpec>>} */
export const SETTINGS = Object.freeze({
  // --- Lookup memo keputusan lewat NDN (abr-ndnv6, consume /ndn/memo/...) ---
  memoMustBeFresh: {
    type: "bool",
    group: "memo",
    label: "MustBeFresh",
    help: "Only accept memo Data that is still fresh in the router cache.",
    default: true,
  },
  memoInterestLifetimeMs: {
    type: "int",
    group: "memo",
    label: "Interest lifetime",
    help: "How long a memo lookup waits before asking the AI instead.",
    default: 100,
    min: 10,
    max: 10000,
    unit: "ms",
  },
  memoLifetimeS: {
    type: "number",
    group: "memo",
    label: "Memo lifetime",
    help: "Freshness the bridge gives each published decision. Empty = bridge default (5 s).",
    default: null,
    nullable: true,
    min: 0.5,
    max: 600,
    step: 0.5,
    unit: "s",
  },
  shadowRate: {
    type: "number",
    group: "memo",
    label: "Shadow rate",
    help: "Share of reused decisions re-checked against the AI (0–1).",
    default: 1,
    min: 0,
    max: 1,
    step: 0.05,
  },

  // --- Ambil segmen video lewat NDN (shaka-ndn-plugin) ---
  videoMustBeFresh: {
    type: "bool",
    group: "video",
    label: "MustBeFresh",
    help: "Set MustBeFresh on segment Interests (skips stale cached segments).",
    default: false,
  },
  videoLifetimeAfterRtoMs: {
    type: "int",
    group: "video",
    label: "Interest lifetime after RTO",
    help: "Segment Interest lifetime = current RTO + this value.",
    default: 1000,
    min: 50,
    max: 30000,
    unit: "ms",
  },
  videoRetxLimit: {
    type: "int",
    group: "video",
    label: "Retransmissions",
    help: "Max retransmissions per segment Interest.",
    default: 4,
    min: 0,
    max: 30,
  },
  videoConcurrency: {
    type: "int",
    group: "video",
    label: "Parallel requests",
    help: "Files (manifest/segments) fetched at the same time.",
    default: 4,
    min: 1,
    max: 16,
  },

  // --- Request ke AI bridge (abr-ndnv6) ---
  aiTimeoutMs: {
    type: "int",
    group: "ai",
    label: "AI timeout",
    help: "Give up on a bridge answer after this long (bridge budget is 2000 ms).",
    default: 2500,
    min: 100,
    max: 10000,
    unit: "ms",
  },
  aiMinIntervalMs: {
    type: "int",
    group: "ai",
    label: "Min interval between AI requests",
    help: "Main AI requests are not sent more often than this.",
    default: 1000,
    min: 0,
    max: 10000,
    unit: "ms",
  },
});

function storage() {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * Validasi satu nilai mentah (dari input form atau JSON tersimpan).
 * @param {string} key
 * @param {unknown} raw  string dari input, boolean dari checkbox, atau nilai JSON
 * @returns {{ ok: true, value: boolean|number|null } | { ok: false, error: string }}
 */
export function validateSetting(key, raw) {
  const s = SETTINGS[key];
  if (!s) return { ok: false, error: `Unknown setting ${key}` };

  if (s.type === "bool") {
    if (typeof raw === "boolean") return { ok: true, value: raw };
    if (raw === "true" || raw === "false") return { ok: true, value: raw === "true" };
    return { ok: false, error: "Must be on or off." };
  }

  const text = typeof raw === "number" ? String(raw) : String(raw ?? "").trim();
  if (text === "" || raw === null) {
    return s.nullable
      ? { ok: true, value: null }
      : { ok: false, error: "A value is required." };
  }
  const n = Number(text.replace(",", "."));
  if (!Number.isFinite(n)) return { ok: false, error: "Must be a number." };
  if (s.type === "int" && !Number.isInteger(n))
    return { ok: false, error: "Must be a whole number." };
  if (s.min != null && n < s.min) return { ok: false, error: `Minimum is ${s.min}.` };
  if (s.max != null && n > s.max) return { ok: false, error: `Maximum is ${s.max}.` };
  return { ok: true, value: n };
}

/** Nilai yang tersimpan (hanya yang valid; yang rusak diabaikan). */
function readStored() {
  let obj = {};
  try {
    obj = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? "{}") ?? {};
  } catch {
    obj = {};
  }
  const out = {};
  for (const key of Object.keys(SETTINGS)) {
    if (!(key in obj)) continue;
    const res = validateSetting(key, obj[key]);
    if (res.ok) out[key] = res.value;
    else console.warn(`[Settings] ${key}=${JSON.stringify(obj[key])} diabaikan: ${res.error}`);
  }
  return out;
}

/** @returns {Record<string, boolean|number|null>} semua setelan (tersimpan, atau default). */
export function getSettings() {
  const stored = readStored();
  const out = {};
  for (const [key, s] of Object.entries(SETTINGS)) {
    out[key] = key in stored ? stored[key] : s.default;
  }
  return out;
}

/** @returns {string[]} key yang nilainya beda dari default. */
export function changedSettings(values = getSettings()) {
  return Object.keys(SETTINGS).filter((k) => values[k] !== SETTINGS[k].default);
}

/**
 * Simpan setelan. Hanya nilai yang beda dari default yang ditulis, supaya default di kode
 * tetap berlaku untuk sisanya.
 * @param {Record<string, boolean|number|null>} values sudah divalidasi
 */
export function saveSettings(values) {
  const out = {};
  for (const key of changedSettings(values)) out[key] = values[key];
  if (Object.keys(out).length) storage()?.setItem(STORAGE_KEY, JSON.stringify(out));
  else storage()?.removeItem(STORAGE_KEY);
}

export function resetSettings() {
  storage()?.removeItem(STORAGE_KEY);
}

// =============================================================================
// Pemetaan ke konfigurasi tiap modul
// =============================================================================

/** Override cfg abr-ndnv6 (nama field sama dengan DEFAULTS di abr-ndnv6.js). */
export function abrV6Config(values = getSettings()) {
  return {
    memoMustBeFresh: values.memoMustBeFresh,
    ndnMemoLifetimeMs: values.memoInterestLifetimeMs,
    memoLifetimeMs: values.memoLifetimeS == null ? null : Math.round(values.memoLifetimeS * 1000),
    shadowRate: values.shadowRate,
    aiTimeoutMs: values.aiTimeoutMs,
    aiMinIntervalMs: values.aiMinIntervalMs,
  };
}

/** Opsi transport video untuk shaka-ndn-plugin. */
export function videoFetchConfig(values = getSettings()) {
  return {
    mustBeFresh: values.videoMustBeFresh,
    lifetimeAfterRto: values.videoLifetimeAfterRtoMs,
    retxLimit: values.videoRetxLimit,
    concurrency: values.videoConcurrency,
  };
}
