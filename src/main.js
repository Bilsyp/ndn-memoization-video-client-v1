import "./style.css";
import { Connection } from "./ndn";
import { initConfigPanel } from "./config/config-panel";
import { mediaPlayer } from "./player";

// Panel Configuration (router/bridge/setelan) dipasang dulu, supaya URL bisa diganti walau koneksi menggantung / gagal
initConfigPanel();

// NDN gagal tidak boleh menghentikan halaman: player + form tetap dipasang supaya
// alamat router bisa dibetulkan. Video (ndn:/...) baru bisa dimuat setelah tersambung.
try {
  await Connection();
} catch (err) {
  console.error(
    "[Main] NDN tidak terhubung; video tidak bisa dimuat sampai router tersambung.",
    err,
  );
}
await mediaPlayer();
