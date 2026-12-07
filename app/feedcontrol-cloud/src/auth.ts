import type { Context, Next } from "hono";

export type AuthEnv = {
  INTERNAL_API_SECRET: string;
  WEBHOOK_SECRET?: string;
  REQUIRE_WEBHOOK_SECRET?: string;
};

export function constantTimeEqual(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return maxLen > 0 && diff === 0;
}

export function extractBearerToken(authHeader: string): string {
  return authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
}

export function assertInternalAuth(request: Request, env: Pick<AuthEnv, "INTERNAL_API_SECRET">) {
  const expected = env.INTERNAL_API_SECRET || "";
  if (!expected) return false;
  const headerSecret = request.headers.get("x-api-secret") || "";
  const bearer = extractBearerToken(request.headers.get("authorization") || "");
  return constantTimeEqual(headerSecret, expected) || constantTimeEqual(bearer, expected);
}

export function isWebhookSecretRequired(env: Pick<AuthEnv, "REQUIRE_WEBHOOK_SECRET">): boolean {
  return ["1", "true", "yes", "on"].includes(
    String(env.REQUIRE_WEBHOOK_SECRET || "")
      .trim()
      .toLowerCase(),
  );
}

export function assertWebhookAuth(
  request: Request,
  env: Pick<AuthEnv, "WEBHOOK_SECRET" | "REQUIRE_WEBHOOK_SECRET">,
): boolean {
  const expected = (env.WEBHOOK_SECRET || "").trim();
  if (!expected) {
    return !isWebhookSecretRequired(env);
  }
  const supplied = request.headers.get("x-telegram-bot-api-secret-token") || "";
  return constantTimeEqual(supplied, expected);
}

export async function internalApiAuthMiddleware<
  E extends { Bindings: { INTERNAL_API_SECRET: string } },
>(c: Context<E>, next: Next) {
  if (!assertInternalAuth(c.req.raw, c.env)) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
}
