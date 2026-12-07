import path from "node:path";
import { fileURLToPath } from "node:url";
import { RecoStore } from "./reco-store.js";
import { createServer } from "./server.js";
import { defaultTaxonomyPath, TaxonomyLookup } from "./taxonomy.js";
import { WarehouseStore } from "./warehouse.js";

const currentFile = fileURLToPath(import.meta.url);
const currentDir = path.dirname(currentFile);

// Works both when running via tsx (app/rub-web/server/index.ts)
// and compiled JS (app/rub-web/dist/server/server/index.js).
const rubAppRoot = currentDir.endsWith(path.join("dist", "server", "server"))
  ? path.resolve(currentDir, "../../..")
  : path.resolve(currentDir, "..");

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

const taxonomy = new TaxonomyLookup(defaultTaxonomyPath(repoRoot));
const store = new WarehouseStore({ warehouseDir, taxonomy });
const recoStore = new RecoStore(recoDbPath);
const app = await createServer({ store, recoStore, staticDir, logger: true });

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
  `[rub-web] listening on http://${host}:${port} (${info.totalVideos} playable warehouse videos, active profile: ${recoStore.getActiveDefaultUserId()})`,
);
