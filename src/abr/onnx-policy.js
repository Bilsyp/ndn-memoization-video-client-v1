/**
 * onnx-policy.js — jalankan model V42 (ONNX) langsung di browser (onnxruntime-web, WASM).
 *
 * Pengganti jalur  client -> bridge -> POST /predict -> ndn-rl  untuk keputusan PPO.
 * Input/output sama dengan server/inference_server.py:
 *   input  "observation"    float32 [1, 6]   (urutan = CONTRACT.OBS_ORDER, tanpa normalisasi tambahan)
 *   output "action_logits"  float32 [1, 4]   aksi = argmax(logits)
 * File model: public/models/v42/<model_version>.onnx (+ _contract.json), disalin dari
 * ndn-rl/models/v42/deploy. Tidak ada cache memo / coalescing: tiap segmen dihitung lokal (<1 ms).
 */
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";

const MODEL_BASE = `${import.meta.env.BASE_URL ?? "/"}models/v42/`;

let ortPromise = null;
function loadOrt() {
  ortPromise ??= import("onnxruntime-web/wasm").then((ort) => {
    ort.env.wasm.wasmPaths = { wasm: wasmUrl };
    ort.env.wasm.numThreads = 1; // model sangat kecil; tanpa SharedArrayBuffer / COOP-COEP
    ort.env.wasm.proxy = false;
    return ort;
  });
  return ortPromise;
}

export class OnnxPolicy {
  constructor(modelVersion) {
    this.modelVersion = modelVersion;
    this.session_ = null;
    this.contract = null;
    this.ready = this._load();
  }

  async _load() {
    const ort = await loadOrt();
    this.ort_ = ort;
    const [session, contract] = await Promise.all([
      ort.InferenceSession.create(`${MODEL_BASE}${this.modelVersion}.onnx`, {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all",
      }),
      fetch(`${MODEL_BASE}${this.modelVersion}_contract.json`).then((r) =>
        r.ok ? r.json() : null,
      ),
    ]);
    this.session_ = session;
    this.contract = contract;
    return this;
  }

  /** @param {number[]} obs 6 nilai sesuai OBS_ORDER */
  async predict(obs) {
    await this.ready;
    const t0 = performance.now();
    const input = new this.ort_.Tensor("float32", Float32Array.from(obs), [1, obs.length]);
    const out = await this.session_.run({ observation: input });
    const logits = Array.from(out.action_logits.data);
    let action = 0;
    for (let i = 1; i < logits.length; i++) if (logits[i] > logits[action]) action = i;
    // softmax hanya untuk log/analisis (confidence & margin); keputusan tetap argmax logits
    const m = Math.max(...logits);
    const e = logits.map((x) => Math.exp(x - m));
    const z = e.reduce((a, b) => a + b, 0);
    const probs = e.map((x) => x / z);
    const sorted = [...probs].sort((a, b) => b - a);
    return {
      action,
      logits,
      probs,
      confidence: sorted[0],
      margin: sorted[0] - (sorted[1] ?? 0),
      inferenceMs: performance.now() - t0,
    };
  }

  dispose() {
    this.session_?.release?.();
    this.session_ = null;
  }
}
