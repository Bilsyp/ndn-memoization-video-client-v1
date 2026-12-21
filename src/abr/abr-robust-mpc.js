/**
 * abr-robust-mpc.js — Shaka ABR manager RobustMPC (tanpa RL, tanpa bridge, tanpa memo, tanpa governor)
 * =============================================================================
 * Adapter di sekitar inti RobustMPC (./robust-mpc/robust-mpc.js + bandwidth-estimator.js,
 * disalin apa adanya dari folder robustmpc). Bentuk class mengikuti AbrManager Shaka, dipasang lewat
 * `player.configure({ abrFactory })` (lihat media-player.js), seperti abr-rate-based / abr-buffer-based.
 *
 *   segmen VIDEO selesai (Shaka -> segmentDownloaded, sekali per segmen karena plugin NDN tidak lapor progress)
 *        ├─ tinggi video + nomor segmen di-parse dari request.uris ("360/00000005.webm")
 *        ├─ sampel (deltaMs, bytes) -> estimator RobustMPC (harmonic mean 5 / (1 + error maks))
 *        └─ RobustMPC.selectBitrate (horizon 5 segmen, 4^5 rencana) ─► switch
 *
 * Identitas yang dibedakan:
 *   action index RobustMPC = posisi di HEIGHTS [240, 360, 480, 720] (0..3)
 *   Representation ID MPD  = id di manifest (240p=1, 360p=4, 480p=3, 720p=2), TIDAK dipakai.
 * Pemetaan lewat tinggi video; setVariants memeriksa urutan bandwidth = urutan tinggi. Pemilihan
 * representation dan request segmen tetap dikerjakan Shaka + plugin NDN.
 *
 * Beda dari manager RobustMPC aslinya (robust-mpc-abr-manager.js):
 *   - sampel diambil dari segmentDownloaded (bukan onNdnSegmentDownloaded dari bridge)
 *   - ukuran byte yang tidak sama dengan segment_sizes.json TIDAK membuang sampel (estimator butuh
 *     throughput nyata); dihitung di counters.sizeMismatch + warning, supaya tidak macet di asumsi awal
 *   - ada decision log / exportRun dengan format yang sama seperti manager lain
 * Estimator RobustMPC dipakai untuk keputusan; EWMA shared hanya dicatat (shared_est_mbps).
 * CATATAN PENCATATAN: ini RobustMPC versi CLIENT (keputusan dihitung di browser, tanpa bridge/inference server).
 *   lat_total_ms dan lat_inference_ms di decision log sengaja di-hardcode null (belum diukur; tidak ada
 *   latensi inferensi/bridge untuk mode ini). Waktu hitung MPC sendiri belum dicatat. Sama untuk ai_confidence,
 *   ai_margin, shadow_ai_idx, agree (tidak berlaku).
 * Asumsi: video = playlist.mpd (47 segmen, 4 resolusi), 1x, tanpa prefetch paralel video.
 * =============================================================================
 */

import RobustMPC from "./robust-mpc/robust-mpc.js";
import segmentSizes from "./robust-mpc/segment_sizes.json";
import segmentDurations from "./robust-mpc/segment_durations.json";
import { BandwidthEstimator, computeTrend } from "./shared/bandwidth-estimator.js";
import { CONTRACT } from "./shared/contract.js";
import { MemoStatsManager } from "../monitors/MemoStatsManager";
import { LatencyMonitor } from "../monitors/LatencyMonitor";
import { AgreementMonitor } from "../monitors/AgreementMonitor";
import { GovernorMonitor } from "../monitors/GovernorMonitor";

// Urutan action RobustMPC (naik menurut bitrate); sama dengan HEIGHTS di robust-mpc-abr-manager.js
export const HEIGHTS = Object.freeze([240, 360, 480, 720]);

export const ROBUST_MPC_MODE = Object.freeze({
  key: "RMPC",
  label: "RobustMPC",
  governor: "none",
});

const DECISION_LOG_MAX = 5000;
// "<tinggi>/<nomor 8 digit>.webm" (init.webm dan audio tidak cocok -> diabaikan)
const SEGMENT_URI_RE = /\/(\d{3,4})\/(\d{8})\.webm(?:[?#]|$)/;

/** @returns {{height:number, segmentNumber:number}|null} */
export function parseSegmentUri(uri) {
  const m = SEGMENT_URI_RE.exec(uri ?? "");
  if (!m) return null;
  return { height: Number(m[1]), segmentNumber: Number(m[2]) };
}

export default class RobustMpcAbrManager {
  /**
   * @param {shaka.Player} player
   * @param {object} [ndn]  plugin NDN (shakaNDN), opsional: untuk membaca queueWaitMs per segmen
   * @param {object} [options]
   * @param {string} [options.runId]
   * @param {string} [options.modeKey]  key dropdown player (ROBUST_MPC), untuk export
   */
  constructor(player, ndn = null, options = {}) {
    this.player_ = player;
    this.ndn_ = ndn;
    this.options_ = options;
    this.mode_ = {
      ...ROBUST_MPC_MODE,
      route: null,
      policy: "robust-mpc",
      modelVersion: null,
      reuse: false,
      shadow: false,
      inference: null,
      variant: null,
    };
    this.runId_ = options.runId ?? `${Date.now().toString(36)}-${this.mode_.key}`;

    this.mpc_ = new RobustMPC(segmentSizes, segmentDurations);

    // Shaka ABR state
    this.switch_ = null;
    this.enabled_ = false;
    this.variants_ = []; // diindeks per action: variants_[i] = variant bertinggi HEIGHTS[i] (atau undefined)
    this.playbackRate_ = 1;
    this.config_ = null;
    this.mediaElement_ = null;

    // State RobustMPC
    this.nextSegment_ = 1; // nomor file video berikutnya yang akan diminta
    this.currentIdx_ = null; // action index segmen video terakhir yang diunduh
    this.lastDecision_ = null;

    // Estimator shared: hanya untuk log, tidak dipakai keputusan
    this.sharedEstimator_ = new BandwidthEstimator();
    this.tpHistory_ = [];
    this.segIdx_ = 0;

    // Monitor (instance kosong dipertahankan supaya panel ikut ter-reset per run)
    this.memoStats_ = new MemoStatsManager();
    this.latencyMonitor_ = new LatencyMonitor();
    this.agreement_ = new AgreementMonitor();
    this.governorMon_ = new GovernorMonitor(this.mode_.governor);
    this.decisionLog_ = [];
    this.counters_ = { mpc: 0, sizeMismatch: 0, resync: 0, rejected: 0 };

    console.log(
      `[ABR-rmpc] Mode ${this.mode_.key} (${this.mode_.label}) | governor=${this.mode_.governor} | run=${this.runId_}`,
    );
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
  }
  release() {
    this.stop();
    this.agreement_.dispose();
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
    return this.mpc_.estimator.getEstimate(this.mpc_.defaultBps);
  }
  trySuggestStreams() {}
  setMediaElement(mediaElement) {
    this.mediaElement_ = mediaElement;
  }
  setCmsdManager() {}

  /**
   * Pemetaan action -> variant lewat TINGGI video (bukan variant.id). Kalau urutan bandwidth tidak
   * sama dengan urutan tinggi (atau ada resolusi yang hilang), cetak warning keras.
   */
  setVariants(variants) {
    const byHeight = new Map();
    for (const v of variants) {
      const h = v.video?.height;
      if (!HEIGHTS.includes(h)) continue;
      const prev = byHeight.get(h);
      if (!prev || v.bandwidth > prev.bandwidth) byHeight.set(h, v);
    }
    this.variants_ = HEIGHTS.map((h) => byHeight.get(h));

    const present = this.variants_.filter(Boolean);
    if (present.length < HEIGHTS.length) {
      console.warn(
        `[ABR-rmpc] ⚠️ Manifest hanya punya tinggi ${present.map((v) => v.video.height).join(",")}; RobustMPC butuh ${HEIGHTS.join(",")}.`,
      );
    }
    const byBandwidth = [...present]
      .sort((a, b) => a.bandwidth - b.bandwidth)
      .map((v) => v.video.height);
    if (byBandwidth.join() !== present.map((v) => v.video.height).join()) {
      console.warn(
        `[ABR-rmpc] ⚠️ Urutan bandwidth (${byBandwidth.join(",")}) tidak sama dengan urutan tinggi; action index bisa salah.`,
      );
    }
    return true;
  }

  /** Variant untuk keputusan MPC terakhir; sebelum segmen pertama selesai, MPC dipakai dengan estimasi awal. */
  chooseVariant() {
    if (!this.variants_.some(Boolean)) return null;
    if (this.nextSegment_ <= this.mpc_.durations.length && this.currentIdx_ === null) {
      const d = this._plan(this._bufferAhead());
      return this._variantAtOrBelow(d.idx);
    }
    return this._variantAtOrBelow(this.currentIdx_ ?? 0);
  }

  // ---------------------------------------------------------------------------
  // Entry point — tiap segmen selesai diunduh
  // ---------------------------------------------------------------------------
  segmentDownloaded(deltaTimeMs, numBytes, allowSwitch, request, context) {
    const streamType = context?.stream?.type;
    if (streamType && streamType !== "video") return; // hanya segmen video
    const seg = parseSegmentUri(request?.uris?.[0]);
    if (!seg) return; // init.webm, audio, dsb.
    const idx = HEIGHTS.indexOf(seg.height);
    if (idx < 0 || seg.segmentNumber > this.mpc_.durations.length) {
      this.counters_.rejected++;
      return;
    }

    // Seek / segmen terlewat: sinkronkan nomor berikutnya (estimator tetap, throughput jaringan tidak berubah)
    if (seg.segmentNumber !== this.nextSegment_) {
      this.counters_.resync++;
      console.warn(
        `[ABR-rmpc] Segmen ${seg.segmentNumber} bukan yang ditunggu (${this.nextSegment_}); sinkron ulang.`,
      );
      this.nextSegment_ = seg.segmentNumber;
    }

    const expected = this.mpc_.sizes[idx][seg.segmentNumber - 1];
    if (numBytes !== expected) {
      this.counters_.sizeMismatch++;
      if (this.counters_.sizeMismatch === 1 || this.counters_.sizeMismatch % 10 === 0) {
        console.warn(
          `[ABR-rmpc] ⚠️ Ukuran ${seg.height}/${seg.segmentNumber} = ${numBytes} B, segment_sizes.json = ${expected} B. ` +
            `Video bukan file yang sama dengan metadata? (${this.counters_.sizeMismatch}x)`,
        );
      }
    }

    const accepted = this.mpc_.addSample(deltaTimeMs, numBytes);
    this.sharedEstimator_.addSample(deltaTimeMs, numBytes);
    if (deltaTimeMs > 0 && numBytes >= CONTRACT.EWMA_MIN_BYTES) {
      this.tpHistory_.push((numBytes * 8) / 1e6 / (deltaTimeMs / 1000));
      if (this.tpHistory_.length > CONTRACT.TREND_WINDOW) this.tpHistory_.shift();
    }
    if (!accepted) this.counters_.rejected++;

    // Segmen ini sudah diunduh tetapi belum di-append (Shaka memanggil hook ini sebelum append):
    // buffer untuk keputusan berikutnya = buffer sekarang + durasi segmen ini.
    const segDur = this.mpc_.durations[seg.segmentNumber - 1];
    const buffer = this._bufferAhead() + segDur;

    this.currentIdx_ = idx;
    this.nextSegment_ = seg.segmentNumber + 1;
    this.segIdx_++;

    if (allowSwitch === false || !this.enabled_ || this.playbackRate_ !== 1) return;
    if (this.nextSegment_ > this.mpc_.durations.length) return; // video habis
    this._decide(buffer, seg, deltaTimeMs, numBytes);
  }

  _plan(buffer) {
    return this.mpc_.selectBitrate({
      buffer,
      currentIdx: this.currentIdx_,
      nextSegment: Math.min(this.nextSegment_, this.mpc_.durations.length),
    });
  }

  _decide(buffer, seg, deltaMs, numBytes) {
    const d = this._plan(buffer);
    if (!d) return;
    this.lastDecision_ = d;
    this._execute(d, buffer, seg, deltaMs, numBytes);
  }

  _execute(d, buffer, seg, deltaMs, numBytes) {
    const prevIdx = this.currentIdx_ ?? d.idx;
    const chosen = this._variantAtOrBelow(d.idx);
    const execIdx = chosen ? this._idxOf(chosen) : prevIdx;
    this.counters_.mpc++;

    const snap = {
      decisionId: `${this.runId_}:${this.segIdx_}:${Math.round(performance.now())}`,
    };
    const entry = {
      decisionId: snap.decisionId,
      run_id: this.runId_,
      mode: this.mode_.key,
      mode_label: this.mode_.label,
      route: null,
      model_version: null,
      t_ms: Date.now(),
      seg_idx: this.segIdx_,
      source: "mpc",
      memo_name: null,
      obs: null,
      buffer_s: buffer,
      est_mbps: d.bandwidthBps / 1e6,
      volatility: this.sharedEstimator_.volatility(),
      trend: computeTrend(this.tpHistory_),
      prev_idx: prevIdx,
      proposed_idx: d.idx,
      executed_idx: execIdx,
      vetoed: false,
      clamped: execIdx !== d.idx, // Shaka membatasi variant (restriksi), rencana MPC tidak tercapai
      down_clamped: false,
      panic: false,
      violated: { margin: false, buffer: false, trend: false },
      buffer_req: -1.0,
      lat_total_ms: null, // di-hardcode: belum diukur (RobustMPC versi client, tanpa bridge)
      lat_inference_ms: null, // di-hardcode: tidak ada inferensi model
      ai_confidence: null,
      ai_margin: null,
      fallback_reason: null,
      shadow_ai_idx: null,
      agree: null,
      // Khusus RobustMPC
      mpc_plan: d.plan,
      mpc_score: d.score,
      mpc_predicted_stall_s: d.predictedStallSeconds,
      shared_est_mbps: this.sharedEstimator_.getEstimate() / 1e6,
      sample: {
        height: seg.height,
        segment: seg.segmentNumber,
        bytes: numBytes,
        delta_ms: deltaMs,
        queue_wait_ms: this._queueWaitMs(request0(seg)),
        inflight_other: this.ndn_?.getInternals?.()?.active?.size ?? null,
      },
    };
    this.decisionLog_.push(entry);
    if (this.decisionLog_.length > DECISION_LOG_MAX) this.decisionLog_.shift();
    this.governorMon_.record(entry);

    if (execIdx === prevIdx) return;
    if (!chosen || !this.switch_) return;
    console.log(
      `[ABR-rmpc] 🔀 mpc: ${prevIdx}→${execIdx} (${HEIGHTS[execIdx]}p, ${(chosen.bandwidth / 1e6).toFixed(2)} Mbps)` +
        ` | buf ${buffer.toFixed(1)}s | est ${(d.bandwidthBps / 1e6).toFixed(2)} Mbps | plan ${d.plan.join(">")}`,
    );
    this.switch_(
      chosen,
      this.config_?.clearBufferSwitch,
      this.config_?.safeMarginSwitch,
    );
  }

  // ---------------------------------------------------------------------------
  // Helper
  // ---------------------------------------------------------------------------
  /** Variant terdekat yang tidak melebihi target action; kalau tidak ada, yang terendah tersedia. */
  _variantAtOrBelow(target) {
    for (let i = Math.min(target, HEIGHTS.length - 1); i >= 0; i--) {
      if (this.variants_[i]) return this.variants_[i];
    }
    return this.variants_.find(Boolean) ?? null;
  }

  _idxOf(variant) {
    return this.variants_.indexOf(variant);
  }

  _queueWaitMs(uriPart) {
    const stats = this.ndn_?.getInternals?.()?.stats;
    if (!stats || !uriPart) return null;
    for (let i = stats.length - 1; i >= 0; i--) {
      if (stats[i].uri?.endsWith(uriPart)) return stats[i].queueWaitMs ?? null;
    }
    return null;
  }

  // Hanya rentang kontinu yang memuat playhead (sama dengan manager RobustMPC asli)
  _bufferAhead() {
    const v = this.mediaElement_ || this.player_.getMediaElement?.();
    if (!v || !v.buffered) return 0;
    const t = v.currentTime;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= t && t < v.buffered.end(i))
        return Math.max(0, v.buffered.end(i) - t);
    }
    return 0;
  }

  // ---------------------------------------------------------------------------
  // Monitoring / export (bentuk sama dengan abr-ndnv6)
  // ---------------------------------------------------------------------------
  getDecisionStats() {
    const log = this.decisionLog_;
    const n = log.length || 1;
    const count = (f) => log.filter(f).length;
    return {
      runId: this.runId_,
      mode: this.mode_,
      modeLabel: this.mode_.label,
      decisions: log.length,
      counters: { ...this.counters_ },
      reuseRate: null,
      vetoRate: 0,
      clampRate: count((d) => d.clamped) / n,
      panicRate: 0,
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

  exportRun() {
    return {
      meta: {
        runId: this.runId_,
        exportedAt: new Date().toISOString(),
        modeLabel: this.mode_.label,
        playerMode: this.options_?.modeKey ?? null,
        mode: this.mode_,
        contract: CONTRACT,
        config: {
          heights: HEIGHTS,
          bitrates_bps: [400643, 711692, 1395554, 2901659],
          segments: this.mpc_.durations.length,
          default_bps: this.mpc_.defaultBps,
          rebuffer_penalty: this.mpc_.rebufferPenalty,
          switch_penalty: this.mpc_.switchPenalty,
        },
        serverModels: null,
        userAgent:
          typeof navigator !== "undefined" ? navigator.userAgent : null,
      },
      stats: this.getDecisionStats(),
      decisions: this.getDecisionLog(),
      agreement: this.agreement_.getRecords(),
    };
  }
}

// Potongan URI untuk mencocokkan stat plugin: "360/00000005.webm"
function request0(seg) {
  return `${seg.height}/${String(seg.segmentNumber).padStart(8, "0")}.webm`;
}
