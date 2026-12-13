import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER_BIN = join(APP_DIR, "node_modules", ".bin", "wrangler");
const WRANGLER_TOML = join(APP_DIR, "wrangler.toml");
const DEV_VARS = join(APP_DIR, ".dev.vars");
const TRUTHY = new Set(["1", "true", "yes", "on"]);

export function parseRequireWebhookSecret(tomlText) {
  let inVars = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inVars = /^\[vars\](\s*#.*)?$/.test(line);
      continue;
    }
    if (!inVars) continue;
    const match = line.match(/^REQUIRE_WEBHOOK_SECRET\s*=\s*(.+)$/);
    if (!match) continue;
    const val = match[1]
      .replace(/\s+#.*$/, "")
      .trim()
      .replace(/^["']|["']$/g, "");
    return TRUTHY.has(val.toLowerCase());
  }
  return false;
}

export function validateWebhookState({ requireSecret, secretNames = [], telegramInfo = null }) {
  const errors = [];
  if (requireSecret && !secretNames.includes("WEBHOOK_SECRET")) {
    errors.push(
      "Cloudflare Worker is missing WEBHOOK_SECRET while REQUIRE_WEBHOOK_SECRET=1. Run: npm run webhook:sync",
    );
  }
  if (telegramInfo) {
    if (!telegramInfo.url) {
      errors.push("Telegram webhook URL is empty. Run: npm run webhook:sync -- --url <url>");
    }
    if (telegramInfo.last_error_message) {
      errors.push(
        `Telegram webhook error: ${telegramInfo.last_error_message} (pending=${telegramInfo.pending_update_count ?? 0}). Run: npm run webhook:sync`,
      );
    }
  }
  return { ok: errors.length === 0, errors };
}

function scrub(text, secrets) {
  let out = String(text ?? "");
  for (const s of secrets) {
    if (s) out = out.split(s).join("<redacted>");
  }
  return out;
}

function readDevVars() {
  if (!existsSync(DEV_VARS)) return {};
  const env = {};
  for (const line of readFileSync(DEV_VARS, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const idx = trimmed.indexOf("=");
    env[trimmed.slice(0, idx).trim()] = trimmed
      .slice(idx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
  return env;
}

function saveDevVar(key, value) {
  const lines = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, "utf8").split(/\r?\n/) : [];
  let updated = false;
  const next = lines
    .filter((line, idx) => !(idx === lines.length - 1 && line === ""))
    .map((line) => {
      if (line.trim().startsWith(`${key}=`)) {
        updated = true;
        return `${key}=${value}`;
      }
      return line;
    });
  if (!updated) next.push(`${key}=${value}`);
  writeFileSync(DEV_VARS, `${next.join("\n")}\n`, "utf8");
  chmodSync(DEV_VARS, 0o600);
}

function runWrangler(args, { input, secrets = [] } = {}) {
  const bin = existsSync(WRANGLER_BIN) ? WRANGLER_BIN : "wrangler";
  const res = spawnSync(bin, [...args, "--config", WRANGLER_TOML], {
    cwd: APP_DIR,
    input,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    const detail = scrub(`${res.stdout || ""}\n${res.stderr || ""}`.trim(), secrets);
    throw new Error(`wrangler ${args.join(" ")} failed: ${detail || `exit ${res.status}`}`);
  }
  return res.stdout || "";
}

function listWorkerSecrets() {
  const raw = runWrangler(["secret", "list", "--format", "json"]);
  const jsonStart = raw.indexOf("[");
  const parsed = JSON.parse(jsonStart >= 0 ? raw.slice(jsonStart) : raw);
  return Array.isArray(parsed) ? parsed.map((row) => String(row?.name || "")) : [];
}

async function telegramApi(botToken, method, body, secrets = []) {
  try {
    const init = body
      ? {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : { method: "GET" };
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      ...init,
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json();
    if (!data?.ok) throw new Error(data?.description || `HTTP ${res.status}`);
    return data.result;
  } catch (err) {
    throw new Error(
      `Telegram ${method} failed: ${scrub(err instanceof Error ? err.message : err, [botToken, ...secrets])}`,
    );
  }
}

function isRealValue(v) {
  return Boolean(v && !v.startsWith("replace_with"));
}

async function main() {
  const [cmd = "check", ...flags] = process.argv.slice(2);
  const flagSet = new Set(flags);
  const urlFlagIdx = flags.indexOf("--url");
  const explicitUrl = urlFlagIdx >= 0 ? flags[urlFlagIdx + 1] : "";
  const requireSecret = parseRequireWebhookSecret(readFileSync(WRANGLER_TOML, "utf8"));
  const devVars = readDevVars();

  if (cmd === "check") {
    const secretNames = requireSecret ? listWorkerSecrets() : [];
    let telegramInfo = null;
    if (flagSet.has("--telegram")) {
      if (!isRealValue(devVars.BOT_TOKEN)) {
        throw new Error("BOT_TOKEN missing in .dev.vars for --telegram check.");
      }
      telegramInfo = await telegramApi(devVars.BOT_TOKEN, "getWebhookInfo");
    } else if (flagSet.has("--telegram-if-configured") && isRealValue(devVars.BOT_TOKEN)) {
      telegramInfo = await telegramApi(devVars.BOT_TOKEN, "getWebhookInfo");
    }

    const result = validateWebhookState({ requireSecret, secretNames, telegramInfo });
    if (!result.ok) {
      for (const err of result.errors) console.error(`[webhook-check] ${err}`);
      process.exit(1);
    }
    const tgSummary = telegramInfo
      ? `, telegram=${telegramInfo.url} (pending=${telegramInfo.pending_update_count ?? 0})`
      : "";
    console.log(
      `[webhook-check] OK (requireSecret=${requireSecret}, workerHasSecret=${secretNames.includes("WEBHOOK_SECRET")}${tgSummary})`,
    );
    return;
  }

  if (cmd === "sync") {
    if (!isRealValue(devVars.BOT_TOKEN)) {
      throw new Error("BOT_TOKEN missing in app/feedcontrol-cloud/.dev.vars");
    }
    let secret = devVars.WEBHOOK_SECRET;
    if (flagSet.has("--rotate") || !isRealValue(secret)) {
      secret = randomBytes(36).toString("base64url");
      saveDevVar("WEBHOOK_SECRET", secret);
    }
    runWrangler(["secret", "put", "WEBHOOK_SECRET"], {
      input: `${secret}\n`,
      secrets: [secret, devVars.BOT_TOKEN],
    });
    const current = await telegramApi(devVars.BOT_TOKEN, "getWebhookInfo", null, [secret]);
    const url = explicitUrl || current?.url || "";
    if (!url) throw new Error("No existing webhook URL; pass --url https://<worker>/webhook");
    await telegramApi(
      devVars.BOT_TOKEN,
      "setWebhook",
      {
        url,
        secret_token: secret,
        drop_pending_updates: flagSet.has("--drop-pending"),
      },
      [secret],
    );
    const verified = await telegramApi(devVars.BOT_TOKEN, "getWebhookInfo", null, [secret]);
    console.log(
      `[webhook-sync] OK (url=${verified.url}, pending=${verified.pending_update_count ?? 0}, error=${verified.last_error_message || "none"})`,
    );
    return;
  }

  throw new Error(`Unknown subcommand '${cmd}'. Use 'check' or 'sync'.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[webhook] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
