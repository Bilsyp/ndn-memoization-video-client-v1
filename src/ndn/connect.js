import { connectToNetwork, connectToRouter } from "@ndn/autoconfig";
import { H3Transport } from "@ndn/quic-transport";

/**
 * Koneksi ke jaringan NDN.
 *
 * W10: dulu connect() dipanggil sekali di file ini DAN sekali lagi oleh main.js -> dua face.
 * Sekarang idempoten: panggilan kedua dst. memakai promise yang sama. Tidak ada auto-call.
 * Status koneksi ditampilkan di badge #ndn-status-dot / #ndn-status-text kalau ada.
 *
 * Router lokal tidak lagi hardcode: URL-nya diketik di form #router-form (header) dan
 * disimpan di localStorage (STORAGE_KEY). Kalau belum pernah diisi, pakai DEFAULT_ROUTER.
 * Kalau diisi kosong, router manual dilewati dan langsung autoconfig (FALLBACK_ROUTERS).
 */

const STORAGE_KEY = "ndn.routerUrl";
const DEFAULT_ROUTER = "ws://10.10.10.2:9696/ws/"; // dipakai kalau localStorage belum diisi
const CONNECT_TIMEOUT_MS = 6000;

const FALLBACK_ROUTERS = ["suns.cs.ucla.edu", "vnetlab.gcom.di.uminho.pt"];

/** @type {string|undefined} */
export let remote;

/** @type {Promise<string>|null} */
let connecting = null;

// =============================================================================
// Penyimpanan URL router (localStorage)
// =============================================================================

function storage() {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // mis. mode privat / storage diblokir
  }
}

/** @returns {string} URL router yang dipakai; "" berarti pakai autoconfig. */
export function getRouterUrl() {
  const saved = storage()?.getItem(STORAGE_KEY);
  return saved ?? DEFAULT_ROUTER;
}

/** @returns {boolean} true kalau URL berasal dari localStorage, bukan default. */
export function isRouterUrlSaved() {
  return storage()?.getItem(STORAGE_KEY) != null;
}

/**
 * Validasi + normalisasi input user. Aturan mengikuti createFace() @ndn/autoconfig:
 * ws://, wss://, https:// (HTTP/3), atau host[:port] polos (-> wss://host/ws/).
 * @param {string} input
 * @returns {{ ok: true, url: string } | { ok: false, error: string }}
 */
export function normalizeRouterUrl(input) {
  const raw = String(input ?? "").trim();
  if (raw === "") return { ok: true, url: "" };

  const withScheme = raw.includes("://") ? raw : `wss://${raw}/ws/`;
  let uri;
  try {
    uri = new URL(withScheme);
  } catch {
    return { ok: false, error: "Not a valid URL." };
  }
  if (!["ws:", "wss:", "https:"].includes(uri.protocol)) {
    return {
      ok: false,
      error: `${uri.protocol}// is not supported. Use ws://, wss:// or https://`,
    };
  }
  if (!uri.hostname) return { ok: false, error: "Host is missing." };
  return { ok: true, url: uri.toString() };
}

/** @param {string} url sudah dinormalisasi; "" = autoconfig */
export function setRouterUrl(url) {
  storage()?.setItem(STORAGE_KEY, url);
}

export function resetRouterUrl() {
  storage()?.removeItem(STORAGE_KEY);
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
  const router = getRouterUrl();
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

// =============================================================================
// Form router di header
// =============================================================================

/**
 * Hubungkan form #router-form ke localStorage. Dipanggil SEBELUM connect() supaya
 * form tetap bisa dipakai walau koneksi sedang menggantung / gagal.
 *
 * Simpan & reset me-reload halaman: face, player, dan run lama ikut dibuang,
 * jadi run berikutnya bersih di router yang baru.
 */
export function initRouterForm() {
  if (typeof document === "undefined") return;
  const form = document.getElementById("router-form");
  const input = document.getElementById("router-input");
  const resetBtn = document.getElementById("router-reset");
  const hint = document.getElementById("router-hint");
  if (!form || !input) return;

  const showHint = (text, isError = false) => {
    if (!hint) return;
    hint.textContent = text;
    hint.classList.toggle("text-rose-600", isError);
    hint.classList.toggle("text-[var(--muted)]", !isError);
  };

  input.value = getRouterUrl();
  input.placeholder = "empty = auto-discover";
  if (!storage()) {
    showHint("localStorage is unavailable, so the router will not be saved.", true);
  } else {
    showHint(
      !isRouterUrlSaved()
        ? "Using the default router."
        : getRouterUrl()
          ? "Using the router saved in this browser."
          : "Auto-discover is saved in this browser.",
    );
  }

  input.addEventListener("input", () => {
    input.removeAttribute("aria-invalid");
  });

  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const res = normalizeRouterUrl(input.value);
    if (!res.ok) {
      input.setAttribute("aria-invalid", "true");
      showHint(res.error, true);
      input.focus();
      return;
    }
    setRouterUrl(res.url);
    showHint("Saved. Reloading…");
    location.reload();
  });

  resetBtn?.addEventListener("click", () => {
    resetRouterUrl();
    showHint("Back to the default. Reloading…");
    location.reload();
  });
}
