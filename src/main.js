import "./style.css";
import { Connection } from "./ndn";
import { initEndpointForm } from "./config/endpoints";
import { mediaPlayer } from "./player";

// Form router/bridge dipasang dulu, supaya URL bisa diganti walau koneksi menggantung / gagal
initEndpointForm();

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
