// Dedicated event loop for Relay's synchronous SQLite and password work. Nothing here
// receives Studio's REST token, model credentials, workspaces or session runtime.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { RelayStore, startRelayServer } from "@amo-studio/relay";

const parent = parentPort!;
const { dataDir, host, port, passphrase } = workerData;
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const store = new RelayStore(join(dataDir, "relay.db"));
try {
  const server = await startRelayServer({
    store, dataDir, host, port, passphrase, name: "AMO 团队服务器",
    filesDir: join(dataDir, "files"), transfersDir: join(dataDir, "transfers"),
  });
  parent.postMessage({ ready: true, customInvite: store.hasPassphrase() });
  await new Promise<void>((resolve) => parent.once("message", () => resolve()));
  await server.close();
} finally {
  store.close();
}
