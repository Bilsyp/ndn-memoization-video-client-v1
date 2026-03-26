import shaka from "shaka-player/dist/shaka-player.ui";
import "shaka-player/dist/controls.css";
async function initPlayer(params) {
  const videoContainerElement = document.querySelector("#video-container");
  const videoElement = document.querySelector("video");
  // "local" because it is for local playback only, as opposed to the player proxy
  // object, which will route your calls to the ChromeCast receiver as necessary.
  const localPlayer = new shaka.Player();
  // "Overlay" because the UI will add DOM elements inside the container,
  // to visually overlay the video element
  const ui = new shaka.ui.Overlay(
    localPlayer,
    videoContainerElement,
    videoElement,
  );
  // Now that the player has been configured to be part of a UI, attach it to the
  // video.
  await localPlayer.attach(videoElement);

  // As with DOM-based setup, get access to the UI controls and player from the
  // UI.
  const controls = ui.getControls();

  // These are cast-enabled proxy objects, so that when you are casting,
  // your API calls will be routed to the remote playback session.
  const player = controls.getPlayer();
  const video = controls.getVideo();

  // Programmatically configure the Chromecast Receiver App Id and Android
  // Receiver Compatibility.
  ui.configure({
    // Set the castReceiverAppId
    castReceiverAppId: "07AEE832",
    // Enable casting to native Android Apps (e.g. Android TV Apps)
    castAndroidReceiverCompatible: true,
  });
  const manifestUri =
    "https://storage.googleapis.com/shaka-demo-assets/angel-one/dash.mpd";

  try {
    await player.load(manifestUri);
  } catch (error) {}
}
initPlayer();
