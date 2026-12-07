import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RecoStore } from "./reco-store.js";
import { createServer } from "./server.js";
import { defaultTaxonomyPath, TaxonomyLookup } from "./taxonomy.js";
import { WarehouseStore } from "./warehouse.js";

function loadEnvFile(envPath: string): void {
  if (!fs.existsSync(envPath)) return;
  try {
    const content = fs.readFileSync(envPath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const idx = line.indexOf("=");
      const key = line.slice(0, idx).trim();
      let value = line.slice(idx + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (key && process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch {
    // Ignore unreadable local .env
  }
}

const currentFile = fileURLToPath(import.meta.url);
const currentDir = path.dirname(currentFile);

// Works both when running via tsx (app/rub-web/server/index.ts)
// and compiled JS (app/rub-web/dist/server/server/index.js).
const rubAppRoot = currentDir.endsWith(path.join("dist", "server", "server"))
  ? path.resolve(currentDir, "../../..")
  : path.resolve(currentDir, "..");

loadEnvFile(path.join(rubAppRoot, ".env"));

const repoRoot = path.resolve(rubAppRoot, "../..");

const warehouseDir = path.resolve(
  process.env.WAREHOUSE_DIR ||
    path.join(repoRoot, "app/feedcrawler-runner/data/warehouse"),
);
const recoDbPath = path.resolve(
  process.env.RUB_RECO_DB ||
    path.join(path.dirname(warehouseDir), "rub-web", "rub_reco.sqlite3"),
);
const staticDir = path.resolve(
  process.env.RUB_STATIC_DIR || path.join(rubAppRoot, "dist/web"),
);
const host = process.env.RUB_HOST || "127.0.0.1";
const port = Number(process.env.RUB_PORT || 3220);
const accessToken = (process.env.RUB_ACCESS_TOKEN || "").trim();
const publicAppUrl = (process.env.PUBLIC_APP_URL || "").trim() || undefined;

const taxonomy = new TaxonomyLookup(defaultTaxonomyPath(repoRoot));
const store = new WarehouseStore({ warehouseDir, taxonomy });
const recoStore = new RecoStore(recoDbPath);
const app = await createServer({
  store,
  recoStore,
  staticDir,
  logger: true,
  accessToken,
  publicAppUrl,
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    recoStore.close();
    process.exit(0);
  });
}

await app.listen({ host, port });
const info = store.health();
console.log(
  `[rub-web] listening on http://${host}:${port} (${info.totalVideos} playable warehouse videos, active profile: ${recoStore.getActiveDefaultUserId()}, auth: ${accessToken ? "enabled" : "disabled"})`,
);
