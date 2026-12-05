import { connectToNetwork, connectToRouter } from "@ndn/autoconfig";
import { H3Transport } from "@ndn/quic-transport";
import { blockedReason, getEndpoint } from "../config/endpoints";

/**
 * Koneksi ke jaringan NDN.
 *
 * W10: dulu connect() dipanggil sekali di file ini DAN sekali lagi oleh main.js -> dua face.
 * Sekarang idempoten: panggilan kedua dst. memakai promise yang sama. Tidak ada auto-call.
 * Status koneksi ditampilkan di badge #ndn-status-dot / #ndn-status-text kalau ada.
 *
 * Router lokal tidak lagi hardcode: URL-nya diketik di form header dan disimpan di
 * localStorage (lihat src/config/endpoints.js, endpoint "router"). Kalau diisi kosong, router
 * manual dilewati dan langsung autoconfig (FALLBACK_ROUTERS).
 */

const CONNECT_TIMEOUT_MS = 6000;

const FALLBACK_ROUTERS = ["suns.cs.ucla.edu", "vnetlab.gcom.di.uminho.pt"];

/** @type {string|undefined} */
export let remote;

/** @type {Promise<string>|null} */
let connecting = null;

// =============================================================================
// Status badge
// =============================================================================

function setStatus(state, text) {
  if (typeof document === "undefined") return;
  const dot = document.getElementById("ndn-status-dot");
  const label = document.getElementById("ndn-status-text");
  if (dot) {
    dot.className =
      "inline-block w-2 h-2 rounded-full " +
      ({
        connecting: "bg-amber-400 animate-pulse",
        ok: "bg-emerald-500",
        error: "bg-rose-500",
      }[state] ?? "bg-gray-400");
  }
  if (label) label.textContent = text;
}

// =============================================================================
// Koneksi
// =============================================================================

async function doConnect(preferManual) {
  const router = getEndpoint("router");

  // Halaman HTTPS + router ws:// -> pasti diblokir browser. Jangan jatuh diam-diam ke
  // testbed (data eksperimen jadi lewat router lain); minta user mengisi wss://.
  const blocked = preferManual && router ? blockedReason(router) : null;
  if (blocked) {
    console.error(`[NDN] Router ${router} tidak dipakai: ${blocked}`);
    setStatus("error", "Router ws:// diblokir di HTTPS, isi wss://");
    throw new Error(blocked);
  }

  setStatus("connecting", "Menghubungkan…");

  if (preferManual && router) {
    try {
      const { face } = await connectToRouter(router, {
        H3Transport,
        connectTimeout: CONNECT_TIMEOUT_MS,
        testConnection: false,
      });
      remote = face.toString();
      console.log("[NDN] Terhubung manual ke:", router, "->", remote);
      setStatus("ok", remote);
      return remote;
    } catch (err) {
      console.warn(`[NDN] Gagal ke router ${router}, mencoba otomatis…`, err);
    }
  }

  try {
    const [face] = await connectToNetwork({
      H3Transport,
      preferH3: true,
      fallback: FALLBACK_ROUTERS,
      testConnectionTimeout: CONNECT_TIMEOUT_MS,
    });
    remote = face.toString();
    console.log("[NDN] Terhubung otomatis ke:", remote);
    setStatus("ok", `${remote} (auto)`);
    return remote;
  } catch (err) {
    console.error("[NDN] Gagal terhubung ke jaringan NDN:", err);
    setStatus("error", "NDN tidak terhubung");
    throw new Error("Koneksi NDN gagal total.");
  }
}

/**
 * @param {boolean} preferManual coba router pilihan (localStorage / default) dulu
 * @returns {Promise<string>} nama face
 */
export default function connect(preferManual = true) {
  if (!connecting) {
    connecting = doConnect(preferManual).catch((err) => {
      connecting = null; // boleh dicoba lagi
      throw err;
    });
  }
  return connecting;
}
