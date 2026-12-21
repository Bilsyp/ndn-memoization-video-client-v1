/**
 * shared/contract.js — konstanta eksperimen (kontrak sim <-> JS).
 * Dipakai bersama oleh abr-ndnv6, abr-rate-based, abr-buffer-based, governor, estimator, onnx-policy.
 */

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
  RATE_BASED_FACTOR: 0.9, // dipakai abr-rate-based.js: bitrate <= 0.9 × estimasi
  BBA_RESERVOIR_S: 5.0, // dipakai abr-buffer-based.js: buffer <= 5 s -> bitrate terendah
  BBA_CUSHION_S: 15.0, // dipakai abr-buffer-based.js: buffer >= 5 + 15 s -> bitrate tertinggi, linear di antaranya

  OBS_ORDER: [
    "bufferNorm",
    "tpNorm",
    "lastBrNorm",
    "safetyNorm",
    "volatility",
    "trendNorm",
  ],
});
