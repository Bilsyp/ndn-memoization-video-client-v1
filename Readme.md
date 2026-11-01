# NDN Video Streaming Player

Aplikasi streaming video modern yang menggabungkan **Shaka Player** dengan teknologi **Named Data Networking (NDN)** untuk memberikan pengalaman pemutaran video berkualitas tinggi dengan adaptif bitrate management dan monitoring QoE yang komprehensif.

## 🎯 Fitur Utama

### 1. **Shaka Player Integration**

- Pemutaran video DASH/HLS yang handal
- Dukungan untuk berbagai format codec
- UI kontrol video yang lengkap dan responsif

### 2. **NDN Plugin**

- Integrasi layer transportasi NDN untuk distribusi konten
- Mendukung Named Data Networking untuk pengambilan data berbasis nama
- Optimasi untuk low-latency streaming

### 3. **Adaptive Bitrate (ABR) Management**

- **Simple ABR Manager**: Manajemen bitrate sederhana dengan bandwidth estimation
- **EWMA (Exponentially Weighted Moving Average)**:
  - Estimasi bandwidth intelligent menggunakan algoritma EWMA
  - Prediksi adaptif untuk switching quality
- **Buffer-Based Manager**: Optimasi berdasarkan ukuran buffer
- Dukungan untuk multiple streaming strategies (ABR v1, v2, v3)

### 4. **Quality of Experience (QoE) Monitoring**

- **QoE Monitor**: Tracking metrik pengalaman pengguna
- **Latency Monitor**: Monitoring latensi real-time
- **Stability Monitor**: Deteksi fluktuasi kualitas
- **Memo Stats Manager**: Penyimpanan dan analisis statistik

### 5. **Responsive Design**

- Desain modern dengan Tailwind CSS
- Interface yang user-friendly dan responsif

## 📦 Teknologi yang Digunakan

### Core Dependencies

- **Shaka Player** (v5.0.8): Player DASH/HLS profesional
- **NDN Libraries** (@ndn/\*): Named Data Networking stack
  - @ndn/autoconfig
  - @ndn/packet
  - @ndn/quic-transport
  - @ndn/rdr
  - @ndn/segmented-object
- **Vite**: Build tool dan dev server
- **Tailwind CSS**: Utility-first CSS framework
- **PapaParse**: CSV parsing library
- **p-queue**: Promise queue untuk concurrency management
- **hirestime**: High-resolution timing

## 🚀 Memulai

### Prerequisites

- Node.js (v16 atau lebih tinggi)
- npm atau yarn

### Instalasi

```bash
# Clone repository
git clone <repository-url>
cd project

# Install dependencies
npm install
```

### Development Server

```bash
npm run dev
```

Server akan berjalan di `http://localhost:5173` dengan hot module reloading.

### Production Build

```bash
npm run build
```

Output akan di-generate di folder `dist/`.

### Preview Build

```bash
npm run preview
```

## 📁 Struktur Project

```
src/
├── main.js                 # Entry point aplikasi
├── style.css               # Global styling
│
├── abr/                    # Adaptive Bitrate Management
│   ├── BufferBasedManager.js       # ABR berbasis buffer
│   ├── simple_abr_manager.js       # Simple ABR strategy
│   ├── ewma.js                     # EWMA algorithm
│   ├── ewma_bandwidth_estimator.js # Bandwidth estimation
│
├── ndn/                    # NDN Integration & Monitoring
│   ├── connect.js          # NDN connection setup
│   ├── shaka-ndn-plugin.js # Shaka-NDN integration
│   ├── LatencyMonitor.js    # Latency tracking
│   ├── QoEMonitor.js        # Quality of Experience tracking
│   ├── StabilityMonitor.js  # Stability analysis
│   └── MemoStatsManager.js  # Statistics management
│
└── shaka/                  # Shaka Player & Media
    ├── media-player.js     # Media player initialization
    ├── abr-ndn.js          # NDN ABR strategy v1
    ├── abr-ndnv2.js        # NDN ABR strategy v2
    ├── abr-ndnv3.js        # NDN ABR strategy v3
    ├── Ewma_Estimator.js    # EWMA estimator implementation
    └── stats.js            # Player statistics
```

## 🔧 Konfigurasi

### Vite Configuration

Lihat `vite.config.js` untuk konfigurasi Vite, termasuk plugin Tailwind CSS.

### Main Entry Point

`src/main.js` menginisialisasi:

1. Koneksi NDN
2. Media player dengan styling

## 📊 Monitoring & Analytics

Aplikasi ini dilengkapi dengan sistem monitoring komprehensif:

- **QoE Metrics**: Tracking kepuasan pengguna
- **Latency Metrics**: Monitoring delay jaringan
- **Stability Metrics**: Deteksi buffer underrun dan quality switches
- **Statistics**: Penyimpanan data untuk analisis post-session

## 💡 Use Cases

- Streaming video live dan on-demand melalui jaringan NDN
- Penelitian dan pengembangan aplikasi streaming adaptif
- Testing berbagai strategi ABR
- Monitoring kualitas video secara real-time
- Analisis performa jaringan NDN

## 📝 Development Notes

### Adding New ABR Strategies

1. Buat file baru di `src/abr/`
2. Implementasikan interface ABR manager
3. Export dan integrasikan di `src/shaka/index.js`

### Extending Monitoring

1. Buat monitor baru di `src/ndn/`
2. Hubungkan dengan `MemoStatsManager` untuk penyimpanan data
3. Integrasikan di media player initialization

## 🤝 Contributing

Untuk berkontribusi pada proyek ini:

1. Fork repository
2. Buat branch fitur (`git checkout -b feature/AmazingFeature`)
3. Commit perubahan (`git commit -m 'Add some AmazingFeature'`)
4. Push ke branch (`git push origin feature/AmazingFeature`)
5. Buat Pull Request

## 📄 Lisensi

[Tambahkan informasi lisensi sesuai kebutuhan]

## 📧 Kontak & Support

Untuk pertanyaan atau dukungan, silakan buka issue di repository ini.

---

**Last Updated**: May 18, 2026
