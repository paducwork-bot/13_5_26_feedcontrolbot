import { DEFAULT_RUB_BASE_URL, RUB_BASE_URL } from "./config";

export interface NativeMediaCache {
  prepare(jobs: string): Promise<boolean>;
  take(): Promise<{ path: string; start: number; end: number; total: number; body: string } | null>;
  clear(): Promise<void>;
}

export function trustedMediaPage(url: string): boolean {
  try {
    const page = new URL(url);
    return (
      RUB_BASE_URL === DEFAULT_RUB_BASE_URL &&
      page.origin === RUB_BASE_URL &&
      !page.username &&
      !page.password &&
      page.pathname === "/"
    );
  } catch {
    return false;
  }
}

// One object per pull. Never interpolate an untrusted callback or allow the
// WebView to provide request headers or a destination on the filesystem.
export async function handleMediaMessage(
  cache: NativeMediaCache,
  url: string,
  raw: string,
  inject: (script: string) => void,
): Promise<void> {
  if (!trustedMediaPage(url) || raw.length > 9000) return;
  const msg = JSON.parse(raw);
  if (msg?.type === "rub:cache:clear") return cache.clear();
  if (msg?.type === "rub:cache:prepare" && Array.isArray(msg.jobs)) {
    if (await cache.prepare(JSON.stringify(msg.jobs))) {
      inject(`if(location.origin===${JSON.stringify(RUB_BASE_URL)} && location.pathname==="/"){
        window.dispatchEvent(new Event("rub:cache:ready"));
      } true;`);
    }
    return;
  }
  if (msg?.type !== "rub:cache:take" || !Number.isSafeInteger(msg.id)) return;
  const result = await cache.take();
  const detail = JSON.stringify({ id: msg.id, result });
  inject(`if(location.origin===${JSON.stringify(RUB_BASE_URL)} && location.pathname==="/"){
    window.dispatchEvent(new CustomEvent("rub:cache:result",{detail:${detail}}));
  } true;`);
}
