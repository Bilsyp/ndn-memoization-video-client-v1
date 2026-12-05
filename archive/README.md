# archive

Kode lama yang **tidak di-import** oleh aplikasi lagi. Disimpan sebagai referensi riwayat
eksperimen; tidak ikut di-bundle Vite dan dikecualikan dari scan Tailwind
(`@source not "../archive"` di `src/style.css`).

Import relatif di file-file ini masih menunjuk ke lokasi lama, jadi file di sini tidak bisa
langsung dijalankan tanpa disesuaikan.

| File | Lokasi lama | Isi |
|---|---|---|
| `abr/abr-ndn.js` | `src/shaka/` | ABR AI + NDN generasi pertama |
| `abr/abr-ndnv2.js` | `src/shaka/` | v2: hybrid NDN memo + AI bridge, obs 7 dimensi |
| `abr/abr-ndnv3.js` | `src/shaka/` | v3 |
| `abr/abr-RL.js` | `src/shaka/` | `RLAiAbrManagerv3`: kerangka ABR RL yang belum punya jalur inferensi (tanpa memo/bridge) |
| `abr/BufferBasedManager.js` | `src/abr/` | BBA dengan hysteresis (acuan buffer-based di `abr-ndnv6`) |
| `abr/simple_abr_manager.js` | `src/abr/` | salinan SimpleAbrManager bawaan Shaka |
| `abr/ewma.js`, `abr/ewma_bandwidth_estimator.js` | `src/abr/` | EWMA untuk `simple_abr_manager` |
| `monitors/StabilityMonitor.js` | `src/ndn/` | monitor konvergensi setelah perubahan jaringan |
| `stats.js` | `src/shaka/` | daftar field statistik Shaka |
