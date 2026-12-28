# NDN ABR Lab — video client

Web client untuk eksperimen ABR (adaptive bitrate) di atas **Named Data Networking**.
Video DASH diambil lewat NDN (Shaka Player + plugin `ndn:`), keputusan bitrate dibuat oleh
model PPO (V42) lewat AI bridge, dan keputusan yang sama bisa **di-reuse** lewat cache NDN
(`/ndn/memo`) supaya tidak selalu bertanya ke AI.

```
browser (repo ini) ──NDN──► router NFD ◄──NDN── producer video (/test/source-test)
       │                        ▲
       └──WebSocket──► ndn-bridge-server ──HTTP──► ndn-rl (inference server)
                               └──publish /ndn/memo/...
```

Repo terkait: [`ndn-bridge-server`](https://github.com/Bilsyp/ndn-bridge-server),
[`ndn-rl`](https://github.com/Bilsyp/ndn-rl).

## Menjalankan

Butuh Node.js 22+ (paket `@ndn/*` mensyaratkan `^22.11` / `^23.6`).

```bash
npm install
npm run dev       # http://localhost:5173
npm run build     # hasil di dist/
npm run preview   # sajikan dist/ secara lokal
```

## Panel Configuration

Semua yang bisa diatur ada di satu panel **Configuration** di bawah judul halaman
(`src/config/config-panel.js`). Panel terbuka otomatis kalau router belum diisi; saat
tertutup, barisnya menampilkan ringkasan (router, bridge, memo, jumlah setelan yang diubah).
Semua nilai disimpan di `localStorage` browser. Tidak ada `.env`.

**Save & reload** memvalidasi semua kolom sekaligus (kolom yang salah ditandai merah dan
tidak ada yang disimpan), lalu me-reload halaman. **Reset all** mengosongkan alamat, opsi
testbed, dan semua setelan. Setelan yang beda dari default diberi label *changed*.

### Router NDN dan AI bridge

Key `localStorage`: `ndn.routerUrl`, `ndn.bridgeUrl`, `ndn.routerFallback`
(`src/config/endpoints.js`).

**Default keduanya kosong**: halaman tidak menyambung ke mana pun sampai alamat diisi
sendiri, `ws://` atau `wss://`. Alamat lab lama hanya muncul sebagai contoh di placeholder.

| Kolom | Format | Kalau kosong |
|---|---|---|
| Local router | `ws://`, `wss://`, `https://` (HTTP/3), atau host polos (→ `wss://host/ws/`) | Tidak ada koneksi NDN (badge "Router belum diisi"). |
| AI bridge | `ws://`, `wss://` | Tidak ada socket bridge; mode PPO (A–D) memakai keputusan fallback. |
| Fall back to the public NDN testbed | checkbox, default **mati** | Kalau dicentang: dipakai saat router kosong **atau** router gagal dihubungi (badge `(testbed)`). |

Tanpa centang testbed, router yang gagal dihubungi berhenti di badge merah
"Router tidak bisa dihubungi"; tidak pernah pindah diam-diam ke testbed.

### Status di header

Kanan atas ada dua badge:

- **Router**: face NDN yang benar-benar dipakai (`(testbed)` kalau lewat testbed publik).
- **Bridge**: dicek sekali saat halaman dibuka (WebSocket singkat + `MODELS_REQUEST`), lalu
  mengikuti socket bridge milik run PPO (A–D). Arahkan kursor ke badge untuk melihat alamat
  dan daftar model.

| Badge Bridge | Arti |
|---|---|
| Bridge belum diisi (abu-abu) | Alamat bridge kosong |
| Bridge tersambung · N model (hijau) | Bridge hidup dan menjangkau inference server |
| …server AI belum terjangkau (kuning) | Bridge hidup tapi daftar model kosong (ndn-rl mati / `AI_SERVER_URL` salah) |
| …model X tidak dimuat (kuning) | Model yang dibutuhkan run aktif tidak ada di inference server |
| Bridge tidak bisa dihubungi / tidak menjawab / ws:// diblokir di HTTPS (merah) | Koneksi gagal, tidak ada balasan dalam 5 s, atau mixed content |
| Bridge terputus (merah) | Socket run aktif tertutup dari sisi bridge |

### Setelan eksperimen

Key `localStorage`: `ndn.settings` (JSON, hanya nilai yang beda dari default;
`src/config/settings.js`). Default = perilaku sebelum panel ini ada.

| Grup | Setelan | Default | Dipakai di |
|---|---|---|---|
| Decision memo (C/D) | MustBeFresh pada Interest lookup memo | on | `abr-ndnv6` |
| | Interest lifetime lookup memo | 100 ms (10–10000) | `abr-ndnv6` |
| | Memo lifetime (umur keputusan yang di-publish bridge) | kosong = default bridge 5 s (0,5–600 s) | dikirim ke bridge |
| | Shadow rate | 1 (0–1) | `abr-ndnv6` |
| Video segments | MustBeFresh pada Interest segmen | off | `shaka-ndn-plugin` |
| | Interest lifetime setelah RTO (lifetime = RTO + nilai ini) | 1000 ms (50–30000) | `shaka-ndn-plugin` |
| | Retransmisi per segmen | 4 (0–30) | `shaka-ndn-plugin` |
| | Request paralel | 4 (1–16) | `shaka-ndn-plugin` |
| AI bridge timing (A–D) | AI timeout | 2500 ms (100–10000) | `abr-ndnv6` |
| | Jarak minimum antar request AI | 1000 ms (0–10000) | `abr-ndnv6` |

Interest metadata video (RDR) selalu memakai MustBeFresh sesuai protokolnya; opsi
MustBeFresh video hanya berlaku untuk segmen.

Prioritas nilai: parameter URL (`?shadow=`, `?lifetime=`) > setelan panel > default.
Parameter URL sengaja menang supaya run otomatis tetap reproducible.

### `ws://` vs `wss://`

`ws://` tetap boleh dipakai (mis. lab lokal lewat `npm run dev` di `http://localhost`).
Untuk halaman **HTTPS** (mis. Vercel), `wss://` sangat dianjurkan: browser biasanya
memblokir `ws://` dari halaman HTTPS (*mixed content*), kecuali ke `localhost` /
`127.0.0.1` atau kalau "Insecure content" diizinkan untuk situs itu.

Di halaman HTTPS, alamat `ws://` tetap bisa disimpan dan tetap dicoba, tapi kolomnya diberi
**peringatan kuning** berisi saran versi `wss://`-nya, dan placeholder menampilkan contoh
`wss://`. Kalau ditolak browser, router berhenti di "Router tidak bisa dihubungi" (atau ke
testbed kalau opsinya dicentang), dan bridge tidak tersambung. Run tidak gagal.

Untuk `wss://`, nama host di alamat harus cocok dengan sertifikat server, dan sertifikatnya
harus dipercaya browser.

## Mode eksperimen

Semua mode memutar video yang sama (`ndn:/test/source-test/playlist.mpd`,
`src/player/media-player.js`). Memilih mode = run baru dengan ID sendiri, memakai **player
Shaka baru** (yang lama di-destroy), sehingga ABR, statistik, dan state transport mulai dari nol.

- Mode bisa diganti kapan saja, termasuk saat run sebelumnya masih memuat; run lama
  dibatalkan dan run baru langsung dimulai.
- Kalau NDN belum tersambung, run tidak dimulai: info run menampilkan pesannya dan panel
  Configuration terbuka. Mode tetap tercatat di `?mode=`, jadi setelah router disimpan run
  itu langsung jalan.

Nama file download mengikuti label: `run_PPO+G_Browser_<waktu>.json`, `run_Rate+G_<waktu>.json`. Export JSON run memakai nama yang sama: `abr.meta.modeLabel`, `abr.stats.modeLabel`, `mode_label` dan
`route` (`server` | `ndn` | `browser`) di tiap keputusan, `abr.meta.playerMode` (key dropdown). `mode.key`
(A/B/C/D/AL/BL untuk v6, R/RG untuk abr-rate-based, BB untuk abr-buffer-based) tetap ada sebagai kode internal, dan `?abr=` masih memakai kode itu.

Format label: `[Pemilih] · [Jalur]`, `+G` = pakai pengaman (governor). Jalur: Server (inference
server via bridge), NDN (keputusan dipakai ulang lewat memo NDN), Browser (ONNX di browser).

| Key | Label (dropdown) | ABR | Bridge |
|---|---|---|---|
| `V42_A` | PPO · Server | `abr-ndnv6` | ya |
| `V42_B` | PPO+G · Server | `abr-ndnv6` | ya |
| `V42_C` | PPO · NDN | `abr-ndnv6` | ya |
| `V42_D` | PPO+G · NDN | `abr-ndnv6` | ya |
| `V42_A_LOCAL` | PPO · Browser | `abr-ndnv6` | tidak |
| `V42_B_LOCAL` | PPO+G · Browser | `abr-ndnv6` | tidak |
| `RATE` | Rate | `abr-rate-based` | tidak |
| `BUFFER` | Buffer | `abr-buffer-based` | tidak |
| `RATE_GOV` | Rate+G | `abr-rate-based` | tidak |
| `ROBUST_MPC` | RobustMPC | `abr-robust-mpc` | tidak |
| `BOLA` | BOLA-BASIC | `abr-bola` | tidak |
| `BOLA_GP5` | BOLA-BASIC gp=5 | `abr-bola` | tidak |
| `NDN_RL` | Legacy V39 | `abr-ndnv4` | ya (`wss://bridge.ryvo.fun/ws/`, hardcode) |

**RobustMPC** (`ROBUST_MPC`, `src/abr/abr-robust-mpc.js`, inti di `src/abr/robust-mpc/`): MPC 5 segmen dengan ukuran segmen asli
(`segment_sizes.json`, 47 segmen × 240/360/480/720p dari `playlist.mpd`) dan estimator sendiri (harmonic mean 5 sampel / (1 + error maks)),
bukan EWMA shared. Tanpa governor dan tanpa bridge. Action index = posisi di `[240, 360, 480, 720]` (bukan Representation ID MPD:
240p=1, 360p=4, 480p=3, 720p=2); dipetakan lewat tinggi video, dan `setVariants` memberi warning kalau urutan bandwidth tidak sama.
Sampel diambil dari `segmentDownloaded` (nomor segmen dan tinggi di-parse dari `request.uris`). Kalau ukuran byte tidak sama dengan
`segment_sizes.json`, sampel tetap dipakai tapi dihitung di `counters.sizeMismatch` dan dicetak warning (video bukan file yang sama).
Data dibuat ulang dengan `segment_sizes.py`.
Catatan pencatatan: ini RobustMPC versi client; `lat_total_ms` dan `lat_inference_ms` di decision log masih di-hardcode `null` (latensi keputusan belum diukur).

**BOLA-BASIC** (`BOLA`, `BOLA_GP5`, `src/abr/abr-bola.js`): Spiteri et al. (INFOCOM 2016) Eq. 9, keputusan murni dari buffer.
Per segmen memilih bitrate yang memaksimalkan `(Vp·(u_i + gp) − Q) / S_i` dengan `u_i = ln(b_i / b_240p)` dan `S_i` = bitrate nominal MPD
(0.40 / 0.71 / 1.40 / 2.90 Mbps). `Vp = bufferTargetS / (u_max + gp)`, jadi ambang WAIT bitrate tertinggi = 30 dtk = `bufferingGoal`.
- `BOLA`: `gp` diturunkan seperti `BolaRule.js` dash.js (terendah pada buffer 10 dtk, tertinggi pada 30 dtk): `gp ≈ 0.99`, `Vp ≈ 10.1`,
  titik pindah 240→360→480→720p di buffer ≈ 2.5 / 8.7 / 15.8 dtk.
- `BOLA_GP5`: `gp = 5` tetap (`Vp ≈ 4.30`), titik pindah ≈ 18.3 / 20.9 / 23.9 dtk (lebih konservatif, startup lebih lambat).
WAIT hanya rekomendasi (tercatat di decision log); Shaka tetap mengatur permintaan lewat `bufferingGoal` (jaga ≥ 30; ada warning kalau lebih kecil).
Tidak ada placeholder buffer, penjaga osilasi, startup berbasis throughput, atau abandon (itu BOLA-E/O dash.js). EWMA hanya untuk telemetri.

Parameter URL:

- `?mode=V42_D` — langsung mulai run dengan mode itu (untuk eksperimen otomatis).
- `?shadow=0..1` — fraksi keputusan reuse yang dicek ulang ke AI (mode C/D); di mode lokal (AL/BL)
  = fraksi keputusan ONNX client yang dibanding model server (default mati).
- `?lifetime=<detik>` — umur memo yang diminta ke bridge (0,5–600).

### Inferensi lokal (ONNX di browser)

Pilih `AL` / `BL` di dropdown Experiment mode (`?mode=V42_A_LOCAL` / `V42_B_LOCAL`), atau tambahkan
`?infer=local` pada URL mode A–D (mis. `?abr=B&infer=local`), supaya model V42 dijalankan langsung di
browser lewat `onnxruntime-web` (`src/abr/onnx-policy.js`), tanpa bridge, WebSocket, atau
inference server. Obs, governor V41c, dan estimator tetap kode yang sama; hanya sumber aksi yang
berubah (`source: "onnx"` di export). Reuse (memo NDN) otomatis mati karena bergantung pada bridge.

**Shadow di mode lokal** (opt-in): tambahkan `?shadow=0..1` (mis. `?mode=V42_B_LOCAL&shadow=0.2`).
Obs yang sama dikirim ke model server lewat bridge sebagai request shadow (tidak memengaruhi
keputusan), lalu aksi ONNX client dibanding aksi server dan dicatat di Agreement monitor
(`reuseSource: "onnx_local"`). Berguna untuk memastikan paritas client vs server. Hanya shadow ini
yang membuka WebSocket ke bridge; tanpa `?shadow=` mode lokal tidak butuh bridge. Karena
bridge/server harus hidup, run dengan shadow tidak lagi murni client-only.
Tanpa parameter (atau `?infer=bridge`) jalur lama tidak berubah. File model ada di
`public/models/v42/` (salinan `ndn-rl/models/v42/deploy`; ganti file ini kalau model di-retrain).
Runtime WASM (~15 MB) hanya diunduh saat mode lokal dipakai.

## Data hasil run

- **Export run as JSON** — ringkasan run: mode, snapshot panel Configuration saat run dimulai
  (`run.settings`, `run.endpoints`), konfigurasi ABR efektif (`abr.meta.config`), opsi transport
  video (`transport.options`), dan log keputusan.
- **Download CSV** di tiap panel — data mentah per monitor (reuse, latency, agreement, governor, QoE).
- Console: `window.ndnLab` (`startRun(key)`, `getRunSummary()`, `downloadRun()`, `player`, `abr`, `run`).

## Struktur

```
src/
├── main.js                  # entry: form endpoint → koneksi NDN → player
├── style.css
├── bridge/
│   └── status.js            # badge Bridge di header: cek saat load + status socket run
├── config/
│   ├── config-panel.js      # panel Configuration (UI, validasi, simpan/reset)
│   ├── endpoints.js         # alamat router & bridge + opsi testbed (localStorage)
│   └── settings.js          # skema setelan eksperimen + default (localStorage)
├── ndn/                     # transport NDN
│   ├── connect.js           # koneksi ke router (manual → autoconfig)
│   ├── shaka-ndn-plugin.js  # scheme plugin ndn: untuk Shaka (RDR + segmented fetch)
│   └── index.js
├── player/
│   ├── media-player.js      # Shaka Player, daftar mode, siklus run, export
│   └── index.js
├── abr/                     # algoritma ABR yang dipakai
│   ├── abr-ndnv6.js         # V42: PPO / rate / buffer, governor, reuse memo
│   ├── abr-ndnv4.js         # legacy V39
│   ├── ewma-estimator.js    # estimator bandwidth untuk abr-ndnv4
│   └── ewma.js
└── monitors/                # panel UI + CSV
    ├── AgreementMonitor.js  # reuse vs AI
    ├── GovernorMonitor.js
    ├── LatencyMonitor.js
    ├── MemoStatsManager.js  # decision reuse
    └── QoEMonitor.js
archive/                     # kode lama yang tidak di-import lagi (lihat archive/README.md)
public/favicon.svg           # disalin apa adanya ke dist/
index.html                   # layout halaman (Tailwind)
vite.config.js
```

## Deploy

Project Vercel `ndn-memoization-video-client-v1` terhubung ke repo ini: push ke `main` →
production, push ke branch lain → preview. Ingat batasan `ws://` di HTTPS di atas.
