import shaka from "shaka-player/dist/shaka-player.ui";
import "shaka-player/dist/controls.css";
import { shakaNDN } from "../ndn";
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
  } catch (error) {}
}

function registerNetworkPlugin() {
  shaka.net.NetworkingEngine.registerScheme("ndn", shakaNDN);
}
