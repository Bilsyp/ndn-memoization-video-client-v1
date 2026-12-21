/**
 * shared/governor.js — safety mechanism: governor V41c + mode panic/none (port 1:1 ModelV42.governor / apply_gov_mode).
 */

import { CONTRACT } from "./contract.js";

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
