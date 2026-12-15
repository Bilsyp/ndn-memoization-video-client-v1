/**
 * abr-ndnv6.js — Shaka ABR manager untuk ModelV42 (port V41c) + bridge multi-model
 * =============================================================================
 *
 *   segmen VIDEO selesai
 *        │
 *        ├─ update estimator EWMA + riwayat throughput (trend)       (identik ModelV42)
 *        ├─ snapshot state -> 6 obs                                 (identik AbrEnvV42._obs)
 *        │
 *        ├─ PANIC (buffer <= 5.1s, kalau governor bukan "none") ──► index 0
 *        │
 *        ├─ policy "rate"  : usulan = rate-based (est × 0.9)          (identik ModelV42.rate_based_policy)
 *        ├─ policy "buffer": usulan = buffer-based (reservoir 5 s,     (identik ModelV42.buffer_based_policy)
 *        │                   cushion 15 s)
 *        │                   heuristik: tanpa bridge, tanpa memo ─► GOVERNOR (mode) ─► switch
 *        │
 *        ├─ reuse ON : NDN memo /ndn/memo/<model>/<buf>/<tp>/br<idx>   (Interest MustBeFresh)
 *        │                hit ─► eksekusi ─► [shadow ke AI untuk agreement]
 *        ├─ bridge   : INFERENCE_REQUEST (modelVersion, lastExecIdx, runId, memoLifetimeMs)
 *        │                source = ai | bridge_hit | coalesced | fallback
 *        │                bridge_hit / coalesced ─► [shadow ke AI untuk agreement]
 *        │
 *        └─ usulan ─► GOVERNOR V41c (mode full | panic | none) ─► switch
 *
 * Mode eksperimen (PROJECT_CONTEXT §6), pilih lewat options.mode atau URL ?abr=A|B|C|D|R|RG|BB:
 *   A   PPO murni         v42_pure_s42  governor none  reuse off
 *   B   PPO + Gov         v42_gov_s42   governor full  reuse off
 *   C   PPO + Reuse       v42_pure_s42  governor none  reuse on   shadow on
 *   D   Full (default)    v42_gov_s42   governor full  reuse on   shadow on
 *   AL  PPO murni · client  v42_pure_s42  governor none  ONNX di browser (tanpa bridge)
 *   BL  PPO + Gov · client  v42_gov_s42   governor full  ONNX di browser (tanpa bridge)
 *   R   Rate-based        (tanpa RL)    governor none  reuse off   = ModelV42 spec rate@nogov
 *   RG  Rate-based + Gov  (tanpa RL)    governor full  reuse off   = ModelV42 spec rate@gov
 *   BB  Buffer-based      (tanpa RL)    governor none  reuse off   = ModelV42 spec buffer@nogov
 *
 * Mode heuristik (R / RG / BB) — satu sumber video NDN yang sama dengan A–D, pengolahan keputusan
 * mengikuti algoritmanya masing-masing:
 *   R/RG : bitrate tertinggi yang <= RATE_BASED_FACTOR × estimasi EWMA (estimator yang sama
 *          dengan PPO & governor).
 *   BB   : bitrate dari isi buffer saja: <= 5 s -> 0, >= 20 s -> tertinggi, linear di antaranya.
 *          Sengaja TIDAK dipasangkan dengan governor (aturan governor juga berbasis buffer).
 * Tidak membuka WebSocket ke bridge dan tidak memakai memo, jadi bridge / inference server tidak
 * dibutuhkan. Satu keputusan per segmen video, memakai tangga bitrate kontrak (sama dengan sim).
 *
 * Inferensi lokal (ONNX di browser) — mode AL / BL, atau ?infer=local pada mode A–D
 *   Mode PPO memanggil model V42 .onnx lewat onnxruntime-web di client sendiri, TANPA
 *   bridge / WebSocket / inference server / memo. Governor, estimator & obs tetap kode yang sama.
 *   Karena tidak ada bridge, reuse & shadow dimatikan (C/D berperilaku seperti A/B). Default
 *   (?infer=bridge atau tanpa parameter) = jalur lama, tidak berubah. File model: public/models/v42.
 *
 * Override eksperimen lewat URL (hanya berpengaruh kalau reuse on):
 *   ?shadow=0 | 1 | 0.2   fraksi keputusan reuse yang di-shadow ke AI (0 = shadow mati)
 *   ?lifetime=10          lifetime memo dalam DETIK (0.5..600), dikirim ke bridge
 *   Varian tercatat di export: meta.mode.variant, mis. "L10s,S0".
 *
 * Perbaikan dari v4: W2 (CHR hanya video & per keputusan), W5 (socket ditutup di release),
 * W6 (obs tidak pernah NaN), W7 (estimator dari segmen video), W8 (lastBr dari 4 variant),
 * W9 (enable, guard buffer, race audio/video). Field `source` dari bridge dipakai (B1).
 * F1: memo diambil dengan Interest MustBeFresh + lifetime eksplisit (memo basi tidak dipakai).
 * =============================================================================
 */

import { consume } from "@ndn/endpoint";
import { Interest } from "@ndn/packet";
import { fromUtf8 } from "@ndn/util";
import { MemoStatsManager } from "../monitors/MemoStatsManager";
import { LatencyMonitor } from "../monitors/LatencyMonitor";
import { AgreementMonitor } from "../monitors/AgreementMonitor";
import { GovernorMonitor } from "../monitors/GovernorMonitor";
import { getEndpoint, wssWarning } from "../config/endpoints";
import { abrV6Config } from "../config/settings";
import { OnnxPolicy } from "./onnx-policy";
import {
  bridgeClosed,
  bridgeConnecting,
  bridgeError,
  bridgeModels,
  bridgeOpened,
  setBridgeStatus,
} from "../bridge/status";

// =============================================================================
// KONTRAK SIM <-> JS — WAJIB identik dengan ModelV42.py / <model>_contract.json
// =============================================================================
export const CONTRACT = Object.freeze({
  FAMILY: "v42",
  BITRATES_MBPS: [0.55, 0.95, 1.67, 3.4],
  NUM_ACTIONS: 4,
  SEGMENT_DURATION_S: 5.0,
  BUFFER_CAP_S: 30.0,
  SCALE_TARGET_MBPS: 5.1,
  SAFETY_LIMIT_S: 15.0,
  SAFETY_RANGE_S: 15.0,

  EWMA_FAST_HALFLIFE_S: 2.0,
  EWMA_SLOW_HALFLIFE_S: 5.0,
  EWMA_DEFAULT_BPS: 500_000,
  EWMA_MIN_TOTAL_BYTES: 128_000,
  EWMA_MIN_BYTES: 16_000,
  EWMA_MIN_DELAY_MS: 50,

  TREND_WINDOW: 10,
  TREND_RANGE: 0.5,

  // Governor V41c (= V42 mode "full")
  PANIC_THRESHOLD_S: 5.1,
  GOV_MAX_UP_STEP: 1,
  GOV_SAFETY_FACTOR: 2.0,
  GOV_VOL_CAP: 0.8,
  GOV_MARGIN_RATIO_MIN: 1.0,
  GOV_MARGIN_RATIO_MAX: 1.3,
  GOV_MARGIN_BUF_LO: 15.0,
  GOV_MARGIN_BUF_HI: 30.0,
  GOV_MAX_DOWN_STEP: 1,
  GOV_DOWN_FREE_BUFFER: 10.0,
  GOV_TREND_REL_MIN: -0.05,
  GOV_EST_FLOOR: 0.1,

  // Pengusul heuristik — WAJIB sama dengan ModelV42 (contract.json -> "heuristics")
  RATE_BASED_FACTOR: 0.9, // R/RG: bitrate <= 0.9 × estimasi
  BBA_RESERVOIR_S: 5.0, // BB: buffer <= 5 s -> bitrate terendah
  BBA_CUSHION_S: 15.0, // BB: buffer >= 5 + 15 s -> bitrate tertinggi, linear di antaranya

  OBS_ORDER: [
    "bufferNorm",
    "tpNorm",
    "lastBrNorm",
    "safetyNorm",
    "volatility",
    "trendNorm",
  ],
});

/**
 * policy: "ppo" = usulan dari model via bridge | "rate" / "buffer" = usulan heuristik lokal (tanpa RL).
 * modelVersion null = tidak ada model yang dipanggil.
 */
export const MODES = Object.freeze({
  A: {
    label: "PPO · Server",
    route: "server", // jalur keputusan: server | ndn | browser | null (heuristik)
    policy: "ppo",
    modelVersion: "v42_pure_s42",
    governor: "none",
    reuse: false,
    shadow: false,
  },
  B: {
    label: "PPO+G · Server",
    route: "server",
    policy: "ppo",
    modelVersion: "v42_gov_s42",
    governor: "full",
    reuse: false,
    shadow: false,
  },
  C: {
    label: "PPO · NDN",
    route: "ndn",
    policy: "ppo",
    modelVersion: "v42_pure_s42",
    governor: "none",
    reuse: true,
    shadow: true,
  },
  D: {
    label: "PPO+G · NDN",
    route: "ndn",
    policy: "ppo",
    modelVersion: "v42_gov_s42",
    governor: "full",
    reuse: true,
    shadow: true,
  },
  // PPO V42 dijalankan di client (ONNX, onnxruntime-web): tanpa bridge / memo / reuse.
  AL: {
    label: "PPO · Browser",
    route: "browser",
    policy: "ppo",
    modelVersion: "v42_pure_s42",
    inference: "local",
    governor: "none",
    reuse: false,
    shadow: false,
  },
  BL: {
    label: "PPO+G · Browser",
    route: "browser",
    policy: "ppo",
    modelVersion: "v42_gov_s42",
    inference: "local",
    governor: "full",
    reuse: false,
    shadow: false,
  },
  R: {
    label: "Rate",
    route: null,
    policy: "rate",
    modelVersion: null,
    governor: "none",
    reuse: false,
    shadow: false,
  },
  RG: {
    label: "Rate+G",
    route: null,
    policy: "rate",
    modelVersion: null,
    governor: "full",
    reuse: false,
    shadow: false,
  },
  BB: {
    label: "Buffer",
    route: null,
    policy: "buffer",
    modelVersion: null,
    governor: "none",
    reuse: false,
    shadow: false,
  },
});
const DEFAULT_MODE = "D";

// Konfigurasi JS (tidak memengaruhi model)
const DEFAULTS = Object.freeze({
  wsUrl: null, // null = ambil dari form/localStorage (src/config/endpoints.js); "" = belum diisi
  memoPrefix: "/ndn/memo",
  memoMustBeFresh: true, // MustBeFresh di Interest lookup memo (F1)
  ndnMemoLifetimeMs: 100, // InterestLifetime lookup memo (bukan umur memo)
  aiMinIntervalMs: 1000, // jarak minimum antar request AI utama
  aiTimeoutMs: 2500, // bridge menjawab <= 2000ms (BRIDGE_BUDGET_MS)
  shadowRate: 1.0, // fraksi keputusan reuse yang di-shadow
  shadowMaxInflight: 2,
  shadowTimeoutMs: 4000,
  decisionLogMax: 5000,
  memoLifetimeMs: null, // umur memo yang di-publish bridge; null = default bridge (5000 ms)
});

const BRIDGE_DEFAULT_MEMO_LIFETIME_MS = 5000; // hanya untuk label varian

const clip01 = (x) =>
  Number.isFinite(x) ? Math.min(Math.max(x, 0.0), 1.0) : 0.0;
const REUSE_SOURCES = new Set(["ndn_hit", "bridge_hit", "coalesced"]);

// =============================================================================
// ESTIMATOR — port 1:1 ModelV42.Ewma / BandwidthEstimator
// =============================================================================
export class Ewma {
  constructor(halfLife) {
    this.alpha = Math.exp(Math.log(0.5) / halfLife);
    this.estimate = 0.0;
    this.totalWeight = 0.0;
  }
  sample(weight, value) {
    const adjAlpha = Math.pow(this.alpha, weight);
    const newEstimate = value * (1 - adjAlpha) + adjAlpha * this.estimate;
    if (Number.isFinite(newEstimate)) {
      this.estimate = newEstimate;
      this.totalWeight += weight;
    }
  }
  getEstimate() {
    const zeroFactor = 1 - Math.pow(this.alpha, this.totalWeight);
    return zeroFactor > 0 ? this.estimate / zeroFactor : 0.0;
  }
}

export class BandwidthEstimator {
  constructor() {
    this.fast = new Ewma(CONTRACT.EWMA_FAST_HALFLIFE_S);
    this.slow = new Ewma(CONTRACT.EWMA_SLOW_HALFLIFE_S);
    this.bytesSampled = 0;
  }
  addSample(durationMs, numBytes) {
    if (numBytes < CONTRACT.EWMA_MIN_BYTES) return;
    durationMs = Math.max(durationMs, CONTRACT.EWMA_MIN_DELAY_MS);
    const bandwidthBps = (8000.0 * numBytes) / durationMs;
    const weight = durationMs / 1000.0;
    this.bytesSampled += numBytes;
    this.fast.sample(weight, bandwidthBps);
    this.slow.sample(weight, bandwidthBps);
  }
  getEstimate(defaultBps = CONTRACT.EWMA_DEFAULT_BPS) {
    if (this.bytesSampled < CONTRACT.EWMA_MIN_TOTAL_BYTES) return defaultBps;
    return Math.min(this.fast.getEstimate(), this.slow.getEstimate());
  }
  volatility() {
    if (this.fast.totalWeight === 0) return 0.0;
    const f = this.fast.getEstimate();
    const s = this.slow.getEstimate();
    return Math.min(Math.abs(f - s) / (s + 1e-6), 1.0);
  }
}

export function computeTrend(tpHistory) {
  if (tpHistory.length < 2) return 0.0;
  return (tpHistory[tpHistory.length - 1] - tpHistory[0]) / tpHistory.length;
}

/** Urutan & rumus identik AbrEnvV42._obs. Tidak pernah menghasilkan NaN (W6). */
export function buildObservations({
  bufferS,
  estMbps,
  lastIdx,
  volatility,
  trend,
}) {
  return [
    Math.pow(clip01(bufferS / CONTRACT.BUFFER_CAP_S), 2),
    clip01(estMbps / CONTRACT.SCALE_TARGET_MBPS),
    lastIdx / (CONTRACT.NUM_ACTIONS - 1),
    clip01(
      Math.max(0, bufferS - CONTRACT.SAFETY_LIMIT_S) / CONTRACT.SAFETY_RANGE_S,
    ),
    clip01(volatility),
    clip01((trend + CONTRACT.TREND_RANGE) / (2 * CONTRACT.TREND_RANGE)),
  ];
}

// =============================================================================
// PENGUSUL HEURISTIK — port 1:1 ModelV42.rate_based_policy / buffer_based_policy
// =============================================================================
/**
 * Index bitrate tertinggi yang <= RATE_BASED_FACTOR × estMbps; 0 kalau tidak ada yang muat.
 * Memakai tangga bitrate kontrak (sama dengan aksi PPO), bukan bandwidth manifest.
 */
export function rateBasedProposal(estMbps) {
  const est = estMbps * CONTRACT.RATE_BASED_FACTOR;
  let idx = 0;
  CONTRACT.BITRATES_MBPS.forEach((b, i) => {
    if (b <= est) idx = i;
  });
  return idx;
}

/**
 * BB: index bitrate dari isi buffer (detik) saja, tanpa melihat throughput.
 *   buffer <= reservoir (5 s)            -> 0
 *   buffer >= reservoir + cushion (20 s) -> index tertinggi
 *   di antaranya                          -> floor((B - 5) / 15 × (n - 1))
 * Port 1:1 ModelV42.buffer_based_policy (= BufferBasedManager.chooseVariant di archive/abr/, tanpa hysteresis).
 */
export function bufferBasedProposal(bufferS) {
  const top = CONTRACT.NUM_ACTIONS - 1;
  if (!(bufferS > CONTRACT.BBA_RESERVOIR_S)) return 0; // termasuk NaN
  if (bufferS >= CONTRACT.BBA_RESERVOIR_S + CONTRACT.BBA_CUSHION_S) return top;
  const ratio = (bufferS - CONTRACT.BBA_RESERVOIR_S) / CONTRACT.BBA_CUSHION_S;
  return Math.floor(ratio * top);
}

/** policy heuristik -> fungsi usulan dari snapshot. Nama policy = nilai `source` di log. */
const HEURISTIC_PROPOSERS = Object.freeze({
  rate: (snap) => rateBasedProposal(snap.estMbps),
  buffer: (snap) => bufferBasedProposal(snap.bufferS),
});

// =============================================================================
// GOVERNOR V41c — port 1:1 ModelV42.governor / apply_gov_mode (fungsi murni)
// =============================================================================
export function bufferRequirement(targetIdx, estMbps, volatility) {
  const estPessimistic = Math.max(
    estMbps * (1.0 - Math.min(volatility, CONTRACT.GOV_VOL_CAP)),
    CONTRACT.GOV_EST_FLOOR,
  );
  const dlPessimistic =
    (CONTRACT.BITRATES_MBPS[targetIdx] * CONTRACT.SEGMENT_DURATION_S) /
    estPessimistic;
  return (
    CONTRACT.PANIC_THRESHOLD_S + dlPessimistic * CONTRACT.GOV_SAFETY_FACTOR
  );
}

export function marginRatio(bufferS) {
  let t =
    (bufferS - CONTRACT.GOV_MARGIN_BUF_LO) /
    (CONTRACT.GOV_MARGIN_BUF_HI - CONTRACT.GOV_MARGIN_BUF_LO);
  t = Math.min(Math.max(t, 0.0), 1.0);
  return (
    CONTRACT.GOV_MARGIN_RATIO_MIN +
    t * (CONTRACT.GOV_MARGIN_RATIO_MAX - CONTRACT.GOV_MARGIN_RATIO_MIN)
  );
}

function passthrough(targetIdx) {
  return {
    executedIdx: targetIdx,
    isVetoed: false,
    clamped: false,
    downClamped: false,
    violated: { margin: false, buffer: false, trend: false },
    panic: false,
    bufferReq: -1.0,
  };
}

export function governor(
  bufferS,
  targetIdx,
  currentIdx,
  estMbps,
  volatility,
  trend,
) {
  const out = passthrough(targetIdx);

  if (bufferS <= CONTRACT.PANIC_THRESHOLD_S) {
    return { ...out, executedIdx: 0, isVetoed: targetIdx > 0, panic: true };
  }

  if (targetIdx < currentIdx) {
    if (bufferS < CONTRACT.GOV_DOWN_FREE_BUFFER) return out;
    const lowest = currentIdx - CONTRACT.GOV_MAX_DOWN_STEP;
    if (targetIdx < lowest)
      return { ...out, executedIdx: lowest, downClamped: true };
    return out;
  }

  if (targetIdx === currentIdx) return out;

  const proposed = Math.min(targetIdx, currentIdx + CONTRACT.GOV_MAX_UP_STEP);
  out.clamped = proposed !== targetIdx;

  const bufferReq = bufferRequirement(proposed, estMbps, volatility);
  out.bufferReq = bufferReq;

  const marginOk =
    CONTRACT.BITRATES_MBPS[proposed] <= estMbps * marginRatio(bufferS);
  const bufferOk = bufferS > bufferReq;
  const trendOk =
    trend / Math.max(estMbps, CONTRACT.GOV_EST_FLOOR) >=
    CONTRACT.GOV_TREND_REL_MIN;

  if (marginOk && bufferOk && trendOk) {
    out.executedIdx = proposed;
    return out;
  }
  return {
    ...out,
    executedIdx: currentIdx,
    isVetoed: true,
    violated: { margin: !marginOk, buffer: !bufferOk, trend: !trendOk },
  };
}

/** full = governor V41c | panic = rem darurat saja | none = usulan apa adanya */
export function applyGovMode(
  mode,
  bufferS,
  targetIdx,
  currentIdx,
  estMbps,
  volatility,
  trend,
) {
  if (mode === "full")
    return governor(bufferS, targetIdx, currentIdx, estMbps, volatility, trend);
  const out = passthrough(targetIdx);
  if (mode === "panic" && bufferS <= CONTRACT.PANIC_THRESHOLD_S)
    return { ...out, executedIdx: 0, panic: true };
  return out;
}

/** Bucket reuse — sama dengan v4/v5 + index bitrate saat ini. */
export function bucketOf({ bufferS, estMbps, lastIdx }) {
  let buf;
  if (bufferS <= CONTRACT.PANIC_THRESHOLD_S) buf = "panic";
  else if (bufferS <= CONTRACT.SAFETY_LIMIT_S) buf = "low";
  else if (bufferS <= 25.0) buf = "safe";
  else buf = "abundant";

  let tp;
  if (estMbps < 1.2) tp = "critical";
  else if (estMbps < 2.3) tp = "fair";
  else if (estMbps < 3.8) tp = "good";
  else tp = "excellent";

  return `${buf}/${tp}/br${lastIdx}`;
}

function resolveMode(options) {
  let key = options.mode;
  if (!key && typeof location !== "undefined") {
    key = new URLSearchParams(location.search).get("abr") ?? undefined;
  }
  key = (key ?? DEFAULT_MODE).toUpperCase();
  if (!MODES[key]) {
    console.warn(
      `[ABR-v6] Mode "${key}" tidak dikenal, pakai ${DEFAULT_MODE}.`,
    );
    key = DEFAULT_MODE;
  }
  return { key, ...MODES[key], ...(options.overrides ?? {}) };
}

/**
 * Override eksperimen dari URL.
 *   ?shadow=0..1   -> cfg.shadowRate + mode.shadow (0 = mati)
 *   ?lifetime=<s>  -> cfg.memoLifetimeMs (detik, 0.5..600)
 * Nilai tidak valid diabaikan dengan warning.
 */
function readUrlOverrides() {
  const out = { mode: {}, cfg: {} };
  if (typeof location === "undefined") return out;
  const q = new URLSearchParams(location.search);

  const sh = q.get("shadow");
  if (sh !== null) {
    const r = Number(sh);
    if (sh !== "" && Number.isFinite(r) && r >= 0 && r <= 1) {
      out.cfg.shadowRate = r;
      out.mode.shadow = r > 0;
    } else {
      console.warn(`[ABR-v6] ?shadow=${sh} diabaikan (harus 0..1).`);
    }
  }

  const inf = q.get("infer");
  if (inf !== null) {
    if (inf === "local" || inf === "bridge") out.mode.inference = inf;
    else console.warn(`[ABR-v6] ?infer=${inf} diabaikan (local | bridge).`);
  }

  const lt = q.get("lifetime");
  if (lt !== null) {
    const s = Number(lt);
    if (lt !== "" && Number.isFinite(s) && s >= 0.5 && s <= 600) {
      out.cfg.memoLifetimeMs = Math.round(s * 1000);
    } else {
      console.warn(
        `[ABR-v6] ?lifetime=${lt} diabaikan (harus 0.5..600 detik).`,
      );
    }
  }
  return out;
}

// =============================================================================
// ABR MANAGER
// =============================================================================
export default class NdnAiAbrManagerv6 {
  /**
   * @param {shaka.Player} player
   * @param {object} ndnPlugin
   * @param {object} [options]
   * @param {"A"|"B"|"C"|"D"|"AL"|"BL"|"R"|"RG"|"BB"} [options.mode]   default dari URL ?abr= atau "D"
   * @param {object} [options.overrides]        override field mode (modelVersion, governor, reuse, shadow)
   * @param {object} [options.config]           override DEFAULTS (wsUrl, shadowRate, memoLifetimeMs, ...)
   * @param {string} [options.runId]
   *
   * Prioritas: options.overrides / options.config  >  URL (?shadow, ?lifetime)  >  default mode.
   */
  constructor(player, ndnPlugin, options = {}) {
    this.player_ = player;
    this.ndnPlugin_ = ndnPlugin;
    this.options_ = options;

    const url = readUrlOverrides();
    this.mode_ = {
      ...resolveMode(options),
      ...url.mode,
      ...(options.overrides ?? {}),
    };
    this.mode_.policy = this.mode_.policy ?? "ppo";
    if (this.mode_.policy !== "ppo") this.mode_.reuse = false; // heuristik: tidak ada keputusan model untuk di-reuse
    // Tempat inferensi PPO: "bridge" (default, WS -> bridge -> server) | "local" (ONNX di browser)
    this.mode_.inference =
      this.mode_.policy === "ppo" && this.mode_.modelVersion
        ? (this.mode_.inference ?? "bridge")
        : null;
    if (this.mode_.inference === "local") {
      this.mode_.reuse = false; // memo tidak dipakai (shadow tetap boleh, opt-in)
      this.mode_.route = "browser"; // juga berlaku untuk A–D + ?infer=local
    }
    // Prioritas: options.config > URL (?shadow, ?lifetime) > panel Configuration > DEFAULTS
    this.cfg_ = {
      ...DEFAULTS,
      ...abrV6Config(),
      ...url.cfg,
      ...(options.config ?? {}),
    };
    this.cfg_.wsUrl ??= getEndpoint("bridge"); // dibaca per run, ikut tercatat di export JSON
    // shadow bermakna kalau ada reuse, atau di inferensi lokal (banding ONNX client vs model server)
    if (!this.mode_.reuse && this.mode_.inference !== "local")
      this.mode_.shadow = false;
    this.mode_.variant = this.mode_.reuse
      ? `L${(this.cfg_.memoLifetimeMs ?? BRIDGE_DEFAULT_MEMO_LIFETIME_MS) / 1000}s,` +
        `S${this.mode_.shadow ? this.cfg_.shadowRate : 0}`
      : this.mode_.inference === "local" && this.mode_.shadow
        ? `local,S${this.cfg_.shadowRate}`
        : null;

    this.runId_ =
      options.runId ?? `${Date.now().toString(36)}-${this.mode_.key}`;

    // Shaka ABR state
    this.switch_ = null;
    this.enabled_ = false;
    this.variants_ = [];
    this.playbackRate_ = 1;
    this.config_ = null;
    this.mediaElement_ = null;

    // State yang dilihat model
    this.currentIdx_ = 0;
    this.estimator_ = new BandwidthEstimator();
    this.tpHistory_ = [];
    this.segIdx_ = 0;

    // Kontrol keputusan
    this.deciding_ = false;
    this.mainToken_ = null; // token request AI utama yang sedang ditunggu
    this.lastAiRequestMs_ = 0;
    this.nextToken_ = 0;
    this.pending_ = new Map(); // token -> {kind, ...}
    this.shadowInflight_ = 0;

    // Monitoring
    this.memoStats_ = new MemoStatsManager();
    this.latencyMonitor_ = new LatencyMonitor();
    this.agreement_ = new AgreementMonitor();
    this.governorMon_ = new GovernorMonitor(this.mode_.governor);
    this.decisionLog_ = [];
    this.counters_ = {
      ndn_hit: 0,
      bridge_hit: 0,
      coalesced: 0,
      ai: 0,
      onnx: 0,
      rate: 0,
      buffer: 0,
      fallback: 0,
      panic: 0,
      hold: 0,
      shadow_lost: 0,
    };
    this.serverModels_ = null;

    console.log(
      `[ABR-v6] Mode ${this.mode_.key} (${this.mode_.label}) | policy=${this.mode_.policy} ` +
        `| model=${this.mode_.modelVersion ?? "-"} ` +
        `| governor=${this.mode_.governor} | reuse=${this.mode_.reuse} | shadow=${this.mode_.shadow}` +
        `${this.mode_.variant ? ` | variant=${this.mode_.variant}` : ""} | run=${this.runId_}`,
    );

    // Mode heuristik / inferensi lokal tidak butuh bridge: socket tidak dibuka (bridge boleh mati)
    if (this.mode_.inference === "local") {
      this.onnx_ = new OnnxPolicy(this.mode_.modelVersion);
      this.onnx_.ready
        .then(() =>
          console.log(`[ABR-v6] 🧠 ONNX lokal siap: ${this.mode_.modelVersion}`),
        )
        .catch((err) =>
          console.error(
            `[ABR-v6] ❌ ONNX ${this.mode_.modelVersion} gagal dimuat; keputusan ditahan:`,
            err,
          ),
        );
    }
    // Socket hanya dibuka kalau perlu: jalur bridge, atau shadow di inferensi lokal
    if (
      this.mode_.policy === "ppo" &&
      (this.mode_.inference !== "local" || this.mode_.shadow)
    )
      this._initBridgeSocket();
    this._onSeeking = () => this._clearMainWait();
    this.player_
      .getMediaElement?.()
      ?.addEventListener("seeking", this._onSeeking);
  }

  // ---------------------------------------------------------------------------
  // Shaka AbrManager interface
  // ---------------------------------------------------------------------------
  init(switchCallback) {
    this.switch_ = switchCallback;
  }
  stop() {
    this.switch_ = null;
    this.enabled_ = false;
    this.variants_ = [];
    this._clearMainWait();
  }
  release() {
    this.released_ = true; // penutupan socket di bawah disengaja: jangan tampilkan "terputus"
    this.stop();
    this.player_
      .getMediaElement?.()
      ?.removeEventListener("seeking", this._onSeeking);
    this.agreement_.dispose();
    for (const p of this.pending_.values()) clearTimeout(p.timer);
    this.pending_.clear();
    try {
      this.bridgeSocket_?.close(); // W5
    } catch (_) {}
    this.onnx_?.dispose();
  }
  enable() {
    this.enabled_ = true;
  }
  disable() {
    this.enabled_ = false;
  }
  playbackRateChanged(rate) {
    this.playbackRate_ = rate;
  }
  configure(config) {
    this.config_ = config;
  }
  getBandwidthEstimate() {
    return this.estimator_.getEstimate();
  }
  trySuggestStreams() {}
  setMediaElement(mediaElement) {
    this.mediaElement_ = mediaElement;
  }
  setCmsdManager() {}

  setVariants(variants) {
    const sorted = [...variants].sort((a, b) => a.bandwidth - b.bandwidth);
    const n = CONTRACT.NUM_ACTIONS;
    if (sorted.length >= n) {
      const step = (sorted.length - 1) / (n - 1);
      this.variants_ = Array.from(
        { length: n },
        (_, i) => sorted[Math.round(i * step)],
      );
    } else {
      this.variants_ = sorted;
      console.warn(
        `[ABR-v6] ⚠️ Manifest hanya punya ${sorted.length} variant, model butuh ${n}.`,
      );
    }
    this.currentIdx_ = Math.min(
      this.currentIdx_,
      Math.max(this.variants_.length - 1, 0),
    );
    this._checkManifest();
    return true;
  }

  chooseVariant() {
    return this.variants_[this.currentIdx_] ?? this.variants_[0] ?? null;
  }

  // ---------------------------------------------------------------------------
  // ENTRY POINT — tiap segmen selesai diunduh
  // ---------------------------------------------------------------------------
  segmentDownloaded(deltaTimeMs, numBytes, allowSwitch, request, context) {
    const streamType = context?.stream?.type;
    if (streamType && streamType !== "video") return; // model hanya melihat segmen video (W2/W7)

    this.estimator_.addSample(deltaTimeMs, numBytes);
    if (deltaTimeMs > 0 && numBytes >= CONTRACT.EWMA_MIN_BYTES) {
      this.tpHistory_.push((numBytes * 8) / 1e6 / (deltaTimeMs / 1000));
      if (this.tpHistory_.length > CONTRACT.TREND_WINDOW)
        this.tpHistory_.shift();
    }
    this.segIdx_++;
    this._syncCurrentIdxFromContext(context);

    if (allowSwitch === false || !this.enabled_ || this.variants_.length === 0)
      return;
    this._decide();
  }

  async _decide() {
    if (this.deciding_) return;
    this.deciding_ = true;
    try {
      const snap = this._snapshot();

      if (
        this.mode_.governor !== "none" &&
        snap.bufferS <= CONTRACT.PANIC_THRESHOLD_S
      ) {
        this._execute({ proposedIdx: 0, source: "panic", snap });
        return;
      }

      // Mode heuristik (R / RG / BB): usulan lokal, satu keputusan per segmen video (= sim)
      const propose = HEURISTIC_PROPOSERS[this.mode_.policy];
      if (propose) {
        this._execute({
          proposedIdx: propose(snap),
          source: this.mode_.policy,
          snap,
        });
        return;
      }

      // Inferensi lokal: ONNX di browser, tanpa bridge / memo / rate-limit
      if (this.mode_.inference === "local") {
        await this._decideLocal(snap);
        return;
      }

      if (this.mainToken_ !== null) return; // sudah ada request AI yang ditunggu
      const now = performance.now();
      if (now - this.lastAiRequestMs_ < this.cfg_.aiMinIntervalMs) {
        this.counters_.hold++;
        return;
      }
      // Route 1: NDN memo di client
      if (this.mode_.reuse) {
        const t0 = performance.now();
        const cached = await this._consumeMemo(snap.memoName);
        if (cached !== null) {
          const latencyMs = performance.now() - t0;
          this.latencyMonitor_.record("NDN", latencyMs);
          this._execute({
            proposedIdx: cached,
            source: "ndn_hit",
            snap,
            latencyMs,
          });
          this._maybeShadow(snap, cached, "ndn_hit");
          return;
        }
      }

      // Route 2: bridge (bridge_hit / coalesced / ai / fallback)
      this._requestMain(snap);
    } finally {
      this.deciding_ = false;
    }
  }

  async _decideLocal(snap) {
    if (!this.onnx_ || this.onnxFailed_) return;
    let r;
    try {
      r = await this.onnx_.predict(snap.obs);
    } catch (err) {
      if (!this.onnxFailed_) {
        this.onnxFailed_ = true; // model gagal dimuat: tahan bitrate, jangan banjir error
        console.error("[ABR-v6] ❌ ONNX predict gagal:", err);
      }
      return;
    }
    if (!this.enabled_ || this.variants_.length === 0) return;
    this.latencyMonitor_.record("AI", r.inferenceMs);
    // Selama inferensi, buffer bisa jatuh ke panic: panic menang (sama dengan jalur bridge)
    const now = this._snapshot();
    if (
      this.mode_.governor !== "none" &&
      now.bufferS <= CONTRACT.PANIC_THRESHOLD_S
    ) {
      this._execute({ proposedIdx: 0, source: "panic", snap });
      return;
    }
    this._execute({
      proposedIdx: r.action,
      source: "onnx",
      snap,
      latencyMs: r.inferenceMs,
      ai: { inferenceMs: r.inferenceMs, confidence: r.confidence, margin: r.margin },
    });
    // Shadow (opt-in, ?shadow=0..1): obs yang sama dikirim ke model server lewat bridge,
    // lalu aksi ONNX client dibanding aksi server (paritas client vs server). Tidak memengaruhi keputusan.
    this._maybeShadow(snap, r.action, "onnx_local");
  }

  /** Semua usulan lewat sini. Governor memakai state TERBARU (usulan bisa datang async). */
  _execute({ proposedIdx, source, snap, latencyMs = null, ai = null }) {
    const now = this._snapshot();
    const target = Math.max(
      0,
      Math.min(Number(proposedIdx) | 0, this.variants_.length - 1),
    );
    const prevIdx = this.currentIdx_;
    const g =
      source === "panic"
        ? { ...passthrough(0), panic: true, isVetoed: false }
        : applyGovMode(
            this.mode_.governor,
            now.bufferS,
            target,
            prevIdx,
            now.estMbps,
            now.volatility,
            now.trend,
          );
    const execIdx = Math.min(g.executedIdx, this.variants_.length - 1);

    this.counters_[source] = (this.counters_[source] ?? 0) + 1;
    if (REUSE_SOURCES.has(source)) this.memoStats_.recordResult(true, source);
    else if (source === "ai" || source === "onnx")
      this.memoStats_.recordResult(false, "ai");

    const entry = {
      decisionId: snap.decisionId,
      run_id: this.runId_,
      mode: this.mode_.key,
      mode_label: this.mode_.label,
      route: this.mode_.route ?? null,
      model_version: this.mode_.modelVersion,
      t_ms: Date.now(),
      seg_idx: snap.segIdx,
      source,
      memo_name: snap.memoName,
      obs: snap.obs,
      buffer_s: now.bufferS,
      est_mbps: now.estMbps,
      volatility: now.volatility,
      trend: now.trend,
      prev_idx: prevIdx,
      proposed_idx: target,
      executed_idx: execIdx,
      vetoed: g.isVetoed && !g.panic,
      clamped: g.clamped,
      down_clamped: g.downClamped,
      panic: !!g.panic,
      violated: g.violated,
      buffer_req: g.bufferReq,
      lat_total_ms: latencyMs,
      lat_inference_ms: ai?.inferenceMs ?? null,
      ai_confidence: ai?.confidence ?? null,
      ai_margin: ai?.margin ?? null,
      fallback_reason: ai?.reason ?? null,
      // diisi belakangan oleh shadow
      shadow_ai_idx: null,
      agree: null,
    };
    this.decisionLog_.push(entry);
    if (this.decisionLog_.length > this.cfg_.decisionLogMax)
      this.decisionLog_.shift();
    this.governorMon_.record(entry);

    if (entry.vetoed) {
      const why = Object.keys(g.violated)
        .filter((k) => g.violated[k])
        .join(",");
      console.log(`[ABR-v6] 🛡️ Veto ${source}: ${prevIdx}→${target} (${why})`);
    }

    if (execIdx === prevIdx) return;
    const chosen = this.variants_[execIdx];
    if (!chosen || !this.switch_) return;

    this.currentIdx_ = execIdx;
    console.log(
      `[ABR-v6] 🔀 ${source}: ${prevIdx}→${execIdx} (${(chosen.bandwidth / 1e6).toFixed(2)} Mbps)` +
        ` | buf ${now.bufferS.toFixed(1)}s | est ${now.estMbps.toFixed(2)} Mbps`,
    );
    this.switch_(
      chosen,
      this.config_?.clearBufferSwitch,
      this.config_?.safeMarginSwitch,
    );
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  _snapshot() {
    const bufferS = this._getBufferAhead();
    const estMbps = this.estimator_.getEstimate() / 1e6;
    const volatility = this.estimator_.volatility();
    const trend = computeTrend(this.tpHistory_);
    const lastIdx = this.currentIdx_;
    const state = { bufferS, estMbps, volatility, trend, lastIdx };
    return {
      ...state,
      obs: buildObservations(state),
      // mode heuristik tidak punya model/memo -> null (A–D tidak berubah)
      memoName: this.mode_.modelVersion
        ? `${this.cfg_.memoPrefix}/${this.mode_.modelVersion}/${bucketOf(state)}`
        : null,
      segIdx: this.segIdx_,
      decisionId: `${this.runId_}:${this.segIdx_}:${Math.round(performance.now())}`,
    };
  }

  _getBufferAhead() {
    const v = this.mediaElement_ || this.player_.getMediaElement?.();
    if (!v || !v.buffered) return 0;
    const t = v.currentTime;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= t + 0.1 && t <= v.buffered.end(i))
        return Math.max(0, v.buffered.end(i) - t);
    }
    return 0;
  }

  _syncCurrentIdxFromContext(context) {
    const streamId = context?.stream?.id;
    if (streamId == null) return;
    const idx = this.variants_.findIndex(
      (v) => v.video && v.video.id === streamId,
    );
    if (idx !== -1) this.currentIdx_ = idx;
  }

  // ---------------------------------------------------------------------------
  // NDN memo
  // ---------------------------------------------------------------------------
  /**
   * F1: MustBeFresh supaya Content Store NFD tidak menyajikan memo yang freshness-nya
   * sudah habis (sisa run sebelumnya / keputusan lama). Lifetime dipasang di Interest,
   * karena opsi `lifetime` di consume() tidak dipakai. Keduanya bisa diatur dari panel
   * Configuration (cfg.memoMustBeFresh, cfg.ndnMemoLifetimeMs).
   */
  async _consumeMemo(memoName) {
    try {
      const interest = new Interest(
        memoName,
        ...(this.cfg_.memoMustBeFresh ? [Interest.MustBeFresh] : []),
        Interest.Lifetime(this.cfg_.ndnMemoLifetimeMs),
      );
      const data = await consume(interest, { retx: 0 });
      const idx = parseInt(fromUtf8(data.content), 10);
      if (Number.isInteger(idx) && idx >= 0 && idx < CONTRACT.NUM_ACTIONS)
        return idx;
    } catch (error) {
      // Sesuaikan Sama kode ini buat line 875 sama 876 :abr ndn v6
      console.error(error.message);
      // miss / Nack / timeout — normal
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Bridge
  // ---------------------------------------------------------------------------
  _send(payload) {
    if (!this.bridgeSocket_ || this.bridgeSocket_.readyState !== 1)
      return false;
    this.bridgeSocket_.send(JSON.stringify(payload));
    return true;
  }

  _requestMain(snap) {
    const token = ++this.nextToken_;
    const ok = this._send({
      type: "INFERENCE_REQUEST",
      token,
      observations: snap.obs,
      memoName: snap.memoName,
      modelVersion: this.mode_.modelVersion,
      runId: this.runId_,
      lastExecIdx: this.currentIdx_,
      bypassCache: !this.mode_.reuse,
      noPublish: !this.mode_.reuse,
      memoLifetimeMs: this.cfg_.memoLifetimeMs, // null = default bridge
    });
    if (!ok) return;

    this.mainToken_ = token;
    this.lastAiRequestMs_ = performance.now();
    const timer = setTimeout(() => {
      if (this.pending_.get(token)) {
        console.warn(`[ABR-v6] ⏱️ AI timeout token #${token}`);
        this.pending_.delete(token);
        if (this.mainToken_ === token) this.mainToken_ = null;
      }
    }, this.cfg_.aiTimeoutMs);
    this.pending_.set(token, {
      kind: "main",
      snap,
      sentAt: performance.now(),
      timer,
    });
  }

  _maybeShadow(snap, cachedIdx, reuseSource) {
    if (!this.mode_.shadow) return;
    if (Math.random() >= this.cfg_.shadowRate) return;
    if (this.shadowInflight_ >= this.cfg_.shadowMaxInflight) {
      this.counters_.shadow_lost++;
      return;
    }
    const token = ++this.nextToken_;
    const ok = this._send({
      type: "INFERENCE_REQUEST",
      token,
      observations: snap.obs, // obs client yang PERSIS saat reuse dipakai
      memoName: snap.memoName,
      modelVersion: this.mode_.modelVersion,
      runId: this.runId_,
      lastExecIdx: snap.lastIdx,
      shadow: true, // bridge: bypassCache + noPublish
    });
    if (!ok) {
      this.counters_.shadow_lost++;
      return;
    }
    this.shadowInflight_++;
    const timer = setTimeout(() => {
      if (this.pending_.delete(token)) {
        this.shadowInflight_--;
        this.counters_.shadow_lost++;
      }
    }, this.cfg_.shadowTimeoutMs);
    this.pending_.set(token, {
      kind: "shadow",
      snap,
      cachedIdx,
      reuseSource,
      sentAt: performance.now(),
      timer,
    });
  }

  _onResult(data) {
    const p = this.pending_.get(data.token);
    if (!p) return; // basi / sudah timeout
    this.pending_.delete(data.token);
    clearTimeout(p.timer);
    const latencyMs = performance.now() - p.sentAt;

    if (p.kind === "shadow") {
      this.shadowInflight_--;
      this._recordAgreement(p, data, latencyMs);
      return;
    }

    if (this.mainToken_ === data.token) this.mainToken_ = null;
    if (!this.enabled_ || this.variants_.length === 0) return;

    const source =
      data.source ?? (data.status === "CACHE_HIT" ? "bridge_hit" : "ai"); // bridge lama tanpa source
    if (source === "ai") this.latencyMonitor_.record("AI", latencyMs);
    else if (source === "bridge_hit" || source === "coalesced")
      this.latencyMonitor_.record("BRIDGE", latencyMs);

    // Selama menunggu, buffer bisa jatuh ke panic: panic menang
    const now = this._snapshot();
    if (
      this.mode_.governor !== "none" &&
      now.bufferS <= CONTRACT.PANIC_THRESHOLD_S
    ) {
      this._execute({ proposedIdx: 0, source: "panic", snap: p.snap });
      return;
    }

    this._execute({
      proposedIdx: data.action,
      source,
      snap: p.snap,
      latencyMs,
      ai: {
        inferenceMs: data.inferenceMs,
        confidence: data.confidence,
        margin: data.margin,
        reason: data.reason,
      },
    });

    if (source === "bridge_hit" || source === "coalesced")
      this._maybeShadow(p.snap, data.action, source);
  }

  _recordAgreement(p, data, latencyMs) {
    if (data.source === "fallback" || !Number.isInteger(data.action)) {
      this.counters_.shadow_lost++;
      return;
    }
    const s = p.snap;
    // Governor dengan state yang SAMA untuk kedua aksi -> beda hanya karena reuse
    const execOf = (idx) =>
      applyGovMode(
        this.mode_.governor,
        s.bufferS,
        idx,
        s.lastIdx,
        s.estMbps,
        s.volatility,
        s.trend,
      ).executedIdx;

    const rec = this.agreement_.record({
      reuseSource: p.reuseSource,
      memoName: s.memoName,
      cachedIdx: p.cachedIdx,
      aiIdx: data.action,
      execCachedIdx: execOf(p.cachedIdx),
      execAiIdx: execOf(data.action),
      aiProbs: data.probs,
      aiConfidence: data.confidence,
      aiMargin: data.margin,
      shadowLatencyMs: latencyMs,
      extra: {
        decisionId: s.decisionId,
        run_id: this.runId_,
        mode: this.mode_.key,
        mode_label: this.mode_.label,
        route: this.mode_.route ?? null,
        model_version: data.modelVersion ?? this.mode_.modelVersion,
        buffer_s: s.bufferS,
        est_mbps: s.estMbps,
        volatility: s.volatility,
        trend: s.trend,
        last_idx: s.lastIdx,
        obs: s.obs,
      },
    });

    const d = this.decisionLog_.find((e) => e.decisionId === s.decisionId);
    if (d) {
      d.shadow_ai_idx = data.action;
      d.agree = rec.match;
    }
  }

  _clearMainWait() {
    if (this.mainToken_ === null) return;
    const p = this.pending_.get(this.mainToken_);
    if (p) clearTimeout(p.timer);
    this.pending_.delete(this.mainToken_);
    this.mainToken_ = null;
  }

  _initBridgeSocket() {
    if (!this.cfg_.wsUrl) {
      // Bridge belum diisi di form: tanpa socket, _send() gagal dan keputusan jatuh ke fallback.
      console.warn("[ABR-v6] AI Bridge belum diisi; mode PPO memakai keputusan fallback.");
      setBridgeStatus("idle", "Bridge belum diisi", "Mode PPO · Server / NDN memakai keputusan fallback tanpa bridge.");
      this.bridgeSocket_ = null;
      return;
    }
    const url = this.cfg_.wsUrl;
    let errored = false;
    bridgeConnecting(url);
    // Halaman HTTPS + bridge ws:// -> kemungkinan diblokir browser, tapi tetap dicoba.
    const warn = wssWarning(this.cfg_.wsUrl);
    if (warn) console.warn(`[ABR-v6] AI Bridge ${this.cfg_.wsUrl}: ${warn}`);
    try {
      this.bridgeSocket_ = new WebSocket(this.cfg_.wsUrl);
    } catch (err) {
      // Sebagian browser melempar SecurityError langsung untuk ws:// di HTTPS. Tanpa socket,
      // _send() gagal dan keputusan jatuh ke jalur fallback (sama seperti bridge mati).
      console.error(`[ABR-v6] ❌ AI Bridge ${this.cfg_.wsUrl} gagal dibuka:`, err);
      bridgeError(url, err);
      this.bridgeSocket_ = null;
      return;
    }
    this.bridgeSocket_.onopen = () => {
      console.log("[ABR-v6] ✅ Connected to AI Bridge");
      if (!this.released_) bridgeOpened(url);
      this._send({ type: "MODELS_REQUEST" });
    };
    this.bridgeSocket_.onerror = (err) => {
      console.error("[ABR-v6] ❌ WebSocket error:", err);
      errored = true;
      if (!this.released_) bridgeError(url, err);
    };
    this.bridgeSocket_.onclose = () => {
      // Error sebelumnya sudah ditampilkan; penutupan karena ganti mode bukan masalah
      if (!this.released_ && !errored) bridgeClosed(url);
      for (const [tok, p] of this.pending_) {
        clearTimeout(p.timer);
        if (p.kind === "shadow") this.shadowInflight_--;
        this.pending_.delete(tok);
      }
      this.mainToken_ = null;
    };
    this.bridgeSocket_.onmessage = (msg) => {
      let data;
      try {
        data = JSON.parse(msg.data);
      } catch {
        return;
      }
      if (data.type === "INFERENCE_RESULT") this._onResult(data);
      else if (data.type === "MODELS") {
        this._checkServerContract(data);
        if (!this.released_) bridgeModels(data, this.mode_.modelVersion, url);
      }
    };
  }

  // ---------------------------------------------------------------------------
  // Validasi kontrak
  // ---------------------------------------------------------------------------
  _checkServerContract(info) {
    this.serverModels_ = info;
    const m = (info.models ?? []).find(
      (x) => x.model_version === this.mode_.modelVersion,
    );
    if (!m) {
      console.error(
        `[ABR-v6] ❌ Model ${this.mode_.modelVersion} tidak dimuat di inference server. ` +
          `Tersedia: ${(info.models ?? []).map((x) => x.model_version).join(", ") || "(kosong)"}`,
      );
      return;
    }
    if (JSON.stringify(m.obs_order) !== JSON.stringify(CONTRACT.OBS_ORDER)) {
      console.error(
        `[ABR-v6] ❌ obs_order server ${JSON.stringify(m.obs_order)} ≠ JS ${JSON.stringify(CONTRACT.OBS_ORDER)}`,
      );
    }
    if (m.deploy_governor && m.deploy_governor !== this.mode_.governor) {
      console.warn(
        `[ABR-v6] ℹ️ ${m.model_version} dilatih dengan governor "${m.deploy_governor}", ` +
          `dijalankan dengan "${this.mode_.governor}" (ablation deploy-time).`,
      );
    }
    // Bridge lama tidak mengirim memoLifetimeDefaultMs -> sweep lifetime tidak akan berefek
    if (
      this.mode_.reuse &&
      this.cfg_.memoLifetimeMs != null &&
      info.memoLifetimeDefaultMs === undefined
    ) {
      console.warn(
        "[ABR-v6] ⚠️ Bridge belum mendukung memoLifetimeMs per request; ?lifetime= diabaikan bridge.",
      );
    }
    console.log(
      `[ABR-v6] 📜 Kontrak OK: ${m.model_version} (verifikasi ${m.verification ?? "n/a"})`,
    );
  }

  _checkManifest() {
    const goal = this.player_.getConfiguration?.().streaming?.bufferingGoal;
    if (goal != null && goal < CONTRACT.BUFFER_CAP_S) {
      console.warn(
        `[ABR-v6] ⚠️ bufferingGoal=${goal}s, model dilatih dengan cap ${CONTRACT.BUFFER_CAP_S}s.`,
      );
    }
    this.variants_.forEach((v, i) => {
      const actual = (v.video?.bandwidth || v.bandwidth) / 1e6;
      const expected = CONTRACT.BITRATES_MBPS[i];
      if (expected && Math.abs(actual - expected) / expected > 0.25) {
        console.warn(
          `[ABR-v6] ⚠️ Aksi ${i}: manifest ${actual.toFixed(2)} Mbps vs model ${expected} Mbps.`,
        );
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Hasil untuk analisis
  // ---------------------------------------------------------------------------
  getDecisionStats() {
    const log = this.decisionLog_;
    const n = log.length || 1;
    const count = (f) => log.filter(f).length;
    const reuse =
      this.counters_.ndn_hit +
      this.counters_.bridge_hit +
      this.counters_.coalesced;
    const answered = reuse + this.counters_.ai + this.counters_.onnx;
    return {
      runId: this.runId_,
      mode: this.mode_,
      modeLabel: this.mode_.label,
      decisions: log.length,
      counters: { ...this.counters_ },
      reuseRate: answered ? reuse / answered : null, // CHR gabungan client + bridge
      vetoRate: count((d) => d.vetoed) / n,
      clampRate: count((d) => d.clamped) / n,
      panicRate: count((d) => d.panic) / n,
      switches: count((d) => d.executed_idx !== d.prev_idx),
      agreement: this.agreement_.getStats(),
      governor: this.governorMon_.getStats(),
    };
  }

  getDecisionLog() {
    return [...this.decisionLog_];
  }

  getAgreementMonitor() {
    return this.agreement_;
  }

  getGovernorMonitor() {
    return this.governorMon_;
  }

  /** Satu objek berisi semua data run (untuk tombol Export Run). */
  exportRun() {
    return {
      meta: {
        runId: this.runId_,
        exportedAt: new Date().toISOString(),
        // Nama mode = label dropdown ("PPO+G · Server"); mode.key = kode internal (A/B/C/D/AL/BL/R/RG/BB)
        modeLabel: this.mode_.label,
        playerMode: this.options_?.modeKey ?? null,
        mode: this.mode_,
        contract: CONTRACT,
        config: this.cfg_,
        serverModels: this.serverModels_,
        userAgent:
          typeof navigator !== "undefined" ? navigator.userAgent : null,
      },
      stats: this.getDecisionStats(),
      decisions: this.getDecisionLog(),
      agreement: this.agreement_.getRecords(),
    };
  }

  downloadRun(filename = `run_${this.runId_}.json`) {
    if (typeof document === "undefined") return;
    const blob = new Blob([JSON.stringify(this.exportRun(), null, 1)], {
      type: "application/json",
    });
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
