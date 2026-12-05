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

## Router NDN dan AI bridge

Alamat diatur dari form di header halaman dan disimpan di `localStorage` browser
(`src/config/endpoints.js`). Tidak ada `.env`.

**Default keduanya kosong**: halaman tidak menyambung ke mana pun sampai alamat diisi
sendiri, `ws://` atau `wss://`. Alamat lab lama hanya muncul sebagai contoh di placeholder.

| Kolom | Format | Kalau kosong |
|---|---|---|
| Local router | `ws://`, `wss://`, `https://` (HTTP/3), atau host polos (→ `wss://host/ws/`) | Tidak ada koneksi NDN (badge "Router belum diisi"). |
| AI bridge | `ws://`, `wss://` | Tidak ada socket bridge; mode PPO (A–D) memakai keputusan fallback. |
| Fall back to the public NDN testbed | checkbox, default **mati** | Kalau dicentang: dipakai saat router kosong **atau** router gagal dihubungi (badge `(testbed)`). |

Tanpa centang testbed, router yang gagal dihubungi berhenti di badge merah
"Router tidak bisa dihubungi"; tidak pernah pindah diam-diam ke testbed.

**Save & reconnect** menyimpan lalu me-reload halaman; **Reset** mengosongkan kedua alamat
dan mematikan opsi testbed.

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
`src/player/media-player.js`). Memilih mode = run baru dengan ID sendiri.

| Key | Mode | ABR | Bridge |
|---|---|---|---|
| `V42_A` | A: PPO saja | `abr-ndnv6` | ya |
| `V42_B` | B: PPO + governor | `abr-ndnv6` | ya |
| `V42_C` | C: PPO + reuse | `abr-ndnv6` | ya |
| `V42_D` | D: PPO + governor + reuse | `abr-ndnv6` | ya |
| `RATE` | R: rate-based | `abr-ndnv6` | tidak |
| `BUFFER` | BB: buffer-based | `abr-ndnv6` | tidak |
| `RATE_GOV` | RG: rate-based + governor | `abr-ndnv6` | tidak |
| `NDN_RL` | Legacy V39 | `abr-ndnv4` | ya (`wss://bridge.ryvo.fun/ws/`, hardcode) |

Parameter URL:

- `?mode=V42_D` — langsung mulai run dengan mode itu (untuk eksperimen otomatis).
- `?shadow=0..1` — fraksi keputusan reuse yang dicek ulang ke AI (mode C/D).
- `?lifetime=<detik>` — umur memo yang diminta ke bridge (0,5–600).

## Data hasil run

- **Export run as JSON** — ringkasan run (mode, konfigurasi termasuk alamat bridge, log keputusan).
- **Download CSV** di tiap panel — data mentah per monitor (reuse, latency, agreement, governor, QoE).
- Console: `window.ndnLab` (`startRun(key)`, `getRunSummary()`, `downloadRun()`, `player`, `abr`, `run`).

## Struktur

```
src/
├── main.js                  # entry: form endpoint → koneksi NDN → player
├── style.css
├── config/
│   └── endpoints.js         # alamat router & bridge (localStorage) + form header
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
