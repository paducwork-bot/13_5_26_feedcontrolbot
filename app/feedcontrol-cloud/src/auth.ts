import type { Context, Next } from "hono";

export type AuthEnv = {
  INTERNAL_API_SECRET: string;
  WEBHOOK_SECRET?: string;
  REQUIRE_WEBHOOK_SECRET?: string;
};

type SubtleWithTimingSafe = SubtleCrypto & {
  timingSafeEqual?: (a: ArrayBuffer | ArrayBufferView, b: ArrayBuffer | ArrayBufferView) => boolean;
};

export async function constantTimeEqual(left: string, right: string): Promise<boolean> {
  if (!left || !right) return false;
  const encoder = new TextEncoder();
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const subtle = crypto.subtle as SubtleWithTimingSafe;
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(digestA, digestB);
  }
  const a = new Uint8Array(digestA);
  const b = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export function isConfiguredAdminId(
  actualId: string | number | null | undefined,
  expectedId: string | number | null | undefined,
): boolean {
  const expected = String(expectedId ?? "").trim();
  const actual = String(actualId ?? "").trim();
  return Boolean(expected && actual && actual === expected);
}

export function extractBearerToken(authHeader: string): string {
  return authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
}

export async function assertInternalAuth(
  request: Request,
  env: Pick<AuthEnv, "INTERNAL_API_SECRET">,
): Promise<boolean> {
  const expected = (env.INTERNAL_API_SECRET || "").trim();
  if (!expected) return false;
  const headerSecret = request.headers.get("x-api-secret") || "";
  const bearer = extractBearerToken(request.headers.get("authorization") || "");
  return (
    (await constantTimeEqual(headerSecret, expected)) || (await constantTimeEqual(bearer, expected))
  );
}

export function isWebhookSecretRequired(env: Pick<AuthEnv, "REQUIRE_WEBHOOK_SECRET">): boolean {
  return ["1", "true", "yes", "on"].includes(
    String(env.REQUIRE_WEBHOOK_SECRET || "")
      .trim()
      .toLowerCase(),
  );
}

export async function assertWebhookAuth(
  request: Request,
  env: Pick<AuthEnv, "WEBHOOK_SECRET" | "REQUIRE_WEBHOOK_SECRET">,
): Promise<boolean> {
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
  if (!(await assertInternalAuth(c.req.raw, c.env))) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
}
