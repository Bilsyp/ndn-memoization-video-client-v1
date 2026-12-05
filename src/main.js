import "./style.css";
import { Connection } from "./ndn";
import { initEndpointForm } from "./config/endpoints";
import { mediaPlayer } from "./player";

// Form router/bridge dipasang dulu, supaya URL bisa diganti walau koneksi menggantung / gagal
initEndpointForm();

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
