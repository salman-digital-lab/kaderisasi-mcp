import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { closeDbs, createDbs } from "./db.ts";
import { googleVerifier } from "./oauth.ts";

const config = loadConfig();
const dbs = createDbs(config);
const app = createApp(config, dbs, googleVerifier(config.GOOGLE_CLIENT_ID));

const server = app.listen(config.PORT, () => {
  console.log(
    `kaderisasi-mcp listening on :${config.PORT} (${config.PUBLIC_URL}/mcp), limited tier ${
      dbs.limited ? "on" : "off (Super Admins only)"
    }`,
  );
});

function shutdown() {
  server.close(() => {
    closeDbs(dbs).finally(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
