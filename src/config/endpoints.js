/**
 * Alamat endpoint yang bisa diganti dari UI dan disimpan di localStorage.
 *
 *   router  router NDN lokal (src/ndn/connect.js)
 *   bridge  AI bridge / inference (abr-ndnv6.js)
 *
 * Default keduanya KOSONG: tidak ada koneksi apa pun sampai user mengisi alamat sendiri
 * (ws:// atau wss://). Alamat lab lama hanya jadi contoh di placeholder.
 * Testbed publik (FALLBACK_ROUTERS di connect.js) hanya dipakai kalau checkbox
 * #router-fallback dicentang (getRouterFallback), default mati.
 *
 * Kalau key belum ada di localStorage, dipakai `fallback` (""). Form #endpoint-form di header
 * menulis ke sini lalu me-reload halaman, supaya face NDN, socket bridge, dan run lama
 * dibuang dan run berikutnya bersih di alamat yang baru.
 *
 * Di halaman HTTPS, wss:// dianjurkan: browser biasanya memblokir ws:// ke host selain
 * loopback (mixed content). ws:// TETAP boleh disimpan dan tetap dicoba (kebutuhan lab
 * lokal, atau situs yang "Insecure content"-nya diizinkan), tapi form memberi peringatan
 * kuning + saran versi wss://. Lihat wssWarning().
 */

export const ENDPOINTS = Object.freeze({
  router: Object.freeze({
    key: "ndn.routerUrl",
    fallback: "",
    example: "ws://10.10.10.2:9696/ws/",
    protocols: ["ws:", "wss:", "https:"], // sama dengan createFace() @ndn/autoconfig
    allowEmpty: true,
  }),
  bridge: Object.freeze({
    key: "ndn.bridgeUrl",
    fallback: "",
    example: "ws://10.10.10.4:5152/ws/",
    protocols: ["ws:", "wss:"], // new WebSocket()
    allowEmpty: true, // kosong = tanpa bridge (mode PPO jatuh ke fallback)
  }),
});

function storage() {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // mis. mode privat / storage diblokir
  }
}

function spec(name) {
  const s = ENDPOINTS[name];
  if (!s) throw new Error(`Endpoint tidak dikenal: ${name}`);
  return s;
}

// =============================================================================
// Mixed content: di halaman HTTPS, ws:// (kecuali ke loopback) biasanya diblokir browser
// =============================================================================

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** true kalau halaman ini dibuka lewat HTTPS (mis. Vercel). */
export function isSecurePage() {
  return typeof location !== "undefined" && location.protocol === "https:";
}

/**
 * Peringatan kalau URL ini ws:// di halaman HTTPS (kemungkinan besar diblokir browser,
 * kecuali ke localhost / 127.0.0.1 / [::1] atau "Insecure content" diizinkan untuk situs
 * ini). null kalau tidak perlu peringatan. Tidak pernah menolak URL.
 * @param {string} url
 * @returns {string|null}
 */
export function wssWarning(url) {
  if (!url || !isSecurePage()) return null;
  let uri;
  try {
    uri = new URL(url);
  } catch {
    return null;
  }
  if (uri.protocol !== "ws:") return null;
  if (LOOPBACK_HOSTS.has(uri.hostname) || uri.hostname.endsWith(".localhost"))
    return null;
  uri.protocol = "wss:";
  return `HTTPS page: the browser will likely block ws:// here unless insecure content is allowed for this site. Prefer wss://, e.g. ${uri.toString()}`;
}

/** @param {"router"|"bridge"} name @returns {string} */
export function getEndpoint(name) {
  const s = spec(name);
  const saved = storage()?.getItem(s.key);
  if (saved == null) return s.fallback;
  if (saved === "" && !s.allowEmpty) return s.fallback;
  return saved;
}

/** @param {"router"|"bridge"} name @returns {boolean} true kalau dari localStorage */
export function isEndpointSaved(name) {
  return storage()?.getItem(spec(name).key) != null;
}

/**
 * Validasi + normalisasi input user. Host[:port] polos -> wss://host/ws/
 * (aturan @ndn/autoconfig); untuk server tanpa TLS ketik ws:// lengkap.
 * @param {"router"|"bridge"} name
 * @param {string} input
 * @returns {{ ok: true, url: string } | { ok: false, error: string }}
 */
export function normalizeEndpoint(name, input) {
  const s = spec(name);
  const raw = String(input ?? "").trim();
  if (raw === "") {
    return s.allowEmpty
      ? { ok: true, url: "" }
      : { ok: false, error: "Address is required." };
  }

  const withScheme = raw.includes("://") ? raw : `wss://${raw}/ws/`;
  let uri;
  try {
    uri = new URL(withScheme);
  } catch {
    return { ok: false, error: "Not a valid URL." };
  }
  if (!s.protocols.includes(uri.protocol)) {
    const allowed = s.protocols.map((p) => `${p}//`).join(", ");
    return {
      ok: false,
      error: `${uri.protocol}// is not supported. Use ${allowed}`,
    };
  }
  if (!uri.hostname) return { ok: false, error: "Host is missing." };
  return { ok: true, url: uri.toString() };
}

// Opsi: jatuh ke testbed publik (autoconfig) kalau router kosong / gagal. Default mati.
const ROUTER_FALLBACK_KEY = "ndn.routerFallback";

/** @returns {boolean} */
export function getRouterFallback() {
  return storage()?.getItem(ROUTER_FALLBACK_KEY) === "1";
}

/** @param {boolean} on */
export function setRouterFallback(on) {
  if (on) storage()?.setItem(ROUTER_FALLBACK_KEY, "1");
  else storage()?.removeItem(ROUTER_FALLBACK_KEY);
}

export function setEndpoint(name, url) {
  storage()?.setItem(spec(name).key, url);
}

export function resetEndpoint(name) {
  storage()?.removeItem(spec(name).key);
}

// =============================================================================
// Form di header
// =============================================================================

const STATUS_TEXT = {
  router: (saved, url) =>
    url
      ? "Saved in this browser."
      : getRouterFallback()
        ? "Not set: using the public testbed."
        : "Not set: no NDN connection until you enter a router.",
  bridge: (saved, url) =>
    url ? "Saved in this browser." : "Not set: PPO modes (A–D) need a bridge.",
};

/**
 * Hubungkan #endpoint-form ke localStorage. Dipanggil SEBELUM koneksi NDN supaya
 * form tetap bisa dipakai walau koneksi menggantung / gagal.
 * Elemen per endpoint: #{name}-input dan #{name}-hint.
 */
export function initEndpointForm() {
  if (typeof document === "undefined") return;
  const form = document.getElementById("endpoint-form");
  if (!form) return;
  const resetBtn = document.getElementById("endpoint-reset");
  const fallbackBox = /** @type {HTMLInputElement|null} */ (
    document.getElementById("router-fallback")
  );
  if (fallbackBox) fallbackBox.checked = getRouterFallback();
  const canStore = storage() !== null;

  const fields = Object.keys(ENDPOINTS)
    .map((name) => ({
      name,
      input: document.getElementById(`${name}-input`),
      hint: document.getElementById(`${name}-hint`),
    }))
    .filter((f) => f.input);

  /** @param {"info"|"warn"|"error"} level */
  const showHint = (f, text, level = "info") => {
    if (!f.hint) return;
    f.hint.textContent = text;
    f.hint.classList.toggle("text-rose-600", level === "error");
    f.hint.classList.toggle("text-amber-700", level === "warn");
    f.hint.classList.toggle("text-[var(--muted)]", level === "info");
  };

  for (const f of fields) {
    const url = getEndpoint(f.name);
    f.input.value = url;
    // Contoh alamat lab lama hanya sebagai placeholder; di HTTPS contohnya wss://
    const example = ENDPOINTS[f.name].example;
    f.input.placeholder = `e.g. ${isSecurePage() ? example.replace(/^ws:/, "wss:") : example}`;
    const warn = wssWarning(url);
    if (!canStore) {
      showHint(f, "localStorage is unavailable, so this will not be saved.", "error");
    } else if (warn) {
      // ws:// tetap dipakai, tapi beri tahu kenapa mungkin gagal di halaman HTTPS
      showHint(f, `${STATUS_TEXT[f.name](isEndpointSaved(f.name), url)} ${warn}`, "warn");
    } else {
      showHint(f, STATUS_TEXT[f.name](isEndpointSaved(f.name), url));
    }
    f.input.addEventListener("input", () =>
      f.input.removeAttribute("aria-invalid"),
    );
  }

  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    // Validasi semua dulu; simpan hanya kalau semuanya valid
    const results = fields.map((f) => ({
      f,
      res: normalizeEndpoint(f.name, f.input.value),
    }));
    let firstBad = null;
    for (const { f, res } of results) {
      if (res.ok) {
        f.input.removeAttribute("aria-invalid");
        // hapus pesan error lama kalau kolom ini sudah benar; ws:// di HTTPS tetap diberi peringatan
        const warn = wssWarning(res.url);
        showHint(f, warn ?? "OK.", warn ? "warn" : "info");
      } else {
        f.input.setAttribute("aria-invalid", "true");
        showHint(f, res.error, "error");
        firstBad ??= f.input;
      }
    }
    if (firstBad) {
      firstBad.focus();
      return;
    }
    if (fallbackBox) setRouterFallback(fallbackBox.checked);
    for (const { f, res } of results) {
      // Nilai default yang tidak diubah tidak ditulis, supaya default di kode tetap berlaku
      const untouchedDefault =
        !isEndpointSaved(f.name) && res.url === ENDPOINTS[f.name].fallback;
      if (!untouchedDefault) setEndpoint(f.name, res.url);
      showHint(f, "Saved. Reloading…");
    }
    location.reload();
  });

  resetBtn?.addEventListener("click", () => {
    for (const f of fields) {
      resetEndpoint(f.name);
      showHint(f, "Cleared. Reloading…");
    }
    setRouterFallback(false);
    location.reload();
  });
}
