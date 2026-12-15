import { describe, expect, it } from "vitest";
import { getInitials, resolveVideoAspectRatio } from "../src/lib/format.js";

describe("resolveVideoAspectRatio", () => {
  it("computes exact ratios for portrait, tall, square, and landscape dimensions", () => {
    expect(resolveVideoAspectRatio(576, 1024, "portrait")).toBe(0.5625);
    expect(resolveVideoAspectRatio(1080, 2160, "portrait")).toBe(0.5);
    expect(resolveVideoAspectRatio(1080, 1440, "portrait")).toBe(0.75);
    expect(resolveVideoAspectRatio(1080, 1080, "portrait")).toBe(1);
    expect(resolveVideoAspectRatio(1920, 1080, "landscape")).toBe(1.777778);
  });

  it("falls back to orientation defaults when dimensions are missing or invalid", () => {
    expect(resolveVideoAspectRatio(null, null, "portrait")).toBe(0.5625);
    expect(resolveVideoAspectRatio(undefined, 1080, "landscape")).toBe(1.777778);
    expect(resolveVideoAspectRatio(0, 1024, "portrait")).toBe(0.5625);
    expect(resolveVideoAspectRatio(-576, 1024, "portrait")).toBe(0.5625);
  });

  it("clamps extreme outlier aspect ratios to safe layout bounds", () => {
    expect(resolveVideoAspectRatio(100, 1000, "portrait")).toBe(0.25);
    expect(resolveVideoAspectRatio(5000, 500, "landscape")).toBe(4);
  });
});

describe("getInitials", () => {
  it("ignores parenthetical suffixes and punctuation so Vietnamese names render clean initials", () => {
    expect(getInitials("Anh Đức (Chính)")).toBe("AĐ");
    expect(getInitials("@owner")).toBe("OW");
    expect(getInitials("Nguyen Van A")).toBe("NA");
    expect(getInitials("  (Admin)  ")).toBe("AD");
    expect(getInitials("小美 (TikTok)")).toBe("小美");
    expect(getInitials("@@@")).toBe("R");
  });
});
