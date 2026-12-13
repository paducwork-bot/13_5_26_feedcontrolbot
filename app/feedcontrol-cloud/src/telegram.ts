export type TelegramBotEnv = {
  BOT_TOKEN: string;
};

const TELEGRAM_TIMEOUT_MS = 10_000;
const TELEGRAM_MAX_ATTEMPTS = 3;
const RETRYABLE_TELEGRAM_STATUSES = new Set([429, 502, 503, 504]);

function scrubToken(message: string, token: string): string {
  if (!token) return message;
  return message.split(token).join("<redacted>");
}

export async function callTelegramApi(
  env: TelegramBotEnv,
  method: string,
  payload: object,
  fallbackError?: string,
) {
  const url = `https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`;
  const body = JSON.stringify(payload);
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= TELEGRAM_MAX_ATTEMPTS; attempt++) {
    let response: Response;
    try {
      const init: RequestInit = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      };
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        init.signal = AbortSignal.timeout(TELEGRAM_TIMEOUT_MS);
      }
      response = await fetch(url, init);
    } catch (error) {
      const msg = scrubToken(error instanceof Error ? error.message : String(error), env.BOT_TOKEN);
      lastError = new Error(fallbackError ?? `Telegram ${method} network error: ${msg}`);
      if (attempt < TELEGRAM_MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
        continue;
      }
      throw lastError;
    }

    let data: any = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    if (data && data.ok) {
      return data.result;
    }

    const status = typeof response.status === "number" ? response.status : 0;
    const retryAfterSec = Number(data?.parameters?.retry_after ?? 0);
    if (RETRYABLE_TELEGRAM_STATUSES.has(status) && attempt < TELEGRAM_MAX_ATTEMPTS) {
      const waitMs =
        retryAfterSec > 0 && Number.isFinite(retryAfterSec)
          ? Math.min(3_000, Math.ceil(retryAfterSec * 1000))
          : 300 * attempt;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }

    const description =
      typeof data?.description === "string" && data.description.trim()
        ? data.description.trim()
        : status
          ? `Telegram ${method} HTTP ${status}`
          : `Telegram ${method} failed`;
    throw new Error(scrubToken(fallbackError ?? description, env.BOT_TOKEN));
  }

  throw lastError ?? new Error(fallbackError ?? `Telegram ${method} failed`);
}
