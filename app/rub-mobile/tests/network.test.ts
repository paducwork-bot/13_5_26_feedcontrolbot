import { describe, expect, it, vi } from "vitest";
import { postJsonWithRetry, TransportNetworkError } from "../src/network";

describe("postJsonWithRetry", () => {
  it("falls back to XMLHttpRequest when initial Expo fetch throws an iOS SSL error", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("fetch failed: An SSL error has occurred and a secure connection to the server cannot be made.");
    }) as unknown as typeof fetch;
    const xhrPostFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      data: { authenticated: true, mobileTicket: "t".repeat(64) },
    }));
    const sleepFn = vi.fn(async () => undefined);

    const res = await postJsonWithRetry<{ authenticated: boolean; mobileTicket: string }>(
      "https://rub.onlydict.com/api/auth/onlydict-exchange",
      { code: "abc", verifier: "def" },
      { fetchFn, xhrPostFn, sleepFn, retryDelaysMs: [10, 20] },
    );

    expect(res.ok).toBe(true);
    expect(res.data?.authenticated).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(xhrPostFn).toHaveBeenCalledTimes(1);
    expect(sleepFn).toHaveBeenCalledWith(10);
  });

  it("does not retry when the server returns an HTTP response (e.g. 401)", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ error: { code: "INVALID_CREDENTIALS" } }), { status: 401 })) as unknown as typeof fetch;
    const xhrPostFn = vi.fn();
    const sleepFn = vi.fn(async () => undefined);

    const res = await postJsonWithRetry(
      "https://rub.onlydict.com/api/auth/onlydict-exchange",
      { code: "abc", verifier: "def" },
      { fetchFn, xhrPostFn, sleepFn },
    );

    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(xhrPostFn).not.toHaveBeenCalled();
    expect(sleepFn).not.toHaveBeenCalled();
  });

  it("throws TransportNetworkError when all fetch and XHR attempts fail at transport layer", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("fetch failed: SSL");
    }) as unknown as typeof fetch;
    const xhrPostFn = vi.fn(async () => {
      throw new TransportNetworkError("XHR SSL error");
    });
    const sleepFn = vi.fn(async () => undefined);

    await expect(
      postJsonWithRetry(
        "https://rub.onlydict.com/api/auth/onlydict-exchange",
        { code: "abc", verifier: "def" },
        { fetchFn, xhrPostFn, sleepFn, retryDelaysMs: [5, 5] },
      ),
    ).rejects.toBeInstanceOf(TransportNetworkError);

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(xhrPostFn).toHaveBeenCalledTimes(1);
  });
});
