/**
 * media-player.js — Shaka player + pemilihan mode eksperimen
 * =============================================================================
 * Mode (value <option> di #select-abr-mode, atau URL ?mode=V42_D):
 *   V42_A     PPO murni          (abr-ndnv6 mode A)   via NDN
 *   V42_B     PPO + Gov          (abr-ndnv6 mode B)   via NDN
 *   V42_C     PPO + Reuse        (abr-ndnv6 mode C)   via NDN
 *   V42_D     Full               (abr-ndnv6 mode D)   via NDN
 *   V42_A_LOCAL  PPO murni · client ONNX (abr-ndnv6 mode AL) via NDN — inferensi di browser, tanpa bridge
 *   V42_B_LOCAL  PPO + Gov · client ONNX (abr-ndnv6 mode BL) via NDN — inferensi di browser, tanpa bridge
 *   RATE      Rate-based         (abr-rate-based, tanpa governor) via NDN — tanpa RL, tanpa bridge (= sim rate@nogov)
 *   RATE_GOV  Rate-based + Gov   (abr-rate-based, governor V41c)  via NDN — tanpa RL, tanpa bridge (= sim rate@gov)
 *   BUFFER    Buffer-based       (abr-buffer-based)   via NDN  — tanpa RL, tanpa bridge (= sim buffer@nogov)
 *   BOLA      BOLA-BASIC         (abr-bola, gp gaya dash.js ~0.99)  via NDN  — tanpa RL, tanpa bridge, tanpa governor
 *   BOLA_GP5  BOLA-BASIC gp=5    (abr-bola, gp tetap 5, Vp ~4.30)   via NDN  — varian lebih konservatif
 *   ROBUST_MPC RobustMPC         (abr-robust-mpc)     via NDN  — tanpa RL, tanpa bridge, tanpa governor (MPC 5 segmen, estimator sendiri)
 *
 *   Ablation (R, BB, A, RG, B, C, D) = semua mode di atas (manager v6 / rate-based / buffer-based), pengolahan keputusan sesuai
 *   algoritma masing-masing. Di luar ablation hanya:
 *   NDN_RL                    legacy V39 + v4 (abr-ndnv4)
 *
 * SATU SUMBER VIDEO: semua mode memuat manifest yang sama (MANIFEST_URI, ndn:/...). Jalur HTTP
 * dan ABR bawaan Shaka (SimpleAbrManager / BufferBasedManager) sudah dihapus; rate-based ada di
 * abr-rate-based.js, buffer-based di abr-buffer-based.js. Tiap manager punya abrFactory sendiri (di bawah).
 * Memilih mode di dropdown juga menulis ?mode=<KEY> ke URL (parameter lain, mis. ?shadow= /
 * ?lifetime=, dipertahankan), jadi reload / salin URL mengulang mode yang sama.
 *
 * Perbaikan:
 *   W1  case dropdown sekarang cocok dengan value <option> (baseline benar-benar terpasang)
 *   W4  jam QoE mulai di event `playing` pertama, bukan saat dropdown dipilih / setelah load;
 *       bitrate awal dicatat tanpa dihitung sebagai switch; startup delay dicatat terpisah
 *   W5  ABR lama di-release (WebSocket ditutup) sebelum mode baru dipasang;
 *       player di-unload dulu supaya Shaka membuat ABR baru
 *   W6  tiap run memakai player Shaka BARU (destroy lama -> create -> ABR baru -> load).
 *       unload() Shaka 5.2 menggantung selama manifest belum datang; destroy() tidak.
 *       Dropdown tidak dikunci selama load; pilihan baru membatalkan run lama (runSeq).
 *       Tanpa face NDN, run tidak dimulai (manifest ndn:/ tidak punya rute).
 *
 * Satu run = satu kali pilih mode. `window.ndnLab.downloadRun()` (atau tombol #btn-download-run
 * kalau ada) mengunduh JSON: meta run + QoE + data ABR (keputusan, agreement) untuk mode v6.
 * =============================================================================
 */
import shaka from "shaka-player/dist/shaka-player.ui";
import "shaka-player/dist/controls.css";
import { isConnected, shakaNDN } from "../ndn";
import { getEndpoint, getRouterFallback } from "../config/endpoints";
import { getSettings } from "../config/settings";
import NdnAbrV4 from "../abr/abr-ndnv4.js";
import NdnAbrV6 from "../abr/abr-ndnv6.js";
import RateBasedAbr from "../abr/abr-rate-based.js";
import BufferBasedAbr from "../abr/abr-buffer-based.js";
import RobustMpcAbr from "../abr/abr-robust-mpc.js";
import BolaAbr from "../abr/abr-bola.js";
import { QoEMonitor } from "../monitors/QoEMonitor";
import { GovernorMonitor } from "../monitors/GovernorMonitor";

// =============================================================================
// KONFIG
// =============================================================================
// Satu-satunya sumber video untuk semua mode (lewat plugin NDN -> NFD)
const MANIFEST_URI = "ndn:/test/source-test/playlist.mpd";

const STREAMING_CONFIG = {
  bufferingGoal: 30, // = BUFFER_CAP_S model
  rebufferingGoal: 5,
  bufferBehind: 30,
};

// ---- ABR factory per manager: dipanggil lewat player.configure({ abrFactory }) ----
// Tiap family manager punya factory sendiri; PLAYER_MODES hanya memilih factory yang dipakai.
const v6 = (mode, modeKey) => (player, runId) =>
  new NdnAbrV6(player, shakaNDN, { mode, runId, modeKey });

const rateBased = (withGovernor, modeKey) => (player, runId) =>
  new RateBasedAbr(player, { withGovernor, runId, modeKey });

const bufferBased = (modeKey) => (player, runId) =>
  new BufferBasedAbr(player, { runId, modeKey });

const robustMpc = (modeKey) => (player, runId) =>
  new RobustMpcAbr(player, shakaNDN, { runId, modeKey });

// gp = undefined -> diturunkan dari minBufferS (gaya dash.js); angka -> gp tetap
const bola = (modeKey, gp) => (player, runId) =>
  new BolaAbr(player, shakaNDN, { runId, modeKey, gp });

export const PLAYER_MODES = {
  V42_A: {
    label: "PPO · Server",
    transport: "ndn",
    family: "v6",
    create: v6("A", "V42_A"),
  },
  V42_B: {
    label: "PPO + Governor · Server",
    transport: "ndn",
    family: "v6",
    create: v6("B", "V42_B"),
  },
  V42_C: {
    label: "PPO + Memoization · Server",
    transport: "ndn",
    family: "v6",
    create: v6("C", "V42_C"),
  },
  V42_D: {
    label: "PPO + Governor + Memoization · Server",
    transport: "ndn",
    family: "v6",
    create: v6("D", "V42_D"),
  },
  // PPO V42 versi client: model ONNX dijalankan di browser (onnxruntime-web), bridge tidak dipakai.
  V42_A_LOCAL: {
    label: "PPO · Client",
    transport: "ndn",
    family: "v6",
    create: v6("AL", "V42_A_LOCAL"),
  },
  V42_B_LOCAL: {
    label: "PPO + Governor · Client",
    transport: "ndn",
    family: "v6",
    create: v6("BL", "V42_B_LOCAL"),
  },
  // Ablation tanpa RL: manager rate-based sendiri (abr-rate-based.js), + governor V41c yang sama dengan mode B/D.
  // Lewat jalur NDN yang sama dengan A–D; bridge / inference server tidak dipakai.
  RATE: {
    label: "Rate-Based",
    transport: "ndn",
    family: "rate",
    create: rateBased(false, "RATE"),
  },
  RATE_GOV: {
    label: "Rate-Based + Governor",
    transport: "ndn",
    family: "rate",
    create: rateBased(true, "RATE_GOV"),
  },
  BUFFER: {
    label: "Buffer-Based",
    transport: "ndn",
    family: "buffer",
    create: bufferBased("BUFFER"),
  },
  // RobustMPC (HotDASH): horizon 5 segmen, ukuran segmen asli dari segment_sizes.json, estimator harmonic mean
  // sendiri. Tanpa governor; lewat jalur NDN yang sama dengan mode lain.
  ROBUST_MPC: {
    label: "RobustMPC",
    transport: "ndn",
    family: "mpc",
    create: robustMpc("ROBUST_MPC"),
  },
  // BOLA-BASIC (Spiteri 2016, Eq. 9): utilitas log pada bitrate nominal MPD, hanya dari buffer (tanpa throughput).
  // WAIT hanya rekomendasi; berhenti mengunduh diatur Shaka lewat bufferingGoal (30 dtk = target BOLA).
  BOLA: {
    label: "BOLA-BASIC",
    transport: "ndn",
    family: "bola",
    create: bola("BOLA"),
  },
  BOLA_GP5: {
    label: "BOLA-BASIC (gp=5)",
    transport: "ndn",
    family: "bola",
    create: bola("BOLA_GP5", 5),
  },
  // ---- Di luar ablation ----
  NDN_RL: {
    label: "PPO V39 (Legacy)",
    transport: "ndn",
    family: "v4",
    create: (p) => new NdnAbrV4(p, shakaNDN),
  },
};

// =============================================================================
// STATE
// =============================================================================
const qoeMonitor = new QoEMonitor();
const selectEl = document.getElementById("select-abr-mode");

let playerInstance = null;
let videoEl = null;
let containerEl = null;
let uiOverlay = null; // shaka.ui.Overlay milik playerInstance
let currentAbr = null; // instance ABR milik run aktif
let run = null; // { runId, modeKey, ... }
// Nomor urut pemilihan mode. Pilihan baru membatalkan load run sebelumnya (Shaka
// menghentikan load() yang sedang jalan saat unload()/load() dipanggil lagi); hasil run lama
// yang terlanjur selesai diabaikan kalau nomornya sudah bukan yang terbaru.
let runSeq = 0;

// =============================================================================
// INIT
// =============================================================================
export default async function initPlayer() {
  containerEl = document.querySelector("#video-container");
  videoEl = document.querySelector("video");
  registerNetworkPlugins();
  wireVideoEvents(); // sekali: elemen <video> dipakai ulang oleh semua player
  await createPlayer();

  selectEl?.addEventListener("change", (e) => {
    syncUrlMode(e.target.value);
    startRun(e.target.value);
  });
  document
    .getElementById("btn-download-run")
    ?.addEventListener("click", () => downloadRun());

  exposeDebugHandle();

  // URL ?mode=V42_D -> langsung jalan (berguna untuk eksperimen otomatis)
  const urlMode = new URLSearchParams(location.search).get("mode");
  if (urlMode && PLAYER_MODES[urlMode]) {
    if (selectEl) selectEl.value = urlMode;
    startRun(urlMode);
  }
}

/** Tulis ?mode=<KEY> ke URL tanpa reload; parameter lain (?shadow=, ?lifetime=) tetap. */
function syncUrlMode(modeKey) {
  if (!PLAYER_MODES[modeKey] || typeof history === "undefined") return;
  const url = new URL(location.href);
  if (url.searchParams.get("mode") === modeKey) return;
  url.searchParams.set("mode", modeKey);
  history.replaceState(null, "", url);
}

/** Hanya skema ndn: yang dipakai (jalur HTTP sudah dihapus). */
function registerNetworkPlugins() {
  shaka.net.NetworkingEngine.registerScheme("ndn", shakaNDN);
}

// =============================================================================
// SIKLUS HIDUP PLAYER (W6)
// =============================================================================

/** Buat player Shaka + overlay UI baru di elemen <video> yang sama. */
async function createPlayer() {
  const localPlayer = new shaka.Player();
  uiOverlay = new shaka.ui.Overlay(localPlayer, containerEl, videoEl);
  await localPlayer.attach(videoEl);
  const player = uiOverlay.getControls().getPlayer();
  player.configure({ streaming: STREAMING_CONFIG });
  wirePlayerEvents(player);
  playerInstance = player;
  return player;
}

/**
 * Hancurkan player + overlay lama. Di Shaka 5.2, load() yang sedang menunggu manifest
 * (mis. router tidak menjawab) membuat unload() / load() / detach() ikut menunggu sampai
 * retransmisi habis (~48 s); hanya destroy() yang langsung selesai. Karena itu tiap run
 * memakai player baru.
 */
async function destroyPlayer() {
  const overlay = uiOverlay;
  const player = playerInstance;
  uiOverlay = null;
  playerInstance = null;
  try {
    if (overlay) await overlay.destroy(); // ikut menghancurkan player-nya
    else await player?.destroy();
  } catch (err) {
    console.warn("[Player] destroy player lama gagal:", err);
  }
}

// =============================================================================
// EVENT QoE
// =============================================================================

/** Event elemen <video>: dipasang sekali, selalu membaca player yang aktif saat itu. */
function wireVideoEvents() {
  // W4: QoE dimulai saat video BENAR-BENAR mulai main
  videoEl.addEventListener("playing", () => {
    if (!run || run.playbackStartedAt !== null) return;

    run.playbackStartedAt = performance.now();
    run.startupDelayMs = run.playbackStartedAt - run.loadStartedAt;

    // bitrate awal = titik awal, bukan switch
    const active = playerInstance?.getVariantTracks().find((t) => t.active);
    qoeMonitor.startPlayback(active?.bandwidth ?? 0);

    console.log(
      `[Player] ▶️ ${run.modeKey} mulai main | startup ${(run.startupDelayMs / 1000).toFixed(2)}s`,
    );
  });

  videoEl.addEventListener("ended", () => {
    if (!run) return;
    run.endedAt = performance.now();
    qoeMonitor.markEnded();
    setRunInfo(`${run.label} · ${run.runId} · selesai`);
    console.log(
      `[Player] ⏹️ ${run.modeKey} selesai. Export: window.ndnLab.downloadRun()`,
    );
  });
}

/** Event milik satu instance player; diabaikan kalau player itu sudah bukan yang aktif. */
function wirePlayerEvents(player) {
  const isCurrent = () => player === playerInstance;

  // Sebelum playback, QoEMonitor hanya mencatat bitrate awal (tidak dihitung switch)
  player.addEventListener("adaptation", (event) => {
    if (!isCurrent()) return;
    const bw = event.newTrack?.bandwidth;
    if (bw && run) qoeMonitor.recordSwitch(bw);
  });

  player.addEventListener("buffering", (event) => {
    if (!isCurrent() || !run) return;
    if (event.buffering) {
      if (videoEl.seeking) return; // buffering karena seek bukan stall
      qoeMonitor.recordStallStart(); // diabaikan sendiri kalau playback belum mulai
    } else {
      qoeMonitor.recordStallEnd();
    }
  });

  player.addEventListener("error", (event) => {
    if (!isCurrent()) return;
    console.error("[Player] Shaka error:", event.detail);
  });
}

// =============================================================================
// RUN
// =============================================================================
async function startRun(modeKey) {
  if (!modeKey) return;
  const mode = PLAYER_MODES[modeKey];
  if (!mode || !videoEl) {
    if (!mode) console.warn(`[Player] Mode "${modeKey}" tidak dikenal`);
    return;
  }
  // Tanpa face NDN, manifest ndn:/ tidak punya rute: load() hanya menunggu retransmisi
  // habis (~48 s) lalu gagal. Jangan mulai run; arahkan ke panel Configuration.
  // Mode tetap tercatat di ?mode=, jadi setelah router disimpan (reload) run langsung jalan.
  if (!isConnected()) {
    setRunInfo(`${mode.label} · not started: NDN is not connected. Set a router in Configuration.`);
    const panel = document.getElementById("config-panel");
    if (panel) panel.open = true;
    console.warn(`[Player] ${modeKey} tidak dimulai: NDN belum tersambung.`);
    return;
  }

  const seq = ++runSeq;
  const stale = () => seq !== runSeq; // ada pilihan mode yang lebih baru

  try {
    // W5/W6: lepas run lama sepenuhnya: batalkan request NDN-nya, hancurkan player lama,
    // lalu buat player baru (unload() bisa menggantung kalau manifest belum datang).
    shakaNDN.abortAll?.();
    releaseCurrentAbr();
    await destroyPlayer();
    if (stale()) return;
    const player = await createPlayer(); // dipakai lokal: global bisa diganti run berikutnya
    if (stale()) return;
    // RTT estimator & CWND baru tiap run -> semua mode mulai dari kondisi transport yang sama
    shakaNDN.reset?.();

    const runId = `${modeKey}-${Date.now().toString(36)}`;
    run = {
      runId,
      modeKey,
      label: mode.label,
      transport: mode.transport,
      family: mode.family,
      manifest: MANIFEST_URI,
      // Snapshot konfigurasi saat run dimulai (panel Configuration), untuk export
      settings: getSettings(),
      endpoints: {
        router: getEndpoint("router"),
        bridge: getEndpoint("bridge"),
        routerFallback: getRouterFallback(),
      },
      createdAt: new Date().toISOString(),
      loadStartedAt: null,
      playbackStartedAt: null,
      startupDelayMs: null,
      endedAt: null,
    };

    qoeMonitor.reset(); // jam QoE mulai lagi di `playing` pertama run ini
    qoeMonitor.setRunId(runId);

    player.configure({
      abrFactory: () => {
        releaseCurrentAbr(); // jaga-jaga kalau Shaka memanggil factory lebih dari sekali
        currentAbr = mode.create(player, runId);
        resetAbrPanels(currentAbr, runId);
        return currentAbr;
      },
    });

    setRunInfo(`${mode.label} · ${runId}`);
    run.loadStartedAt = performance.now();
    await player.load(run.manifest);
    if (stale()) return;
    console.log(`[Player] 🎬 Run ${runId} | ${mode.label} | ${run.manifest}`);
  } catch (error) {
    if (stale()) {
      // Dibatalkan oleh pilihan mode yang lebih baru (LOAD_INTERRUPTED dsb.) -> bukan error
      console.info(`[Player] Load ${modeKey} dibatalkan oleh pilihan mode baru.`);
      return;
    }
    console.error(`[Player] Gagal memulai ${modeKey}:`, error);
    setRunInfo(`${mode.label} · gagal dimuat (lihat console)`);
  }
}

function setRunInfo(text) {
  const el = document.getElementById("run-info");
  if (el) el.textContent = text;
}

function releaseCurrentAbr() {
  if (!currentAbr) return;
  try {
    currentAbr.release?.();
    // abr-ndnv4 tidak menutup socket-nya sendiri
    if (currentAbr.bridgeSocket && currentAbr.bridgeSocket.readyState <= 1)
      currentAbr.bridgeSocket.close();
  } catch (err) {
    console.warn("[Player] Gagal release ABR lama:", err);
  }
  currentAbr = null;
}

/** Instance monitor baru tidak membersihkan panel; bersihkan supaya angka run lama tidak terbawa. */
function resetAbrPanels(abr, runId) {
  abr.memoStats_?.reset?.();
  abr.memoStats_?.setRunId?.(runId);
  abr.latencyMonitor_?.reset?.();
  abr.latencyMonitor_?.setRunId?.(runId);
  abr.getAgreementMonitor?.()?.reset?.();

  const gov = abr.getGovernorMonitor?.();
  if (gov) {
    gov.reset();
    gov.setRunId(runId);
  } else {
    GovernorMonitor.showUnavailable(
      "Not used in this mode",
      "Modes without Governor (PPO · Server/Memoization/Client, Rate-Based, Buffer-Based, RobustMPC, BOLA) and the legacy V39 player do not run the V42 governor.",
    );
  }
}

// =============================================================================
// EXPORT
// =============================================================================
export function getRunSummary() {
  if (!run) return null;
  const qoe = qoeMonitor.getSummary();
  return {
    run: { ...run },
    qoe: {
      ...qoe,
      score: qoe.stats.qoeLinear,
      startupDelayS:
        run.startupDelayMs != null ? run.startupDelayMs / 1000 : null,
    },
    memo: currentAbr?.memoStats_?.getStats?.() ?? null,
    latency: currentAbr?.latencyMonitor_?.getStats?.() ?? null,
    transport: shakaNDN.getTransportStats?.() ?? null,
    abr:
      typeof currentAbr?.exportRun === "function"
        ? currentAbr.exportRun()
        : null,
  };
}

export function downloadRun() {
  const summary = getRunSummary();
  if (!summary) {
    alert("Belum ada run yang berjalan.");
    return;
  }
  const blob = new Blob([JSON.stringify(summary, null, 1)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  // Nama file mengikuti label mode: run_PPO+G_Browser_<waktu>.json (runId = <key>-<waktu>)
  const slug = String(summary.run.label ?? summary.run.modeKey)
    .replace(/\s*·\s*/g, "_")
    .replace(/[^\w+\-]+/g, "-");
  const stamp = String(summary.run.runId).split("-").slice(1).join("-");
  a.download = `run_${slug}_${stamp || summary.run.runId}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function exposeDebugHandle() {
  window.ndnLab = {
    get player() {
      return playerInstance;
    },
    get abr() {
      return currentAbr;
    },
    get run() {
      return run;
    },
    modes: Object.keys(PLAYER_MODES),
    startRun,
    getRunSummary,
    downloadRun,
  };
}

export async function loadVideo(manifestUri) {
  if (!playerInstance) {
    console.warn("Player belum di-init");
    return;
  }
  try {
    await playerInstance.load(manifestUri);
  } catch (error) {
    console.error("Load error:", error);
  }
}
