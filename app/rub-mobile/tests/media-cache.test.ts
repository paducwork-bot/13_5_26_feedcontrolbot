import { expect, it, vi } from "vitest";
import { handleMediaMessage, trustedMediaPage } from "../src/media-cache";
import { RUB_BASE_URL } from "../src/config";

it("accepts cache commands only from the first-party feed", async () => {
  const cache = { clear: vi.fn(), take: vi.fn(), prepare: vi.fn() };
  const inject = vi.fn();
  for (const url of [
    "http://rub.onlydict.com",
    RUB_BASE_URL + ".example",
    RUB_BASE_URL + "/privacy",
    "about:blank",
  ]) {
    expect(trustedMediaPage(url)).toBe(false);
    await handleMediaMessage(cache, url, '{"type":"rub:cache:clear"}', inject);
  }
  expect(cache.clear).not.toHaveBeenCalled();
  await handleMediaMessage(cache, RUB_BASE_URL, '{"type":"rub:cache:clear"}', inject);
  expect(cache.clear).toHaveBeenCalledOnce();
  await handleMediaMessage(cache, RUB_BASE_URL, '{"type":"rub:cache:prepare","jobs":[]}', inject);
  expect(cache.prepare).toHaveBeenCalledWith("[]");
  expect(inject).not.toHaveBeenCalled();
  cache.prepare.mockResolvedValue(true);
  await handleMediaMessage(cache, RUB_BASE_URL, '{"type":"rub:cache:prepare","jobs":[]}', inject);
  expect(inject).toHaveBeenCalledWith(expect.stringContaining("rub:cache:ready"));
  await handleMediaMessage(cache, RUB_BASE_URL, '{"type":"rub:cache:take","id":"abc"}', inject);
  expect(cache.take).not.toHaveBeenCalled();
  cache.take.mockResolvedValue(null);
  await handleMediaMessage(cache, RUB_BASE_URL, '{"type":"rub:cache:take","id":7}', inject);
  expect(inject).toHaveBeenCalledWith(expect.stringContaining('"id":7,"result":null'));
});
