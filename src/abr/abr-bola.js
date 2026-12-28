/**
 * BOLA-BASIC (adaptasi scheduler Shaka) — ABR manager untuk NDN video client.
 *
 * Formula acuan: Spiteri et al., BOLA (INFOCOM 2016), Eq. 9:
 * https://arxiv.org/abs/1601.06748
 *
 * Utility log dan nominal video bitrate (bukan bandwidth gabungan video+audio).
 * BOLA tidak menggunakan throughput, RL, governor, bridge atau memo.
 *
 * Dua varian (dua key mode di dropdown):
 *   BOLA      gp diturunkan seperti BolaRule.js dash.js: bitrate terendah dipilih pada buffer
 *             minBufferS (10 dtk), tertinggi pada bufferTargetS (30 dtk)
 *             -> gp = u_max / (target/min - 1) ~ 0.99, Vp = target / (u_max + gp) ~ 10.1
 *   BOLA_GP5  gp tetap 5 (Vp ~ 4.30): lebih konservatif, titik pindah menumpuk di 18-24 dtk
 * Vp = target / (u_max + gp) untuk keduanya, jadi ambang WAIT bitrate tertinggi selalu = bufferTargetS.
 * Beda dari dash.js: tidak ada placeholder buffer, penjaga osilasi, startup berbasis throughput,
 * atau abandon request (ini BOLA-BASIC).
 * WAIT merupakan rekomendasi: scheduler Shaka tetap mengontrol permintaan
 * berdasarkan streaming.bufferingGoal. AbrManager tidak dapat memblokir request.
 */

import { CONTRACT } from "./shared/contract.js";
import { BandwidthEstimator, computeTrend } from "./shared/bandwidth-estimator.js";
import segmentDurations from "./robust-mpc/segment_durations.json";
import { MemoStatsManager } from "../monitors/MemoStatsManager";
import { LatencyMonitor } from "../monitors/LatencyMonitor";
import { AgreementMonitor } from "../monitors/AgreementMonitor";
import { GovernorMonitor } from "../monitors/GovernorMonitor";

export const HEIGHTS = Object.freeze([240, 360, 480, 720]);
export const BITRATES_BPS = Object.freeze([400643, 711692, 1395554, 2901659]);
// gp: null -> diturunkan dari minBufferS (gaya dash.js); angka -> gp tetap.
export const BOLA_CONFIG = Object.freeze({ bufferTargetS: 30, minBufferS: 10, gp: null });
export const BOLA_GP5_CONFIG = Object.freeze({ bufferTargetS: 30, minBufferS: 10, gp: 5 });
const BOLA_MODE_BASE = {
  governor: "none", policy: "bola-basic", route: null, modelVersion: null,
  reuse: false, shadow: false, inference: null, variant: null,
};
export const BOLA_MODE = Object.freeze({ ...BOLA_MODE_BASE, key: "BOLA", label: "BOLA-BASIC" });
export const BOLA_GP5_MODE = Object.freeze({ ...BOLA_MODE_BASE, key: "BOLA_GP5", label: "BOLA-BASIC (gp=5)" });

const EPS = 1e-9;
const LOG_MAX = 5000;
const URI_RE = /\/(\d{3,4})\/(\d{8})\.webm(?:[?#]|$)/;
const BITRATES_MBPS = BITRATES_BPS.map(b => b / 1e6);
const UTILITIES = BITRATES_BPS.map(b => Math.log(b / BITRATES_BPS[0]));

// Timeline video yang sama dengan RobustMPC. Dipakai untuk memperkirakan
// buffered range setelah append; bukan untuk menghitung utility/score.
const END_S = segmentDurations.reduce((ends, duration) => {
  ends.push(ends[ends.length - 1] + duration);
  return ends;
}, [0]);

export function parseSegmentUri(uri) {
  const m = URI_RE.exec(uri ?? "");
  return m ? { height: Number(m[1]), number: Number(m[2]) } : null;
}

/**
 * gp dan Vp (satuan detik buffer). gp eksplisit dipakai apa adanya; kalau tidak, gp diturunkan
 * seperti dash.js (_calculateBolaParameters) dengan utilitas mulai dari 0:
 *   gp = u_max / (bufferTargetS / minBufferS - 1)
 * Vp = bufferTargetS / (u_max + gp); untuk gp turunan ini sama dengan minBufferS / gp (rumus dash.js).
 */
export function bolaParams({
  bufferTargetS = BOLA_CONFIG.bufferTargetS, minBufferS = BOLA_CONFIG.minBufferS, gp = null,
} = {}) {
  const uMax = UTILITIES.at(-1);
  if (gp === null || gp === undefined) {
    if (!Number.isFinite(minBufferS) || minBufferS <= 0 || minBufferS >= bufferTargetS) {
      throw new RangeError("minBufferS harus 0 < minBufferS < bufferTargetS");
    }
    gp = uMax / (bufferTargetS / minBufferS - 1);
  }
  return { gp, vp: bufferTargetS / (uMax + gp) };
}

/**
 * Core murni BOLA. Empat skor dihitung dengan nominal bitrate dalam Mbps;
 * untuk durasi yang sama, pembagi ini proporsional terhadap ukuran chunk.
 * idx = kandidat terbaik, bahkan bila WAIT (fallback bagi scheduler Shaka).
 * Pada skor seri, pilih indeks lebih kecil secara deterministik.
 */
export function bolaDecision(bufferS, {
  bufferTargetS = BOLA_CONFIG.bufferTargetS, minBufferS = BOLA_CONFIG.minBufferS,
  gp: gpOpt = BOLA_CONFIG.gp, available = [true, true, true, true],
} = {}) {
  if (!Number.isFinite(bufferS) || bufferS < 0 ||
      !Number.isFinite(bufferTargetS) || bufferTargetS <= 0 ||
      (gpOpt !== null && !(Number.isFinite(gpOpt) && gpOpt > 0))) {
    throw new RangeError("Invalid BOLA configuration/buffer");
  }
  // Kalibrasi threshold WAIT maksimum pada target buffer yang dipilih.
  const { gp, vp } = bolaParams({ bufferTargetS, minBufferS, gp: gpOpt });
  const scores = UTILITIES.map((u, i) =>
    (vp * (u + gp) - bufferS) / BITRATES_MBPS[i]);
  let idx = null, highestAvailable = null;
  for (let i = 0; i < scores.length; i++) {
    if (!available[i]) continue;
    highestAvailable = i;
    if (idx === null || scores[i] > scores[idx] + EPS) idx = i;
  }
  if (idx === null) return null;
  return {
    idx, scores, vp, gp,
    wait: scores[idx] <= EPS,
    bestScore: scores[idx],
    // Jika varian tertinggi tidak tersedia, ambang WAIT bisa lebih rendah.
    waitThresholdS: vp * (UTILITIES[highestAvailable] + gp),
  };
}

export default class BolaAbrManager {
  constructor(player, ndn = null, options = {}) {
    this.player_ = player;
    this.ndn_ = ndn;
    this.options_ = options;
    const fixedGp = options.gp !== undefined && options.gp !== null;
    this.mode_ = { ...(fixedGp ? BOLA_GP5_MODE : BOLA_MODE) };
    this.runId_ = options.runId ?? `${Date.now().toString(36)}-${this.mode_.key}`;
    this.bolaConfig_ = {
      bufferTargetS: options.bufferTargetS ?? BOLA_CONFIG.bufferTargetS,
      minBufferS: options.minBufferS ?? BOLA_CONFIG.minBufferS,
      gp: fixedGp ? options.gp : null,
    };
    // Validasi konfigurasi saat dibuat, bukan saat playback berjalan.
    bolaDecision(0, this.bolaConfig_);
    const goal = player?.getConfiguration?.()?.streaming?.bufferingGoal;
    if (Number.isFinite(goal) && goal < this.bolaConfig_.bufferTargetS) {
      console.warn(`[ABR-bola] bufferingGoal=${goal}s < bufferTargetS=${this.bolaConfig_.bufferTargetS}s; ` +
        "BOLA tidak pernah mencapai bitrate tertinggi karena Shaka berhenti mengunduh lebih dulu.");
    }

    this.switch_ = null;
    this.enabled_ = false;
    this.variants_ = [];
    this.selectedIdx_ = null; // kualitas diminta, belum tentu sudah diunduh
    this.downloadedIdx_ = null;
    this.playbackRate_ = 1;
    this.mediaElement_ = null;
    this.config_ = null;
    this.lastSegment_ = null;
    this.segIdx_ = 0;
    this.decisionLog_ = [];
    this.counters_ = { bola: 0, waitRecommended: 0, resync: 0, rejected: 0 };

    // EWMA hanya untuk telemetry dan interface Shaka, bukan input BOLA.
    this.estimator_ = new BandwidthEstimator();
    this.tpHistory_ = [];
    this.memoStats_ = new MemoStatsManager();
    this.latencyMonitor_ = new LatencyMonitor();
    this.agreement_ = new AgreementMonitor();
    this.governorMon_ = new GovernorMonitor("none");
  }

  // ----------------------- Shaka AbrManager interface -----------------------
  init(switchCallback) { this.switch_ = switchCallback; }
  enable() { this.enabled_ = true; }
  disable() { this.enabled_ = false; }
  stop() {
    this.disable();
    this.switch_ = null;
    this.variants_ = [];
    this.selectedIdx_ = null;
    this.downloadedIdx_ = null;
    this.lastSegment_ = null;
  }
  release() { this.stop(); this.agreement_.dispose(); }
  configure(config) { this.config_ = config; }
  playbackRateChanged(rate) { this.playbackRate_ = rate; }
  setMediaElement(element) { this.mediaElement_ = element; }
  setCmsdManager() {}
  trySuggestStreams() {}
  getBandwidthEstimate() { return this.estimator_.getEstimate(); }

  setVariants(variants) {
    const byHeight = new Map();
    for (const variant of variants) {
      const h = variant.video?.height;
      if (!HEIGHTS.includes(h)) continue;
      if (!byHeight.has(h) || variant.bandwidth > byHeight.get(h).bandwidth) {
        byHeight.set(h, variant);
      }
    }
    this.variants_ = HEIGHTS.map(h => byHeight.get(h));
    if (!this.variants_[this.selectedIdx_]) this.selectedIdx_ = null;
    if (byHeight.size !== HEIGHTS.length) {
      console.warn("[ABR-bola] Missing expected video representations", [...byHeight.keys()]);
    }
    return true;
  }

  chooseVariant() {
    // Untuk startup, keputusan dari buffer aktual (biasanya 0 -> 240p).
    // Sesudahnya kembalikan pilihan terakhir agar konsisten dengan switch().
    if (this.variants_[this.selectedIdx_]) return this.variants_[this.selectedIdx_];
    const d = this._plan(this._bufferSnapshot().ahead);
    this.selectedIdx_ = d?.idx ?? null;
    return this.variants_[this.selectedIdx_] ?? null;
  }

  // ----------------------- Hook segmen selesai -----------------------------
  segmentDownloaded(deltaMs, numBytes, allowSwitch, request, context) {
    if (context?.stream?.type && context.stream.type !== "video") return;
    const uri = request?.uris?.[0];
    const segment = parseSegmentUri(uri);
    if (!segment) return; // audio, init.webm dan manifest tidak dihitung.
    const idx = HEIGHTS.indexOf(segment.height);
    if (idx < 0 || segment.number < 1 || segment.number >= END_S.length) {
      this.counters_.rejected++;
      return;
    }

    if (this.lastSegment_ !== null && segment.number !== this.lastSegment_ + 1) {
      this.counters_.resync++; // seek, redownload atau request out-of-order.
    }
    this.lastSegment_ = segment.number;
    this.downloadedIdx_ = idx;
    if (this.selectedIdx_ === null) this.selectedIdx_ = idx;
    this.segIdx_++;

    if (Number.isFinite(deltaMs) && deltaMs > 0 &&
        Number.isFinite(numBytes) && numBytes > 0) {
      this.estimator_.addSample(deltaMs, numBytes);
      if (numBytes >= CONTRACT.EWMA_MIN_BYTES) {
        this.tpHistory_.push(numBytes * 8 / deltaMs / 1000);
        if (this.tpHistory_.length > CONTRACT.TREND_WINDOW) this.tpHistory_.shift();
      }
    }
    if (!this.enabled_ || allowSwitch === false || !this.switch_ ||
        this.playbackRate_ !== 1 || segment.number === END_S.length - 1) return;

    this._decide(segment, deltaMs, numBytes, uri);
  }

  _plan(bufferS) {
    return bolaDecision(bufferS, {
      ...this.bolaConfig_,
      available: HEIGHTS.map((_, i) => Boolean(this.variants_[i])),
    });
  }

  _bufferSnapshot() {
    const v = this.mediaElement_ || this.player_?.getMediaElement?.();
    if (!v?.buffered || !Number.isFinite(v.currentTime)) {
      return { currentTime: 0, ahead: 0, end: 0 };
    }
    const t = v.currentTime;
    for (let i = 0; i < v.buffered.length; i++) {
      const start = v.buffered.start(i), end = v.buffered.end(i);
      if (start <= t + 0.05 && end >= t) {
        return { currentTime: t, ahead: Math.max(0, end - t), end };
      }
    }
    return { currentTime: t, ahead: 0, end: t };
  }

  _projectBuffer(snapshot, segment) {
    // Hook sebelum append (seperti adapter RobustMPC).
    // Proyeksikan hanya segmen yang menyambung ke buffered range.
    // max(end, segEnd) mencegah double count saat segment di-download ulang.
    const start = END_S[segment.number - 1], end = END_S[segment.number];
    if (start > snapshot.end + 0.1 || end <= snapshot.currentTime) return snapshot.ahead;
    return Math.max(snapshot.ahead, end - snapshot.currentTime);
  }

  _decide(segment, deltaMs, numBytes, uri) {
    const t0 = performance.now();
    const snapshot = this._bufferSnapshot();
    const buffer = this._projectBuffer(snapshot, segment);
    const tCore = performance.now();
    const d = this._plan(buffer);
    const coreMs = performance.now() - tCore;
    if (!d) return;

    const prevIdx = this.selectedIdx_ ?? this.downloadedIdx_;
    const chosen = this.variants_[d.idx];
    const totalMs = performance.now() - t0;
    if (!chosen) return;

    this.counters_.bola++;
    if (d.wait) this.counters_.waitRecommended++;
    // WAIT tidak bisa mengontrol scheduler lewat interface AbrManager.
    // Pilih kandidat terbaik untuk request berikutnya; Shaka mengatur kapan
    // request dilakukan. Jangan anggap WAIT telah benar-benar dieksekusi.
    const execIdx = d.idx;
    const stats = this.ndn_?.getInternals?.()?.stats;
    const transfer = Array.isArray(stats)
      ? [...stats].reverse().find(x => x.uri === uri) : null;
    const entry = {
      decisionId: `${this.runId_}:${this.segIdx_}:${Math.round(performance.now())}`,
      run_id: this.runId_, mode: this.mode_.key, mode_label: this.mode_.label,
      route: null, model_version: null, t_ms: Date.now(), seg_idx: this.segIdx_,
      source: "bola", memo_name: null, obs: null,
      buffer_s: buffer, buffer_actual_s: snapshot.ahead,
      est_mbps: this.estimator_.getEstimate() / 1e6,
      volatility: this.estimator_.volatility(), trend: computeTrend(this.tpHistory_),
      prev_idx: prevIdx, proposed_idx: d.idx, executed_idx: execIdx,
      downloaded_idx: this.downloadedIdx_,
      vetoed: false, clamped: false, down_clamped: false, panic: false,
      violated: { margin: false, buffer: false, trend: false }, buffer_req: -1,
      lat_total_ms: totalMs, lat_inference_ms: null,
      ai_confidence: null, ai_margin: null, fallback_reason: null,
      shadow_ai_idx: null, agree: null,
      bola_scores: d.scores, bola_best_score: d.bestScore,
      bola_vp: d.vp, bola_gp: d.gp, bola_compute_ms: coreMs,
      bola_wait_recommended: d.wait, bola_wait_enforced: false,
      bola_wait_threshold_s: d.waitThresholdS,
      sample: {
        height: segment.height, segment: segment.number, bytes: numBytes,
        delta_ms: deltaMs, queue_wait_ms: transfer?.queueWaitMs ?? null,
        inflight_other: this.ndn_?.getInternals?.()?.active?.size ?? null,
      },
    };
    // executed_idx berarti kualitas yang diminta ABR, bukan bukti segmen
    // berikutnya benar-benar beresolusi tersebut (lihat sample/downloaded_idx).
    this.selectedIdx_ = execIdx;
    this.decisionLog_.push(entry);
    if (this.decisionLog_.length > LOG_MAX) this.decisionLog_.shift();
    this.latencyMonitor_.record("BOLA", totalMs); // tidak dicampur ke kategori AI
    this.governorMon_.record(entry);

    if (execIdx !== prevIdx) {
      console.log(`[ABR-bola] ${prevIdx}→${execIdx} (${HEIGHTS[execIdx]}p) | buffer ${buffer.toFixed(2)}s`);
      this.switch_(chosen, this.config_?.clearBufferSwitch, this.config_?.safeMarginSwitch);
    }
  }

  getDecisionLog() { return [...this.decisionLog_]; }
  getAgreementMonitor() { return this.agreement_; }
  getGovernorMonitor() { return this.governorMon_; }
  getDecisionStats() {
    const log = this.decisionLog_;
    return {
      runId: this.runId_, mode: this.mode_, modeLabel: this.mode_.label,
      decisions: log.length, counters: { ...this.counters_ },
      reuseRate: null, vetoRate: 0, clampRate: 0, panicRate: 0,
      switches: log.filter(d => d.executed_idx !== d.prev_idx).length,
      agreement: this.agreement_.getStats(), governor: this.governorMon_.getStats(),
    };
  }
  exportRun() {
    return {
      meta: {
        runId: this.runId_, exportedAt: new Date().toISOString(),
        modeLabel: this.mode_.label, playerMode: this.options_.modeKey ?? this.mode_.key,
        mode: this.mode_, contract: CONTRACT,
        config: {
          heights: HEIGHTS, bitrates_bps: BITRATES_BPS, utilities: UTILITIES,
          segments: segmentDurations.length, ...this.bolaConfig_,
          ...bolaParams(this.bolaConfig_),
          scheduler: "shaka-buffering-goal", explicitWait: false,
          segment_size_model: "nominal-bitrate", bufferProjection: "pre-append-contiguous-video",
        },
        serverModels: null,
        userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,
      },
      stats: this.getDecisionStats(), decisions: this.getDecisionLog(),
      agreement: this.agreement_.getRecords(),
    };
  }
}
