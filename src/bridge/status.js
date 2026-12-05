/**
 * Status koneksi AI bridge di header (#bridge-status-dot / #bridge-status-text), terpisah
 * dari badge router NDN.
 *
 * Dua sumber yang mengisi badge:
 *   1. probeBridge(): saat halaman dibuka, buka WebSocket singkat ke alamat bridge, kirim
 *      MODELS_REQUEST, tunggu balasan MODELS, lalu tutup. Sekaligus memeriksa apakah bridge
 *      bisa menjangkau inference server (daftar model kosong = belum).
 *   2. abr-ndnv6 (mode A–D): socket bridge milik run memanggil bridgeOpened / bridgeModels /
 *      bridgeClosed / bridgeError, jadi badge mengikuti koneksi yang benar-benar dipakai.
 */
import { getEndpoint, wssWarning } from "../config/endpoints";

const PROBE_TIMEOUT_MS = 5000;

/** @param {"idle"|"connecting"|"ok"|"warn"|"error"} state */
export function setBridgeStatus(state, text, title = "") {
  if (typeof document === "undefined") return;
  const dot = document.getElementById("bridge-status-dot");
  const label = document.getElementById("bridge-status-text");
  if (dot) {
    dot.className =
      "inline-block w-2 h-2 rounded-full " +
      ({
        connecting: "bg-amber-400 animate-pulse",
        ok: "bg-emerald-500",
        warn: "bg-amber-500",
        error: "bg-rose-500",
      }[state] ?? "bg-gray-400");
  }
  if (label) {
    label.textContent = text;
    label.parentElement?.setAttribute("title", title || text);
  }
}

/**
 * Ringkas balasan MODELS dari bridge.
 * @param {{models?: {model_version: string}[], defaultModel?: string, fetchedAt?: number,
 *          memoLifetimeDefaultMs?: number}} info
 * @param {string|null} [requiredModel] model yang dibutuhkan run aktif
 */
export function describeModels(info, requiredModel = null) {
  const models = (info?.models ?? []).map((m) => m.model_version);
  const lines = [
    `Models: ${models.length ? models.join(", ") : "(none)"}`,
    info?.defaultModel ? `Default model: ${info.defaultModel}` : null,
    info?.memoLifetimeDefaultMs != null ? `Memo lifetime default: ${info.memoLifetimeDefaultMs} ms` : null,
  ].filter(Boolean);
  if (!info?.fetchedAt && models.length === 0) {
    return { state: "warn", text: "Bridge tersambung, server AI belum terjangkau", title: lines.join("\n") };
  }
  if (requiredModel && !models.includes(requiredModel)) {
    return {
      state: "warn",
      text: `Bridge tersambung, model ${requiredModel} tidak dimuat`,
      title: lines.join("\n"),
    };
  }
  return {
    state: "ok",
    text: `Bridge tersambung · ${models.length} model`,
    title: lines.join("\n"),
  };
}

// ---- dipanggil dari abr-ndnv6 ----
export function bridgeConnecting(url) {
  setBridgeStatus("connecting", "Menghubungkan bridge…", url);
}
export function bridgeOpened(url) {
  setBridgeStatus("ok", "Bridge tersambung", url);
}
export function bridgeModels(info, requiredModel, url = "") {
  const d = describeModels(info, requiredModel);
  setBridgeStatus(d.state, d.text, url ? `${url}\n${d.title}` : d.title);
}
export function bridgeClosed(url) {
  setBridgeStatus("error", "Bridge terputus", url);
}
export function bridgeError(url, err) {
  const blocked = wssWarning(url);
  setBridgeStatus(
    "error",
    blocked ? "Bridge ws:// diblokir di HTTPS" : "Bridge tidak bisa dihubungi",
    blocked ?? String(err?.message ?? url),
  );
}

/**
 * Cek bridge sekali saat halaman dibuka. Tidak pernah throw.
 * @returns {Promise<"idle"|"ok"|"warn"|"error">}
 */
export function probeBridge(url = getEndpoint("bridge")) {
  if (!url) {
    setBridgeStatus("idle", "Bridge belum diisi", "Isi AI bridge di panel Configuration (dibutuhkan mode A–D).");
    return Promise.resolve("idle");
  }
  bridgeConnecting(url);

  return new Promise((resolve) => {
    let ws;
    let done = false;
    const finish = (state, text, title) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      setBridgeStatus(state, text, title);
      try {
        ws?.close();
      } catch {}
      resolve(state);
    };
    const timer = setTimeout(
      () => finish("error", "Bridge tidak menjawab", `${url}: tidak ada balasan MODELS dalam ${PROBE_TIMEOUT_MS / 1000} s`),
      PROBE_TIMEOUT_MS,
    );

    try {
      ws = new WebSocket(url);
    } catch (err) {
      // mis. SecurityError: ws:// dari halaman HTTPS
      const blocked = wssWarning(url);
      finish("error", blocked ? "Bridge ws:// diblokir di HTTPS" : "Bridge tidak bisa dihubungi", blocked ?? String(err?.message ?? err));
      return;
    }
    ws.onopen = () => ws.send(JSON.stringify({ type: "MODELS_REQUEST" }));
    ws.onmessage = (msg) => {
      let data;
      try {
        data = JSON.parse(msg.data);
      } catch {
        return;
      }
      if (data?.type !== "MODELS") return;
      const d = describeModels(data);
      finish(d.state, d.text, `${url}\n${d.title}`);
    };
    ws.onerror = () => {
      const blocked = wssWarning(url);
      finish("error", blocked ? "Bridge ws:// diblokir di HTTPS" : "Bridge tidak bisa dihubungi", blocked ?? url);
    };
    ws.onclose = () => finish("error", "Bridge menutup koneksi", url);
  });
}
