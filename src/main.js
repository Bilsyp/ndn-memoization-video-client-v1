import "./style.css";
import { Connection, initRouterForm } from "./ndn";
import { mediaPlayer } from "./shaka";

// Form router dipasang dulu, supaya URL bisa diganti walau koneksi menggantung / gagal
initRouterForm();

// NDN gagal tidak boleh menghentikan player: baseline HTTP tetap harus bisa jalan
try {
  await Connection();
} catch (err) {
  console.error(
    "[Main] NDN tidak terhubung, hanya mode HTTP yang bisa dipakai.",
    err,
  );
}
await mediaPlayer();
