export default class NdnAiAbrManager {
  constructor(player, shakaNDN) {
    this.player_ = player;
    this.shakaNDN_ = shakaNDN;
    this.switch_ = null;
    this.enabled_ = false;
    this.variants_ = [];
    this.playbackRate_ = 1;
    this.config_ = null;
    this.cwndHistory = [];
    this.segmentCounter = 0;
  }
  init(switchCallback) {
    this.switch_ = switchCallback;
  }
  stop() {
    this.switch_ = null;
    this.enabled_ = false;
    this.variants_ = [];
    this.playbackRate_ = 1;
  }
  release() {
    this.stop();
  }
  setVariants(variants) {
    this.variants_ = variants;
  }
  chooseVariant(preferFastSwitching) {
    console.log("test");

    return this.variants_[0];
  }
  enable() {
    this.enabled_ = true;
    if (this.variants_.length) {
      this.trySuggestStreams();
    }
  }
  disable() {
    this.enabled_ = false;
  }
  segmentDownloaded(deltaTimeMs, numBytes, allowSwitch, request, context) {
    const internals = this.shakaNDN_.getInternals();
    const rtt = internals.rtte.sRtt; // smoothed RTT
    // 2. Mengambil CWND (jumlah paket)
    // TcpCubic biasanya menyimpan cwnd di properti internalnya
    const cwnd = internals.ca.cwnd;
    console.log({ rtt, cwnd });
    // console.log(this.player_.getStats());
    // console.log(this.player_.getBufferFullness());
  }
  trySuggestStreams() {}
  getBandwidthEstimate() {}
  playbackRateChanged(rate) {
    this.playbackRate_ = rate;
  }
  setMediaElement(mediaElement) {}
  setCmsdManager(cmsdManager) {}
  configure(config) {
    this.config_ = config;
  }
}
