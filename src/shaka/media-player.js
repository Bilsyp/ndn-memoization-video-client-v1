import shaka from "shaka-player/dist/shaka-player.ui";
import "shaka-player/dist/controls.css";
import { shakaNDN } from "../ndn";
import { NDNABR } from ".";
import { QoEMonitor } from "../ndn/QoEMonitor";
import { SimpleAbrManager } from "../abr/simple_abr_manager";
import { BufferBasedManager } from "../abr/BufferBasedManager";
let cwndHistory = [];
let playerInstance = null;
const playBtn = document.getElementById("btn-play-direct-1010");
const selectedLabel = document.getElementById("selectAbr");
const videoMap = {
  NDN_RL: "ndn:/test/playlist.mpd",
  THROUGHPUT: "https://node.ryvo.fun/stream/video/test/playlist.mpd",
  BBA: "https://node.ryvo.fun/stream/video/test/playlist.mpd",
};
const qoeMonitor = new QoEMonitor();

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
  registerNetworkPluginNDN();

  const controls = ui.getControls();
  const player = controls.getPlayer();
  const video = controls.getVideo();

  const manifestUri = "ndn:/test/playlist.mpd";
  videoElement.addEventListener("playing", () => {
    qoeMonitor.hasStartedPlayback = true;
  });
  player.configure({
    streaming: {
      bufferingGoal: 30, // Memberikan ruang 10 detik (dari detik 20 ke 30) untuk BBA stabil di max bitrate
      rebufferingGoal: 5, // Menyesuaikan dengan RESERVOIR baru agar konsisten
      bufferBehind: 30,
    },
  });
  player.addEventListener("adaptation", (event) => {
    if (event.newTrack && event.newTrack.bandwidth) {
      qoeMonitor.recordSwitch(event.newTrack.bandwidth);
    }
  });
  player.addEventListener("buffering", (event) => {
    // ❌ skip kalau belum mulai playback
    if (!qoeMonitor.hasStartedPlayback) return;

    if (event.buffering) {
      qoeMonitor.recordStallStart();
    } else {
      qoeMonitor.recordStallEnd();
    }
  });
  playerInstance = player;
}

function registerNetworkPluginNDN() {
  if (shaka.net.HttpFetchPlugin.isSupported()) {
    shaka.net.NetworkingEngine.registerScheme(
      "http",
      shaka.net.HttpFetchPlugin.parse,
      shaka.net.NetworkingEngine.PluginPriority.PREFERRED,
      /* progressSupport= */ true,
    );
    shaka.net.NetworkingEngine.registerScheme(
      "https",
      shaka.net.HttpFetchPlugin.parse,
      shaka.net.NetworkingEngine.PluginPriority.PREFERRED,
      /* progressSupport= */ true,
    );
  }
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

export async function loadVideo(manifestUri) {
  if (!playerInstance) {
    console.warn("Player belum di-init");
    return;
  }

  try {
    await playerInstance.load(manifestUri);
    console.log("Video loaded:", manifestUri);
  } catch (error) {
    console.error("Load error:", error);
  }
}

selectedLabel.addEventListener("change", async (e) => {
  const value = e.target.value;
  if (!value) return;

  const url = videoMap[value];

  // 1. Reset data QoE Monitor setiap kali user ganti pilihan
  qoeMonitor.reset();

  switch (value) {
    case "NDN_RL":
      playerInstance.configure({
        abrFactory: () => new NDNABR(playerInstance, shakaNDN),
      });
      break;

    case "THROUGHPUT":
      playerInstance.configure({
        abrFactory: () => new SimpleAbrManager(),
      });
      break;
    case "BBA":
      // Contoh jika menggunakan class algoritma buffer buatanmu sendiri

      playerInstance.configure({
        abrFactory: () => new BufferBasedManager(),
      });
      break;
  }

  if (url) {
    try {
      await loadVideo(url);

      // 2. Set flag playback agar buffering mulai tercatat di sesi baru
      qoeMonitor.hasStartedPlayback = true;
    } catch (error) {
      console.error("Gagal memuat video:", error);
    }
  }
});
