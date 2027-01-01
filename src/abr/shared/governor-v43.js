/**
 * shared/governor-v43.js — governor FINAL untuk model V43 (pure): G6, G3, C1.
 * Port 1:1 dari ndn-rl training/v43/governor.py (FINAL_GOVERNORS) + kontrak assets/governor_v43_final.json.
 *
 *   g6  prediksi macet (default aman)     executed = min(target, plafon_predstall)
 *   g3  cek kecepatan (margin aktual)     naik hanya kalau loads[target] <= est * marginRatio(buffer)
 *   c1  gabungan G3 lalu G6               (kandidat untuk jaringan buruk)
 *
 * Tanpa panic, tanpa clamp 1-step, tanpa gerbang buffer/trend. BUKAN pengganti governor V42 (shared/governor.js),
 * yang tidak diubah. Fungsi murni: tidak menyentuh CONTRACT V42 (ladder/durasi V42 berbeda dari V43).
 *
 * `loads[l]` = beban segmen BERIKUTNYA per level dalam Mbps = (byte video + byte audio) * 8 / 1e6 / durasi segmen.
 * Pemanggil (manager V43) yang menghitungnya dari segment_sizes.json / durasi segmen.
 */

export const GOV_V43 = Object.freeze({
  PREDSTALL_K: 1.0,
  REQUEST_RTT_S: 0.08,
  EST_FLOOR_MBPS: 0.1,
  MARGIN_RATIO_MIN: 1.0,
  MARGIN_RATIO_MAX: 1.3,
  MARGIN_BUF_LO_S: 15.0,
  MARGIN_BUF_HI_S: 30.0,
});

export const GOVERNORS_V43 = Object.freeze(["g6", "g3", "c1"]);

export function marginRatioV43(bufferS) {
  let t =
    (bufferS - GOV_V43.MARGIN_BUF_LO_S) /
    (GOV_V43.MARGIN_BUF_HI_S - GOV_V43.MARGIN_BUF_LO_S);
  t = Math.min(Math.max(t, 0.0), 1.0);
  return (
    GOV_V43.MARGIN_RATIO_MIN +
    t * (GOV_V43.MARGIN_RATIO_MAX - GOV_V43.MARGIN_RATIO_MIN)
  );
}

export function predictedDownloadS(megabits, estMbps) {
  return (
    megabits / Math.max(estMbps, GOV_V43.EST_FLOOR_MBPS) + GOV_V43.REQUEST_RTT_S
  );
}

/** Level tertinggi (>=1) yang waktu unduh prediksinya x K masih <= buffer; kalau tidak ada, 0. */
export function predstallCeiling(
  bufferS,
  estMbps,
  segDurationS,
  loads,
  k = GOV_V43.PREDSTALL_K,
) {
  for (let level = loads.length - 1; level >= 1; level--) {
    if (predictedDownloadS(loads[level] * segDurationS, estMbps) * k <= bufferS)
      return level;
  }
  return 0;
}

/**
 * @param {"g6"|"g3"|"c1"} name
 * @param {{bufferS:number,targetIdx:number,currentIdx:number,estMbps:number,segDurationS:number,loads:number[]}} s
 * @returns {{executedIdx:number,isVetoed:boolean,predstallCapped:boolean}}
 */
export function decideV43(name, s) {
  if (!GOVERNORS_V43.includes(name))
    throw new Error(`governor V43 tidak dikenal: ${name}`);
  const { bufferS, targetIdx, currentIdx, estMbps, segDurationS, loads } = s;
  let executed = targetIdx;
  let isVetoed = false;

  if ((name === "g3" || name === "c1") && targetIdx > currentIdx) {
    if (loads[targetIdx] > estMbps * marginRatioV43(bufferS)) {
      executed = currentIdx;
      isVetoed = true;
    }
  }

  let predstallCapped = false;
  if (name === "g6" || name === "c1") {
    const ceiling = predstallCeiling(bufferS, estMbps, segDurationS, loads);
    if (executed > ceiling) {
      executed = ceiling;
      predstallCapped = true;
    }
  }
  return { executedIdx: executed, isVetoed, predstallCapped };
}
