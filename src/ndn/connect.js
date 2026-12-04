import { connectToNetwork, connectToRouter } from "@ndn/autoconfig";
import { H3Transport } from "@ndn/quic-transport";

/**
 * Koneksi ke jaringan NDN.
 *
 * W10: dulu connect() dipanggil sekali di file ini DAN sekali lagi oleh main.js -> dua face.
 * Sekarang idempoten: panggilan kedua dst. memakai promise yang sama. Tidak ada auto-call.
 * Status koneksi ditampilkan di badge #ndn-status-dot / #ndn-status-text kalau ada.
 */


const PREFERRED_ROUTER = "ws://10.10.10.2:9696/ws/"; // Disesuaikan Ke Host Masing - Masing.

const FALLBACK_ROUTERS = ["suns.cs.ucla.edu", "vnetlab.gcom.di.uminho.pt"];

/** @type {string|undefined} */
export let remote;

/** @type {Promise<string>|null} */
let connecting = null;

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

async function doConnect(preferManual) {
  setStatus("connecting", "Menghubungkan…");

  if (preferManual) {
    try {
      const { face } = await connectToRouter(PREFERRED_ROUTER, {
        H3Transport,
        testConnection: false,
      });
      remote = face.toString();
      console.log("[NDN] Terhubung manual ke:", remote);
      setStatus("ok", remote);
      return remote;
    } catch (err) {
      console.warn("[NDN] Gagal ke router manual, mencoba otomatis…", err);
    }
  }

  try {
    const [face] = await connectToNetwork({
      H3Transport,
      preferH3: true,
      fallback: FALLBACK_ROUTERS,
      testConnectionTimeout: 6000,
    });
    remote = face.toString();
    console.log("[NDN] Terhubung otomatis ke:", remote);
    setStatus("ok", remote);
    return remote;
  } catch (err) {
    console.error("[NDN] Gagal terhubung ke jaringan NDN:", err);
    setStatus("error", "NDN tidak terhubung");
    throw new Error("Koneksi NDN gagal total.");
  }
}

/**
 * @param {boolean} preferManual coba router pilihan dulu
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
