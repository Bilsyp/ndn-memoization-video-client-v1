import { connectToNetwork, connectToRouter } from "@ndn/autoconfig";
import { H3Transport } from "@ndn/quic-transport";
import { getEndpoint, getRouterFallback, wssWarning } from "../config/endpoints";

/**
 * Koneksi ke jaringan NDN.
 *
 * W10: dulu connect() dipanggil sekali di file ini DAN sekali lagi oleh main.js -> dua face.
 * Sekarang idempoten: panggilan kedua dst. memakai promise yang sama. Tidak ada auto-call.
 * Status koneksi ditampilkan di badge #ndn-status-dot / #ndn-status-text kalau ada.
 *
 * Router diketik di form header dan disimpan di localStorage (src/config/endpoints.js).
 * Default kosong = TIDAK menyambung ke mana pun. Testbed publik (FALLBACK_ROUTERS lewat
 * autoconfig) hanya dipakai kalau opsi "Fall back to public testbed" dicentang: saat router
 * kosong, atau saat router yang diisi gagal dihubungi.
 */

const CONNECT_TIMEOUT_MS = 6000;

const FALLBACK_ROUTERS = ["suns.cs.ucla.edu", "vnetlab.gcom.di.uminho.pt"];

/** @type {string|undefined} */
export let remote;

/** @type {Promise<string|null>|null} */
let connecting = null;

/** @returns {boolean} true kalau sudah ada face NDN (router manual atau testbed). */
export function isConnected() {
  return Boolean(remote);
}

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
  const router = preferManual ? getEndpoint("router") : "";
  const useTestbed = getRouterFallback();

  // Default: tidak ada koneksi sampai user mengisi router (ws:// atau wss://).
  // Testbed publik hanya kalau opsi "Fall back to public testbed" dicentang.
  if (!router && !useTestbed) {
    console.info("[NDN] Router belum diisi; tidak menyambung ke mana pun.");
    setStatus("idle", "Router belum diisi");
    return null;
  }

  if (router) {
    // Halaman HTTPS + router ws:// -> kemungkinan diblokir browser, tapi tetap dicoba
    // (lab lokal / "Insecure content" diizinkan).
    const warn = wssWarning(router);
    if (warn) console.warn(`[NDN] Router ${router}: ${warn}`);

    setStatus("connecting", "Menghubungkan…");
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
      if (!useTestbed) {
        console.error(`[NDN] Gagal ke router ${router}:`, err);
        setStatus("error", "Router tidak bisa dihubungi");
        throw new Error(`Router ${router} tidak bisa dihubungi.`);
      }
      console.warn(`[NDN] Gagal ke router ${router}, pakai testbed publik…`, err);
    }
  }

  setStatus("connecting", "Mencari router testbed…");
  try {
    const [face] = await connectToNetwork({
      H3Transport,
      preferH3: true,
      fallback: FALLBACK_ROUTERS,
      testConnectionTimeout: CONNECT_TIMEOUT_MS,
    });
    remote = face.toString();
    console.log("[NDN] Terhubung ke testbed:", remote);
    setStatus("ok", `${remote} (testbed)`);
    return remote;
  } catch (err) {
    console.error("[NDN] Gagal terhubung ke testbed NDN:", err);
    setStatus("error", "NDN tidak terhubung");
    throw new Error("Koneksi NDN gagal total.");
  }
}

/**
 * @param {boolean} preferManual pakai router dari form (false = langsung testbed, kalau diizinkan)
 * @returns {Promise<string|null>} nama face, atau null kalau router belum diisi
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
