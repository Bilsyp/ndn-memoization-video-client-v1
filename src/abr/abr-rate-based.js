/**
 * abr-rate-based.js — Shaka ABR manager rate-based (tanpa RL, tanpa bridge, tanpa memo)
 * =============================================================================
 * Dipisah dari abr-ndnv6.js. Bentuk class mengikuti AbrManager bawaan Shaka
 * (SimpleAbrManager): init / stop / release / enable / disable / segmentDownloaded /
 * chooseVariant / setVariants / getBandwidthEstimate / configure / ... , dan dipasang lewat
 * `player.configure({ abrFactory })` (lihat media-player.js).
 *
 *   segmen VIDEO selesai
 *        ├─ update estimator EWMA + riwayat throughput               (identik ModelV42)
 *        ├─ usulan = bitrate tertinggi <= RATE_BASED_FACTOR × estimasi (ModelV42.rate_based_policy)
 *        └─ governor V41c (withGovernor) atau usulan apa adanya ─► switch
 *
 *   Rate     withGovernor=false  (= sim rate@nogov)
 *   Rate+G   withGovernor=true   (= sim rate@gov; panic + governor penuh)
 *
 * Tangga bitrate, estimator, dan governor DIPAKAI ULANG dari ./shared/ (CONTRACT, BandwidthEstimator,
 * applyGovMode, ...); rateBasedProposal() didefinisikan di file ini supaya konstanta tetap satu sumber dan identik dengan ModelV42.py.
 * Satu keputusan per segmen video. Format export JSON sama dengan abr-ndnv6.
 * =============================================================================
 */

import { CONTRACT } from "./shared/contract.js";
import { BandwidthEstimator, computeTrend } from "./shared/bandwidth-estimator.js";
import { applyGovMode } from "./shared/governor.js";
import { MemoStatsManager } from "../monitors/MemoStatsManager";
import { LatencyMonitor } from "../monitors/LatencyMonitor";
import { AgreementMonitor } from "../monitors/AgreementMonitor";
import { GovernorMonitor } from "../monitors/GovernorMonitor";

export const RATE_MODES = Object.freeze({
  R: { key: "R", label: "Rate-Based", governor: "none" },
  RG: { key: "RG", label: "Rate-Based + Governor", governor: "full" },
});

// =============================================================================
// PENGUSUL — port 1:1 ModelV42.rate_based_policy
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

const DECISION_LOG_MAX = 5000;

export default class RateBasedAbrManager {
  /**
   * @param {shaka.Player} player
   * @param {object} [options]
   * @param {boolean} [options.withGovernor]  true = Rate+G
   * @param {string}  [options.runId]
   * @param {string}  [options.modeKey]       key dropdown player (RATE | RATE_GOV), untuk export
   */
  constructor(player, options = {}) {
    this.player_ = player;
    this.options_ = options;
    this.mode_ = {
      ...(options.withGovernor ? RATE_MODES.RG : RATE_MODES.R),
      route: null,
      policy: "rate",
      modelVersion: null,
      reuse: false,
      shadow: false,
      inference: null,
      variant: null,
    };
    this.runId_ = options.runId ?? `${Date.now().toString(36)}-${this.mode_.key}`;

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

    // Monitor (instance kosong dipertahankan supaya panel ikut ter-reset per run)
    this.memoStats_ = new MemoStatsManager();
    this.latencyMonitor_ = new LatencyMonitor();
    this.agreement_ = new AgreementMonitor();
    this.governorMon_ = new GovernorMonitor(this.mode_.governor);
    this.decisionLog_ = [];
    this.counters_ = { rate: 0, panic: 0 };

    console.log(
      `[ABR-rate] Mode ${this.mode_.key} (${this.mode_.label}) | governor=${this.mode_.governor} | run=${this.runId_}`,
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
        `[ABR-rate] ⚠️ Manifest hanya punya ${sorted.length} variant, tangga kontrak butuh ${n}.`,
      );
    }
    this.currentIdx_ = Math.min(
      this.currentIdx_,
      Math.max(this.variants_.length - 1, 0),
    );
    return true;
  }

  chooseVariant() {
    return this.variants_[this.currentIdx_] ?? this.variants_[0] ?? null;
  }

  // ---------------------------------------------------------------------------
  // Entry point — tiap segmen selesai diunduh
  // ---------------------------------------------------------------------------
  segmentDownloaded(deltaTimeMs, numBytes, allowSwitch, request, context) {
    const streamType = context?.stream?.type;
    if (streamType && streamType !== "video") return; // hanya segmen video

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

  _decide() {
    const snap = this._snapshot();
    const withGov = this.mode_.governor !== "none";
    if (withGov && snap.bufferS <= CONTRACT.PANIC_THRESHOLD_S) {
      this._execute(0, "panic", snap);
      return;
    }
    this._execute(rateBasedProposal(snap.estMbps), "rate", snap);
  }

  _execute(proposedIdx, source, snap) {
    const target = Math.max(
      0,
      Math.min(Number(proposedIdx) | 0, this.variants_.length - 1),
    );
    const prevIdx = this.currentIdx_;
    const g =
      source === "panic"
        ? {
            executedIdx: 0,
            isVetoed: false,
            clamped: false,
            downClamped: false,
            violated: { margin: false, buffer: false, trend: false },
            panic: true,
            bufferReq: -1.0,
          }
        : applyGovMode(
            this.mode_.governor,
            snap.bufferS,
            target,
            prevIdx,
            snap.estMbps,
            snap.volatility,
            snap.trend,
          );
    const execIdx = Math.min(g.executedIdx, this.variants_.length - 1);

    this.counters_[source]++;
    const entry = {
      decisionId: snap.decisionId,
      run_id: this.runId_,
      mode: this.mode_.key,
      mode_label: this.mode_.label,
      route: null,
      model_version: null,
      t_ms: Date.now(),
      seg_idx: snap.segIdx,
      source,
      memo_name: null,
      obs: snap.obs,
      buffer_s: snap.bufferS,
      est_mbps: snap.estMbps,
      volatility: snap.volatility,
      trend: snap.trend,
      prev_idx: prevIdx,
      proposed_idx: target,
      executed_idx: execIdx,
      vetoed: g.isVetoed && !g.panic,
      clamped: g.clamped,
      down_clamped: g.downClamped,
      panic: !!g.panic,
      violated: g.violated,
      buffer_req: g.bufferReq,
      lat_total_ms: null,
      lat_inference_ms: null,
      ai_confidence: null,
      ai_margin: null,
      fallback_reason: null,
      shadow_ai_idx: null,
      agree: null,
    };
    this.decisionLog_.push(entry);
    if (this.decisionLog_.length > DECISION_LOG_MAX) this.decisionLog_.shift();
    this.governorMon_.record(entry);

    if (entry.vetoed) {
      const why = Object.keys(g.violated)
        .filter((k) => g.violated[k])
        .join(",");
      console.log(`[ABR-rate] 🛡️ Veto: ${prevIdx}→${target} (${why})`);
    }

    if (execIdx === prevIdx) return;
    const chosen = this.variants_[execIdx];
    if (!chosen || !this.switch_) return;

    this.currentIdx_ = execIdx;
    console.log(
      `[ABR-rate] 🔀 ${source}: ${prevIdx}→${execIdx} (${(chosen.bandwidth / 1e6).toFixed(2)} Mbps)` +
        ` | buf ${snap.bufferS.toFixed(1)}s | est ${snap.estMbps.toFixed(2)} Mbps`,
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
    return {
      bufferS: this._getBufferAhead(),
      estMbps: this.estimator_.getEstimate() / 1e6,
      volatility: this.estimator_.volatility(),
      trend: computeTrend(this.tpHistory_),
      obs: null, // rate-based tidak memakai observasi model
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

  exportRun() {
    return {
      meta: {
        runId: this.runId_,
        exportedAt: new Date().toISOString(),
        modeLabel: this.mode_.label,
        playerMode: this.options_?.modeKey ?? null,
        mode: this.mode_,
        contract: CONTRACT,
        config: null,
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
