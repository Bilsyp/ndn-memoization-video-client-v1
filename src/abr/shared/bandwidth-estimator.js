/**
 * shared/bandwidth-estimator.js — EWMA dan throughput (port 1:1 ModelV42.Ewma / BandwidthEstimator).
 */

import { CONTRACT } from "./contract.js";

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
