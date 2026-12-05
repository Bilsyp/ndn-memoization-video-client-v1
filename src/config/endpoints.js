/**
 * Alamat endpoint yang bisa diganti dari UI dan disimpan di localStorage.
 *
 *   router  router NDN lokal (src/ndn/connect.js)   "" = autoconfig
 *   bridge  AI bridge / inference (abr-ndnv6.js)    wajib diisi
 *
 * Kalau key belum ada di localStorage, dipakai `fallback`. Form #endpoint-form di header
 * menulis ke sini lalu me-reload halaman, supaya face NDN, socket bridge, dan run lama
 * dibuang dan run berikutnya bersih di alamat yang baru.
 *
 * Di halaman HTTPS, ws:// ke host selain loopback ditolak (mixed content): form tidak mau
 * menyimpannya, nilai lama ditandai merah, router tidak jatuh diam-diam ke testbed, dan
 * socket bridge tidak dibuka. Lihat blockedReason().
 */

export const ENDPOINTS = Object.freeze({
  router: Object.freeze({
    key: "ndn.routerUrl",
    fallback: "ws://10.10.10.2:9696/ws/",
    protocols: ["ws:", "wss:", "https:"], // sama dengan createFace() @ndn/autoconfig
    allowEmpty: true,
  }),
  bridge: Object.freeze({
    key: "ndn.bridgeUrl",
    fallback: "ws://10.10.10.4:5152/ws/",
    protocols: ["ws:", "wss:"], // new WebSocket()
    allowEmpty: false,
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
// Mixed content: halaman HTTPS tidak boleh membuka ws:// (kecuali ke loopback)
// =============================================================================

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** true kalau halaman ini dibuka lewat HTTPS (mis. Vercel). */
export function isSecurePage() {
  return typeof location !== "undefined" && location.protocol === "https:";
}

/**
 * Alasan URL ini pasti diblokir browser, atau null kalau boleh.
 * Browser memblokir ws:// dari halaman HTTPS, kecuali ke localhost / 127.0.0.1 / [::1].
 * @param {string} url
 * @returns {string|null}
 */
export function blockedReason(url) {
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
  return `This page is served over HTTPS, so the browser blocks ws://. Use wss://, e.g. ${uri.toString()}`;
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
  const url = uri.toString();
  const blocked = blockedReason(url);
  if (blocked) return { ok: false, error: blocked };
  return { ok: true, url };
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
    !saved
      ? "Default."
      : url
        ? "Saved in this browser."
        : "Auto-discover, saved in this browser.",
  bridge: (saved) => (saved ? "Saved in this browser." : "Default."),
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
  const canStore = storage() !== null;

  const fields = Object.keys(ENDPOINTS)
    .map((name) => ({
      name,
      input: document.getElementById(`${name}-input`),
      hint: document.getElementById(`${name}-hint`),
    }))
    .filter((f) => f.input);

  const showHint = (f, text, isError = false) => {
    if (!f.hint) return;
    f.hint.textContent = text;
    f.hint.classList.toggle("text-rose-600", isError);
    f.hint.classList.toggle("text-[var(--muted)]", !isError);
  };

  for (const f of fields) {
    const url = getEndpoint(f.name);
    f.input.value = url;
    f.input.placeholder = ENDPOINTS[f.name].allowEmpty
      ? "empty = auto-discover"
      : isSecurePage()
        ? "wss://host:port/ws/"
        : ENDPOINTS[f.name].fallback;
    const blocked = blockedReason(url);
    if (blocked) {
      // Nilai tersimpan / default yang tidak akan pernah tersambung di halaman HTTPS
      f.input.setAttribute("aria-invalid", "true");
      showHint(f, blocked, true);
    } else {
      showHint(
        f,
        canStore
          ? STATUS_TEXT[f.name](isEndpointSaved(f.name), url)
          : "localStorage is unavailable, so this will not be saved.",
        !canStore,
      );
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
        showHint(f, "OK."); // hapus pesan error lama kalau kolom ini sudah benar
      } else {
        f.input.setAttribute("aria-invalid", "true");
        showHint(f, res.error, true);
        firstBad ??= f.input;
      }
    }
    if (firstBad) {
      firstBad.focus();
      return;
    }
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
      showHint(f, "Back to the default. Reloading…");
    }
    location.reload();
  });
}
