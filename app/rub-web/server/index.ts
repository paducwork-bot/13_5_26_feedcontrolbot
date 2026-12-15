import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AbrCacheManager,
  buildAbrCacheKeyForSource,
  DEFAULT_ABR_CACHE_MAX_GB,
  isEligibleForAbr,
} from "./abr.js";
import { loadAuthAccountsFromEnv, parseSsoMode } from "./auth.js";
import { defaultLocalDictionaryDir, LocalDictionaryStore } from "./local-dictionary.js";
import { resolveWarehouseFileAsync } from "./media.js";
import {
  DEFAULT_ONLYDICT_API_BASE_URL,
  DEFAULT_ONLYDICT_PUBLIC_URL,
} from "./onlydict-bridge.js";
import { LearningShadowStore } from "./reco-learning.js";
import { prepareRecommendationIndex } from "./reco.js";
import { RecoStore } from "./reco-store.js";
import { createServer } from "./server.js";
import { defaultTaxonomyPath, TaxonomyLookup } from "./taxonomy.js";
import { WarehouseStore } from "./warehouse.js";

function loadEnvFile(envPath: string, allowKeys?: ReadonlySet<string>): void {
  if (!fs.existsSync(envPath)) return;
  try {
    const content = fs.readFileSync(envPath, "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const idx = line.indexOf("=");
      const key = line.slice(0, idx).trim();
      if (allowKeys && !allowKeys.has(key)) continue;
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
loadEnvFile(
  path.join(repoRoot, "app/feedcrawler-runner/.env"),
  new Set([
    "LLM_API_KEY",
    "LLM_BASE_URL",
    "LLM_MODEL",
    "SUBTITLE_LLM_MODEL",
    "LLM_AGY_MODEL",
    "SUBTITLE_AGY_MODEL",
    "LLM_AGY_FAILOVER",
    "AGY_BIN",
  ]),
);

const warehouseDir = path.resolve(
  process.env.WAREHOUSE_DIR ||
    path.join(repoRoot, "app/feedcrawler-runner/data/warehouse"),
);
const recoDbPath = path.resolve(
  process.env.RUB_RECO_DB ||
    path.join(path.dirname(warehouseDir), "rub-web", "rub_reco.sqlite3"),
);
const abrEnabledRaw = (process.env.RUB_ABR_ENABLED ?? "1").trim().toLowerCase();
const abrEnabled = abrEnabledRaw !== "0" && abrEnabledRaw !== "false" && abrEnabledRaw !== "off";
const abrMaxGbParsed = Number(process.env.RUB_ABR_CACHE_MAX_GB ?? DEFAULT_ABR_CACHE_MAX_GB);
const abrMaxGb =
  Number.isFinite(abrMaxGbParsed) && abrMaxGbParsed >= 1
    ? abrMaxGbParsed
    : DEFAULT_ABR_CACHE_MAX_GB;
const abrCacheDir = path.resolve(
  process.env.RUB_ABR_CACHE_DIR ||
    path.join(path.dirname(warehouseDir), "rub-web", "abr-cache"),
);
const staticDir = path.resolve(
  process.env.RUB_STATIC_DIR || path.join(rubAppRoot, "dist/web"),
);
const host = process.env.RUB_HOST || "127.0.0.1";
const port = Number(process.env.RUB_PORT || 3220);
const authAccounts = loadAuthAccountsFromEnv(process.env);
const publicAppUrl = (process.env.PUBLIC_APP_URL || "").trim() || undefined;
const ssoMode = parseSsoMode(process.env.RUB_SSO_MODE);
const onlydictApiBaseUrl =
  (process.env.ONLYDICT_API_BASE_URL || "").trim() || DEFAULT_ONLYDICT_API_BASE_URL;
const onlydictPublicUrl =
  (process.env.ONLYDICT_PUBLIC_URL || "").trim() || DEFAULT_ONLYDICT_PUBLIC_URL;
const allowedLinkOrigins = (process.env.RUB_LINK_ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const linkCsrfSecret = (process.env.RUB_LINK_CSRF_SECRET || "").trim() || undefined;
const appleTeamId = (process.env.APPLE_TEAM_ID || "").trim() || undefined;
const appleBundleId = (process.env.APPLE_APP_BUNDLE_IDENTIFIER || "").trim() || undefined;

const taxonomy = new TaxonomyLookup(defaultTaxonomyPath(repoRoot));
const catalogMetaCachePath = path.join(path.dirname(recoDbPath), "catalog-meta-cache.json");
const store = new WarehouseStore({ warehouseDir, taxonomy, metaCachePath: catalogMetaCachePath });
const recoStore = new RecoStore(recoDbPath);
const learningStore = new LearningShadowStore(warehouseDir);
const abrCache = new AbrCacheManager({
  cacheDir: abrCacheDir,
  enabled: abrEnabled,
  maxBytes: Math.round(abrMaxGb * 1024 * 1024 * 1024),
});
const localDictDir = defaultLocalDictionaryDir(repoRoot);
const localDict = localDictDir ? new LocalDictionaryStore(localDictDir) : null;
const app = await createServer({
  store,
  recoStore,
  learningStore,
  abrCache,
  localDict,
  staticDir,
  logger: true,
  accounts: authAccounts,
  publicAppUrl,
  ssoMode,
  onlydictApiBaseUrl,
  onlydictPublicUrl,
  allowedLinkOrigins,
  linkCsrfSecret,
  appleTeamId,
  appleBundleId,
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    localDict?.close();
    learningStore.close();
    recoStore.close();
    process.exit(0);
  });
}

const info = store.health();
if (info.totalVideos > 0) {
  const indexed = store.getAllIndexedVideos();
  prepareRecommendationIndex(indexed);
  if (abrCache.enabled) {
    const validKeys = new Set<string>();
    for (const entry of indexed) {
      if (entry.videoAssetSha256) {
        validKeys.add(buildAbrCacheKeyForSource(entry.videoAssetSha256, entry.video));
      }
    }
    const pruned = abrCache.pruneStaleEntries(validKeys);
    if (pruned.removedCount > 0) {
      console.log(
        `[rub-web] abr startup prune: removed ${pruned.removedCount} stale/orphan dir(s), freed ${(pruned.freedBytes / 1024 ** 3).toFixed(2)} GiB`,
      );
    }
  }
}
await app.listen({ host, port });
const abrStats = abrCache.getStats();
console.log(
  `[rub-web] listening on http://${host}:${port} (${info.totalVideos} playable warehouse videos, active default profile: ${recoStore.getActiveDefaultUserId()}, auth: ${authAccounts.length > 0 ? `${authAccounts.length} account(s)` : "disabled"}, sso: ${ssoMode} -> ${onlydictPublicUrl}, abr: ${abrStats.enabled ? `${(abrStats.usedBytes / 1024 ** 3).toFixed(2)}/${(abrStats.maxBytes / 1024 ** 3).toFixed(0)} GiB (${abrStats.entryCount} cached)` : "off"}, localDict: ${localDictDir ?? "off"})`,
);

// Gently warm the top 30 heavy catalog videos in background after boot so the opening feed starts in HLS ABR!
if (abrCache.enabled) {
  setTimeout(() => {
    const topHeavy = store
      .getAllIndexedVideos()
      .filter(
        (entry) =>
          entry.videoAssetRelpath &&
          entry.videoAssetSha256 &&
          !abrCache.hasReady(entry.videoAssetSha256, entry.video) &&
          isEligibleForAbr({
            sizeBytes: entry.video.videoSizeBytes ?? null,
            durationSec: entry.video.durationSec,
            width: entry.video.width,
            height: entry.video.height,
            videoCodec: entry.video.videoCodec,
          }),
      )
      .slice(0, 30);

    for (const entry of topHeavy) {
      const relpath = entry.videoAssetRelpath!;
      const sha256 = entry.videoAssetSha256!;
      void resolveWarehouseFileAsync(store.warehouseDir, relpath).then((resolved) => {
        if (!resolved) return;
        abrCache.enqueue(
          {
            videoKey: entry.video.key,
            sha256,
            sourcePath: resolved.filePath,
            sizeBytes: resolved.size,
            durationSec: entry.video.durationSec,
            width: entry.video.width,
            height: entry.video.height,
            videoCodec: entry.video.videoCodec,
            hasAudioStream: entry.hasAudioStream,
          },
          "background",
        );
      });
    }
  }, 4_000).unref();
}
