import "./style.css";
import { Connection } from "./ndn";
import { mediaPlayer } from "./shaka";

await Connection();
await mediaPlayer();
