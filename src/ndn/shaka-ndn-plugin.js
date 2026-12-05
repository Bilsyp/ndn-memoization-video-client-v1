/**
 * shaka-ndn-plugin.js — scheme plugin `ndn:` untuk Shaka Player
 *
 * Perubahan:
 *  - W11: import build Shaka yang SAMA dengan player (shaka-player.ui). Dua build = dua class
 *         shaka.util.Error berbeda, sehingga error dari plugin tidak dikenali player.
 *  - Abort: dulu handleError MENGEMBALIKAN AbortableOperation dari dalam promise (salah tipe).
 *           Sekarang melempar shaka.util.Error OPERATION_ABORTED seperti plugin HTTP Shaka.
 *  - W7: timeMs = metadata (RDR) + fetch segmented, sama seperti sim yang memasukkan RTT request
 *        ke waktu unduh. Waktu tunggu di antrean PQueue TIDAK dihitung (bukan waktu jaringan).
 *  - Statistik per request (ring buffer) untuk analisis transport: bytes, metaMs, fetchMs,
 *    queueWaitMs, throughput. Lihat getInternals().stats / getTransportStats().
 *  - reset() dipanggil media-player di awal tiap run NDN, supaya RTT estimator & CWND TcpCubic
 *    tidak membawa state dari run sebelumnya (perbandingan antar mode adil).
 */
import { FileMetadata } from "@ndn/fileserver";
import { FwHint, Name } from "@ndn/packet";
import { retrieveMetadata } from "@ndn/rdr";
import { fetch, RttEstimator, TcpCubic } from "@ndn/segmented-object";
import hirestime from "hirestime";
import PQueue from "p-queue";
import shaka from "shaka-player/dist/shaka-player.ui";
import { videoFetchConfig } from "../config/settings";

const STATS_MAX = 2000;

/** @type {Array<[Name, FwHint]>} */
const fwHints = [];

/**
 * Update forwarding hint mapping.
 * @param {Record<string, string> | undefined} m
 */
export function updateFwHints(m = {}) {
  fwHints.splice(0);
  for (const [prefix, fh] of Object.entries(m)) {
    fwHints.push([new Name(prefix), new FwHint(fh)]);
  }
  fwHints.sort((a, b) => b[0].length - a[0].length);
}

/**
 * @param {Name} name
 * @returns {import("@ndn/packet").Interest.ModifyFields | undefined}
 */
function findFwHint(name) {
  for (const [prefix, fwHint] of fwHints) {
    if (prefix.isPrefixOf(name)) return { fwHint };
  }
  return undefined;
}

const getNow = hirestime();

const REQUEST_TYPE_NAME = {
  0: "MANIFEST",
  1: "SEGMENT",
  2: "LICENSE",
  3: "APP",
  4: "TIMING",
  5: "SERVER_CERTIFICATE",
  6: "KEY",
  7: "ADS",
  8: "CONTENT_STEERING",
  9: "CMCD",
};

class VideoFetcher {
  constructor() {
    // Dibaca dari panel Configuration tiap reset() (awal run): concurrency, retxLimit,
    // lifetimeAfterRto, mustBeFresh. Default = nilai lama (4, 4, 1000 ms, mati).
    this.opts = videoFetchConfig();
    this.queue = new PQueue({ concurrency: this.opts.concurrency });
    this.rtte = new RttEstimator({ maxRto: 10000 });
    this.ca = new TcpCubic({ c: 0.1 });
    this.stats = []; // ring buffer per request
    /** @type {Set<FileFetcher>} request yang masih berjalan / antre (untuk abortAll) */
    this.active = new Set();
    this.createdAt = Date.now();
  }

  pushStat(entry) {
    this.stats.push(entry);
    if (this.stats.length > STATS_MAX) this.stats.shift();
  }
}

class FileFetcher {
  /**
   * @param {VideoFetcher} vf
   * @param {string} uri
   * @param {number} requestType
   */
  constructor(vf, uri, requestType) {
    this.vf = vf;
    this.uri = uri;
    this.requestType = requestType;
    this.name = new Name(uri.replace(/^ndn:/, ""));
    this.abort = new AbortController();
  }

  async retrieve(queueWaitMs) {
    const modifyInterest = findFwHint(this.name);
    const { signal } = this.abort;
    const { mustBeFresh, lifetimeAfterRto, retxLimit } = this.vf.opts;
    // Metadata (RDR) selalu MustBeFresh menurut protokolnya; opsi ini hanya untuk segmen.
    const segModify = mustBeFresh ? { ...(modifyInterest ?? {}), mustBeFresh: true } : modifyInterest;

    const t0 = getNow();
    const metadata = await retrieveMetadata(this.name, FileMetadata, {
      retx: 10,
      modifyInterest,
      signal,
    });
    const t1 = getNow();

    const payload = await fetch(metadata.name, {
      rtte: this.vf.rtte,
      ca: this.vf.ca,
      retxLimit,
      lifetimeAfterRto,
      estimatedFinalSegNum: metadata.lastSeg,
      modifyInterest: segModify,
      signal,
    });
    const t2 = getNow();

    // Waktu jaringan total (metadata + payload), konsisten dengan sim (RTT request ikut dihitung)
    const timeMs = t2 - t0;

    this.vf.pushStat({
      t: Date.now(),
      uri: this.uri,
      type: REQUEST_TYPE_NAME[this.requestType] ?? String(this.requestType),
      bytes: payload.byteLength,
      queueWaitMs: queueWaitMs,
      metaMs: t1 - t0,
      fetchMs: t2 - t1,
      totalMs: timeMs,
      mbps:
        timeMs > 0 ? (payload.byteLength * 8) / 1e6 / (timeMs / 1000) : null,
      cwnd: this.vf.ca.cwnd,
      srttMs: this.vf.rtte.sRtt,
    });

    return {
      uri: this.uri,
      originalUri: this.uri,
      data: payload,
      headers: {},
      status: 200,
      timeMs,
      fromCache: false,
    };
  }

  /** @param {Error} err */
  toShakaError(err) {
    if (this.abort.signal.aborted) {
      // sama dengan yang dilempar plugin HTTP Shaka saat request dibatalkan
      return new shaka.util.Error(
        shaka.util.Error.Severity.CRITICAL,
        shaka.util.Error.Category.PLAYER,
        shaka.util.Error.Code.OPERATION_ABORTED,
      );
    }
    console.warn(`[NDN] Gagal ambil ${this.uri}:`, err?.message ?? err);
    return new shaka.util.Error(
      shaka.util.Error.Severity.RECOVERABLE,
      shaka.util.Error.Category.NETWORK,
      shaka.util.Error.Code.BAD_HTTP_STATUS,
      this.uri,
      503,
      null,
      {},
      this.requestType,
    );
  }
}

/** @type {VideoFetcher} */
let vf;

/** shaka.extern.SchemePlugin untuk scheme ndn: */
export default function NdnPlugin(uri, request, requestType) {
  const ff = new FileFetcher(vf, uri, requestType);
  const owner = vf; // fetcher bisa diganti reset() selagi request ini berjalan
  owner.active.add(ff);
  const enqueuedAt = getNow();

  const promise = owner.queue
    .add(
      async () => {
        if (ff.abort.signal.aborted)
          throw ff.toShakaError(new Error("aborted"));
        try {
          return await ff.retrieve(getNow() - enqueuedAt);
        } catch (err) {
          throw ff.toShakaError(err);
        }
      },
      { signal: ff.abort.signal },
    )
    .catch((err) => {
      // PQueue melempar AbortError sendiri kalau dibatalkan selagi masih antre
      throw err instanceof shaka.util.Error ? err : ff.toShakaError(err);
    })
    .finally(() => owner.active.delete(ff));

  return new shaka.util.AbortableOperation(promise, () => {
    ff.abort.abort();
    return Promise.resolve();
  });
}

/**
 * Batalkan semua request NDN yang masih berjalan / antre. Dipanggil saat mode diganti:
 * unload() Shaka menunggu request manifest selesai sendiri (bisa ~48 s kalau router tidak
 * menjawab), jadi request harus dibatalkan dari sisi plugin supaya run baru langsung mulai.
 */
NdnPlugin.abortAll = () => {
  if (!vf) return;
  vf.queue.clear();
  for (const ff of vf.active) ff.abort.abort();
};

/** State transport baru (RTT estimator, CWND, antrean, statistik). */
NdnPlugin.reset = () => {
  NdnPlugin.abortAll();
  vf = new VideoFetcher();
};

/** @returns {Pick<VideoFetcher, "queue"|"rtte"|"ca"|"stats">} */
NdnPlugin.getInternals = () => vf;

/** Ringkasan transport untuk export run. */
NdnPlugin.getTransportStats = () => {
  const seg = vf.stats.filter((s) => s.type === "SEGMENT");
  const mean = (arr) =>
    arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
  return {
    options: { ...vf.opts }, // setelan transport video yang dipakai run ini
    requests: vf.stats.length,
    segments: seg.length,
    bytes: vf.stats.reduce((a, s) => a + s.bytes, 0),
    meanMetaMs: mean(seg.map((s) => s.metaMs)),
    meanFetchMs: mean(seg.map((s) => s.fetchMs)),
    meanQueueWaitMs: mean(seg.map((s) => s.queueWaitMs)),
    meanSegmentMbps: mean(seg.map((s) => s.mbps).filter((x) => x != null)),
    lastCwnd: vf.ca.cwnd,
    lastSrttMs: vf.rtte.sRtt,
    log: [...vf.stats],
  };
};

NdnPlugin.reset();
