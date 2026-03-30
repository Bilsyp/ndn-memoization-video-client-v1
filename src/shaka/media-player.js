import shaka from "shaka-player/dist/shaka-player.ui";
import "shaka-player/dist/controls.css";
import { shakaNDN } from "../ndn";
import { NDNABR } from ".";
export default async function initPlayer(params) {
  const videoContainerElement = document.querySelector("#video-container");
  const videoElement = document.querySelector("video");
  const localPlayer = new shaka.Player();
  const ui = new shaka.ui.Overlay(
    localPlayer,
    videoContainerElement,
    videoElement,
  );
  await localPlayer.attach(videoElement);

  const controls = ui.getControls();
  const player = controls.getPlayer();
  const video = controls.getVideo();
  registerNetworkPlugin();
  player.configure({
    abrFactory: () => new NDNABR(player, shakaNDN),
  });
  // Programmatically configure the Chromecast Receiver App Id and Android
  // Receiver Compatibility.
  ui.configure({
    // Set the castReceiverAppId
    castReceiverAppId: "07AEE832",
    // Enable casting to native Android Apps (e.g. Android TV Apps)
    castAndroidReceiverCompatible: true,
  });
  //   const manifestUri =
  //     "https://storage.googleapis.com/shaka-demo-assets/angel-one/dash.mpd";
  const manifestUri = "ndn:/test/playlist.mpd";

  try {
    await player.load(manifestUri);
    videoElement.addEventListener("timeupdate", () => {
      const test = getNDNMetrics(shakaNDN);
      console.log(test);
    });
  } catch (error) {}
}
let cwndHistory = [];

function registerNetworkPlugin() {
  shaka.net.NetworkingEngine.registerScheme("ndn", shakaNDN);
}
// Fungsi untuk mengambil data detektif (State NDN)
function getNDNMetrics(NdnPlugin) {
  const internals = NdnPlugin.getInternals();
  // 1. Mengambil RTT (dalam milidetik)
  const rtt = internals.rtte.sRtt; // smoothed RTT
  // 2. Mengambil CWND (jumlah paket)
  // TcpCubic biasanya menyimpan cwnd di properti internalnya
  const cwnd = internals.ca.cwnd;
  cwndHistory.push(cwnd);

  // Jaga agar history hanya menyimpan data 1 detik terakhir
  // (misal jika updateMetrics dipanggil tiap 100ms, simpan 10 data)
  if (cwndHistory.length > 10) cwndHistory.shift();

  // Hitung rata-rata
  const avgCwnd = cwndHistory.reduce((a, b) => a + b, 0) / cwndHistory.length;

  return { avgCwnd, rtt };
}
/**
 * FUNGSI DETEKTIF: Mengubah angka rumit menjadi Kategori Sederhana
 * @param {Object} state - Data real-time dari video & jaringan
 */
function getQuantizedName(state) {
  // --- 1. KATEGORI BUFFER (Sisa nafas video) ---
  // Kita bagi jadi 3: Kritis (panic), Aman (safe), atau Sangat Cukup (full)
  let b;
  if (state.buffer < 5) {
    b = "panic"; // Sangat berbahaya, sebentar lagi buffering
  } else if (state.buffer < 15) {
    b = "safe"; // Cukup untuk nonton santai
  } else {
    b = "full"; // Sangat aman
  }

  // --- 2. KATEGORI SPEED (Throughput/Kecepatan Internet) ---
  // Internet 5.1 Mbps dan 5.8 Mbps itu mirip, kita anggap sama-sama "mid"
  let w;
  if (state.throughput < 2) {
    w = "slow";
  } else if (state.throughput < 6) {
    w = "mid";
  } else {
    w = "fast";
  }

  // --- 3. KATEGORI CWND (Kepadatan Jalur NDN) ---
  // Angka rata-rata 1 detik dari TcpCubic (misal: 10, 25, 50)
  let c;
  if (state.cwnd < 15) {
    c = "congested"; // Jalur lagi padat/sempit
  } else if (state.cwnd < 45) {
    c = "stable"; // Jalur normal
  } else {
    c = "wide"; // Jalur sangat lega
  }

  // --- 4. KATEGORI SEGMEN (Posisi Durasi Video) ---
  // Kita kelompokkan per 10 segmen agar cache lebih awet
  // Misal segmen 1-9 jadi group 0, segmen 10-19 jadi group 1
  const s = Math.floor((state.segment || 0) / 10);

  // HASILNYA: Nama unik untuk mencari di Mading (Router NDN)
  // Contoh: /ndn/memo/s1/safe/mid/stable
  return `/ndn/memo/s${s}/${b}/${w}/${c}`;
}
