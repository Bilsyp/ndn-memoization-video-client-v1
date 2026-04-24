import shaka from "shaka-player/dist/shaka-player.ui";
import "shaka-player/dist/controls.css";
import { shakaNDN } from "../ndn";
import { NDNABR } from ".";
import { QoEMonitor } from "../ndn/QoEMonitor";
import { SimpleAbrManager } from "../abr/simple_abr_manager";
let cwndHistory = [];
let playerInstance = null;
const playBtn = document.getElementById("btn-play-direct-1010");
const selectedLabel = document.getElementById("selectAbr");
const videoMap = {
  NDN_RL: "ndn:/test/playlist.mpd",
  THROUGHPUT:
    "https://storage.googleapis.com/shaka-demo-assets/angel-one/dash.mpd",
};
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

  ui.configure({
    castReceiverAppId: "07AEE832",
    castAndroidReceiverCompatible: true,
  });
  //   const manifestUri =
  //     "https://storage.googleapis.com/shaka-demo-assets/angel-one/dash.mpd";
  const manifestUri = "ndn:/test/playlist.mpd";
  const qoeMonitor = new QoEMonitor();
  player.addEventListener("variantchanged", () => {
    const variant = player.getVariantTracks().find((t) => t.active);
    if (variant) qoeMonitor.recordSwitch(variant.bandwidth);
  });

  player.addEventListener("buffering", (event) => {
    if (event.buffering) {
      qoeMonitor.recordStallStart();
    } else {
      qoeMonitor.recordStallEnd();
    }
  });
  playerInstance = player;
}

function registerNetworkPluginNDN() {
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
  const url = videoMap[value];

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
  }

  if (url) {
    await loadVideo(url);
  }
});
