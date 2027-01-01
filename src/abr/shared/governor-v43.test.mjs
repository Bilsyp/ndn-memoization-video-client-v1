// Tes kesetaraan governor V43 (G6/G3/C1) terhadap vektor emas dari ndn-rl. Jalankan: npm run test:governor
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { decideV43, GOV_V43, GOVERNORS_V43 } from "./governor-v43.js";

const here = dirname(fileURLToPath(import.meta.url));
const contract = JSON.parse(
  readFileSync(join(here, "testdata", "governor_v43_final.json"), "utf8"),
);

test("konstanta sama dengan kontrak", () => {
  const c = contract.constants;
  assert.equal(GOV_V43.PREDSTALL_K, c.predstall_k);
  assert.equal(GOV_V43.REQUEST_RTT_S, c.request_rtt_s);
  assert.equal(GOV_V43.EST_FLOOR_MBPS, c.est_floor_mbps);
  assert.equal(GOV_V43.MARGIN_RATIO_MIN, c.margin_ratio_min);
  assert.equal(GOV_V43.MARGIN_RATIO_MAX, c.margin_ratio_max);
  assert.equal(GOV_V43.MARGIN_BUF_LO_S, c.margin_buf_lo_s);
  assert.equal(GOV_V43.MARGIN_BUF_HI_S, c.margin_buf_hi_s);
  assert.deepEqual([...GOVERNORS_V43].sort(), Object.keys(contract.governors).sort());
});

test("semua vektor emas: keluaran JS == Python", () => {
  const bad = [];
  for (const v of contract.vectors) {
    const out = decideV43(v.governor, {
      bufferS: v.buffer_s,
      targetIdx: v.target_idx,
      currentIdx: v.current_idx,
      estMbps: v.est_mbps,
      segDurationS: v.seg_duration_s,
      loads: v.loads,
    });
    if (
      out.executedIdx !== v.expected.executed_idx ||
      out.isVetoed !== v.expected.is_vetoed ||
      out.predstallCapped !== v.expected.predstall_capped
    )
      bad.push({ v, out });
  }
  assert.equal(bad.length, 0, `${bad.length} vektor berbeda, contoh: ${JSON.stringify(bad[0])}`);
  assert.ok(contract.vectors.length >= 150);
});

test("governor tidak dikenal ditolak", () => {
  assert.throws(() => decideV43("g7", {}), /tidak dikenal/);
});
