/**
 * Panel "Configuration": satu kontainer (<details id="config-panel">) yang berisi
 *   - Connection : router, opsi testbed, AI bridge   (endpoints.js, key lama)
 *   - grup setelan eksperimen dari SETTINGS          (settings.js, key ndn.settings)
 * Semua field dibangun dari skema, divalidasi bersama, lalu disimpan ke localStorage.
 * Save & Reset me-reload halaman supaya face NDN, socket bridge, dan run lama dibuang.
 */
import {
  ENDPOINTS,
  getEndpoint,
  getRouterFallback,
  isEndpointSaved,
  isSecurePage,
  normalizeEndpoint,
  resetEndpoint,
  setEndpoint,
  setRouterFallback,
  wssWarning,
} from "./endpoints";
import {
  SETTING_GROUPS,
  SETTINGS,
  changedSettings,
  getSettings,
  resetSettings,
  saveSettings,
  validateSetting,
} from "./settings";

const INPUT_CLS =
  "log w-full rounded-md border border-[var(--rule)] bg-white px-3 py-1.5 text-sm aria-[invalid=true]:border-rose-500";
const FIELDSET_CLS =
  "flex flex-col gap-3 rounded-md border border-[var(--rule)] bg-white/60 p-3 min-w-0";
const LEGEND_CLS = "px-1 text-xs font-semibold uppercase tracking-wide text-[var(--muted)]";

const ENDPOINT_TEXT = {
  router: {
    label: "Local router",
    help: "ws://, wss://, https:// (HTTP/3) or a bare host.",
    status: (url) =>
      url
        ? "Saved in this browser."
        : getRouterFallback()
          ? "Not set: using the public testbed."
          : "Not set: no NDN connection until you enter a router.",
  },
  bridge: {
    label: "AI bridge",
    help: "ws:// or wss://. Needed by PPO · Server and PPO + Memoization · Server modes (with or without Governor).",
    status: (url) => (url ? "Saved in this browser." : "Not set: PPO · Server / Memoization modes need a bridge."),
  },
};

/** @param {HTMLElement|null} el @param {string} text @param {"info"|"warn"|"error"} level */
function setHint(el, text, level = "info") {
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("text-rose-600", level === "error");
  el.classList.toggle("text-amber-700", level === "warn");
  el.classList.toggle("text-[var(--muted)]", level === "info");
}

function formatValue(spec, value) {
  if (value == null) return "";
  return String(value);
}

function defaultLabel(spec) {
  if (spec.type === "bool") return spec.default ? "on" : "off";
  if (spec.default == null) return "bridge default";
  return `${spec.default}${spec.unit ? ` ${spec.unit}` : ""}`;
}

// =============================================================================
// Render
// =============================================================================

function renderEndpointField(name) {
  const t = ENDPOINT_TEXT[name];
  return `
    <div class="flex flex-col gap-1">
      <label for="${name}-input" class="text-sm font-medium">${t.label}</label>
      <input id="${name}-input" name="${name}" type="text" inputmode="url" autocomplete="off"
        spellcheck="false" aria-describedby="${name}-hint ${name}-help" class="${INPUT_CLS}" />
      <p class="text-xs text-[var(--muted)]">
        <span id="${name}-hint" aria-live="polite"></span>
        <span id="${name}-help">${t.help}</span>
      </p>
    </div>`;
}

function renderSettingField(key) {
  const s = SETTINGS[key];
  const id = `set-${key}`;
  const changed = `<span data-changed="${key}" class="hidden ml-1 text-[10px] font-semibold uppercase text-[var(--src-ai)]">changed</span>`;
  if (s.type === "bool") {
    return `
      <div class="flex flex-col gap-1">
        <label class="flex items-center gap-2 text-sm font-medium w-fit">
          <input id="${id}" name="${key}" type="checkbox" class="accent-[var(--ink)]"
            aria-describedby="${id}-hint" />
          ${s.label}${changed}
        </label>
        <p class="text-xs text-[var(--muted)]">
          <span id="${id}-hint" aria-live="polite"></span>
          <span>${s.help} Default ${defaultLabel(s)}.</span>
        </p>
      </div>`;
  }
  // Setelan nullable (mis. memo lifetime) sudah menjelaskan default-nya di teks bantuan
  const defaultNote = s.default == null ? "" : ` Default ${defaultLabel(s)}.`;
  return `
    <div class="flex flex-col gap-1">
      <label for="${id}" class="text-sm font-medium">${s.label}${changed}</label>
      <div class="flex items-center gap-2">
        <input id="${id}" name="${key}" type="text" inputmode="decimal" autocomplete="off"
          aria-describedby="${id}-hint" class="${INPUT_CLS} num" />
        ${s.unit ? `<span class="text-xs text-[var(--muted)] shrink-0">${s.unit}</span>` : ""}
      </div>
      <p class="text-xs text-[var(--muted)]">
        <span id="${id}-hint" aria-live="polite"></span>
        <span>${s.help}${defaultNote}</span>
      </p>
    </div>`;
}

function renderForm() {
  const groups = SETTING_GROUPS.map((g) => {
    const keys = Object.keys(SETTINGS).filter((k) => SETTINGS[k].group === g.id);
    return `
      <fieldset class="${FIELDSET_CLS}">
        <legend class="${LEGEND_CLS}">${g.title}</legend>
        ${keys.map(renderSettingField).join("")}
      </fieldset>`;
  }).join("");

  return `
    <div class="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-4 gap-4">
      <fieldset class="${FIELDSET_CLS}">
        <legend class="${LEGEND_CLS}">Connection</legend>
        ${renderEndpointField("router")}
        <label class="flex items-center gap-2 text-xs text-[var(--muted)] w-fit -mt-1">
          <input id="router-fallback" name="router-fallback" type="checkbox" class="accent-[var(--ink)]" />
          Fall back to the public NDN testbed (if empty or unreachable)
        </label>
        ${renderEndpointField("bridge")}
      </fieldset>
      ${groups}
    </div>
    <div class="flex flex-wrap items-center justify-between gap-3 mt-4">
      <p id="config-status" class="text-xs text-[var(--muted)]" aria-live="polite"></p>
      <div class="flex items-center gap-2">
        <button id="config-reset" type="button"
          class="rounded-md border border-[var(--rule)] text-[var(--muted)] text-sm px-3 py-1.5 hover:bg-[var(--paper)]"
          title="Clear the addresses, the testbed option and every setting">
          Reset all
        </button>
        <button type="submit"
          class="rounded-md bg-[var(--ink)] text-white text-sm font-medium px-3 py-1.5 hover:bg-[#2a3644] transition-colors">
          Save &amp; reload
        </button>
      </div>
    </div>`;
}

function summaryText(values) {
  const short = (u) => (u ? u.replace(/^(wss?|https):\/\//, "").replace(/\/ws\/?$/, "") : "not set");
  const router = getEndpoint("router");
  const routerText = router
    ? `${router.startsWith("ws:") ? "ws" : router.startsWith("https:") ? "h3" : "wss"} ${short(router)}`
    : getRouterFallback()
      ? "testbed"
      : "not set";
  const changed = changedSettings(values).length;
  return [
    `Router: ${routerText}`,
    `Bridge: ${short(getEndpoint("bridge"))}`,
    `Memo: ${values.memoMustBeFresh ? "MustBeFresh" : "no MustBeFresh"}, ${values.memoInterestLifetimeMs} ms`,
    changed ? `${changed} setting${changed > 1 ? "s" : ""} changed` : "defaults",
  ].join(" · ");
}

// =============================================================================
// Init
// =============================================================================

/**
 * Pasang panel ke #config-panel / #config-form. Dipanggil SEBELUM koneksi NDN supaya
 * tetap bisa dipakai walau koneksi menggantung / gagal.
 */
export function initConfigPanel() {
  if (typeof document === "undefined") return;
  const panel = /** @type {HTMLDetailsElement|null} */ (document.getElementById("config-panel"));
  const form = document.getElementById("config-form");
  if (!panel || !form) return;
  form.innerHTML = renderForm();

  const statusEl = document.getElementById("config-status");
  const summaryEl = document.getElementById("config-summary");
  const fallbackBox = /** @type {HTMLInputElement} */ (document.getElementById("router-fallback"));
  const canStore = (() => {
    try {
      return typeof localStorage !== "undefined";
    } catch {
      return false;
    }
  })();

  // ---- isi nilai awal ----
  const values = getSettings();
  fallbackBox.checked = getRouterFallback();

  const endpointFields = Object.keys(ENDPOINTS).map((name) => ({
    name,
    input: /** @type {HTMLInputElement} */ (document.getElementById(`${name}-input`)),
    hint: document.getElementById(`${name}-hint`),
  }));
  for (const f of endpointFields) {
    const url = getEndpoint(f.name);
    const example = ENDPOINTS[f.name].example;
    f.input.value = url;
    f.input.placeholder = `e.g. ${isSecurePage() ? example.replace(/^ws:/, "wss:") : example}`;
    const warn = wssWarning(url);
    if (warn) setHint(f.hint, `${ENDPOINT_TEXT[f.name].status(url)} ${warn}`, "warn");
    else setHint(f.hint, ENDPOINT_TEXT[f.name].status(url));
    f.input.addEventListener("input", () => f.input.removeAttribute("aria-invalid"));
  }

  const settingFields = Object.keys(SETTINGS).map((key) => ({
    key,
    spec: SETTINGS[key],
    input: /** @type {HTMLInputElement} */ (document.getElementById(`set-${key}`)),
    hint: document.getElementById(`set-${key}-hint`),
    badge: form.querySelector(`[data-changed="${key}"]`),
  }));
  const readRaw = (f) => (f.spec.type === "bool" ? f.input.checked : f.input.value);
  const markChanged = (f) => {
    const res = validateSetting(f.key, readRaw(f));
    const changed = res.ok ? res.value !== f.spec.default : true;
    f.badge?.classList.toggle("hidden", !changed);
  };
  for (const f of settingFields) {
    if (f.spec.type === "bool") f.input.checked = Boolean(values[f.key]);
    else {
      f.input.value = formatValue(f.spec, values[f.key]);
      f.input.placeholder = f.spec.default == null ? "bridge default" : String(f.spec.default);
    }
    markChanged(f);
    const onChange = () => {
      f.input.removeAttribute("aria-invalid");
      setHint(f.hint, "");
      markChanged(f);
    };
    f.input.addEventListener("input", onChange);
    f.input.addEventListener("change", onChange);
  }

  const nChanged = changedSettings(values).length;
  if (statusEl) {
    setHint(
      statusEl,
      canStore
        ? `Stored in this browser (localStorage). URL parameters ?shadow= and ?lifetime= override these.${nChanged ? ` ${nChanged} changed from default.` : ""}`
        : "localStorage is unavailable, so nothing will be saved.",
      canStore ? "info" : "error",
    );
  }
  if (summaryEl) summaryEl.textContent = summaryText(values);
  // Buka panel kalau belum ada router sama sekali (pertama kali dipakai)
  if (!getEndpoint("router") && !getRouterFallback()) panel.open = true;

  // ---- simpan ----
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    let firstBad = null;
    const bad = (input, hint, error) => {
      input.setAttribute("aria-invalid", "true");
      setHint(hint, error, "error");
      firstBad ??= input;
    };

    const endpointResults = endpointFields.map((f) => {
      const res = normalizeEndpoint(f.name, f.input.value);
      if (!res.ok) bad(f.input, f.hint, res.error);
      else {
        f.input.removeAttribute("aria-invalid");
        const warn = wssWarning(res.url);
        setHint(f.hint, warn ?? "OK.", warn ? "warn" : "info");
      }
      return { f, res };
    });

    const newValues = {};
    for (const f of settingFields) {
      const res = validateSetting(f.key, readRaw(f));
      if (!res.ok) bad(f.input, f.hint, res.error);
      else {
        f.input.removeAttribute("aria-invalid");
        newValues[f.key] = res.value;
      }
    }

    if (firstBad) {
      panel.open = true;
      setHint(statusEl, "Fix the highlighted fields, nothing was saved.", "error");
      firstBad.focus();
      return;
    }

    for (const { f, res } of endpointResults) {
      // Nilai default yang tidak diubah tidak ditulis, supaya default di kode tetap berlaku
      const untouchedDefault = !isEndpointSaved(f.name) && res.url === ENDPOINTS[f.name].fallback;
      if (!untouchedDefault) setEndpoint(f.name, res.url);
    }
    setRouterFallback(fallbackBox.checked);
    saveSettings(newValues);
    setHint(statusEl, "Saved. Reloading…");
    location.reload();
  });

  document.getElementById("config-reset")?.addEventListener("click", () => {
    for (const name of Object.keys(ENDPOINTS)) resetEndpoint(name);
    setRouterFallback(false);
    resetSettings();
    setHint(statusEl, "Cleared. Reloading…");
    location.reload();
  });
}
