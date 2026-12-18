import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  AuthLockedView,
  type AuthLockedViewProps,
  canShareOnlyDictCookie,
  normalizeOnlyDictPublicUrl,
} from "../src/components/auth-gate.js";

function makeProps(overrides: Partial<AuthLockedViewProps> = {}): AuthLockedViewProps {
  return {
    ssoMode: "dual",
    onlydictPublicUrl: "https://onlydict.com",
    accountCount: 1,
    sharedCookie: true,
    view: "primary",
    waitingForSso: false,
    recheckingSso: false,
    odEmail: "",
    odPassword: "",
    showOdPassword: false,
    token: "",
    showToken: false,
    submitting: false,
    error: null,
    onChangeView: () => undefined,
    onStartOnlyDictSso: () => undefined,
    onRecheckSso: () => undefined,
    onOdEmailChange: () => undefined,
    onOdPasswordChange: () => undefined,
    onToggleOdPassword: () => undefined,
    onTokenChange: () => undefined,
    onToggleToken: () => undefined,
    onSubmitOnlyDictLogin: () => undefined,
    onSubmitPasskey: () => undefined,
    ...overrides,
  };
}

describe("AuthLockedView", () => {
  it("renders a single OnlyDict SSO CTA without inline inputs in dual mode", () => {
    const html = renderToStaticMarkup(createElement(AuthLockedView, makeProps()));

    expect(html).toContain("Rub by OnlyDict");
    expect(html).toContain(">Tiếp tục với OnlyDict<");
    expect(html).toContain('href="https://onlydict.com"');
    expect(html).toContain('target="_blank"');
    expect(html).not.toContain("<input");
    expect(html).not.toContain("Mở onlydict.com");
    expect(html).not.toContain("hoặc dùng mã truy cập");
    expect(html).toContain("Dùng mã truy cập");
    expect(html).toContain("Quyền riêng tư");
  });

  it("hides the passkey link completely when sso_required", () => {
    const html = renderToStaticMarkup(
      createElement(AuthLockedView, makeProps({ ssoMode: "sso_required", view: "passkey" })),
    );

    expect(html).toContain(">Tiếp tục với OnlyDict<");
    expect(html).not.toContain("Dùng mã truy cập");
    expect(html).not.toContain("<input");
  });

  it("uses a button instead of an external link when cookie sharing is unavailable (loopback)", () => {
    const html = renderToStaticMarkup(
      createElement(AuthLockedView, makeProps({ sharedCookie: false })),
    );

    expect(html).toContain("<button");
    expect(html).toContain(">Tiếp tục với OnlyDict<");
    expect(html).not.toContain('href="https://onlydict.com"');
    expect(html).not.toContain("<input");
  });

  it("shows return-to-tab hint and manual recheck while waiting for OnlyDict", () => {
    const html = renderToStaticMarkup(
      createElement(AuthLockedView, makeProps({ waitingForSso: true })),
    );

    expect(html).toContain("Đăng nhập xong trên onlydict.com rồi quay lại tab này.");
    expect(html).toContain("Kiểm tra lại");
  });

  it("renders the email login view with inline error and back button", () => {
    const html = renderToStaticMarkup(
      createElement(
        AuthLockedView,
        makeProps({
          sharedCookie: false,
          view: "email",
          error: "Vui lòng nhập đầy đủ email và mật khẩu OnlyDict.",
        }),
      ),
    );

    expect(html).toContain('name="email"');
    expect(html).toContain('name="onlydict-password"');
    expect(html).toContain("Vui lòng nhập đầy đủ email và mật khẩu OnlyDict.");
    expect(html).toContain("Quay lại");
    expect(html).not.toContain('name="password"');
  });

  it("renders the passkey view directly without a back button when SSO is off", () => {
    const html = renderToStaticMarkup(
      createElement(AuthLockedView, makeProps({ ssoMode: "off" })),
    );

    expect(html).toContain('name="password"');
    expect(html).toContain("Mở khóa bằng mã truy cập");
    expect(html).not.toContain("Tiếp tục với OnlyDict");
    expect(html).not.toContain("Quay lại");
  });

  it("renders a back button on the passkey view when SSO is enabled", () => {
    const html = renderToStaticMarkup(
      createElement(AuthLockedView, makeProps({ ssoMode: "dual", view: "passkey" })),
    );

    expect(html).toContain('name="password"');
    expect(html).toContain("Mở khóa bằng mã truy cập");
    expect(html).toContain("Quay lại");
  });
});

describe("OnlyDict cookie-sharing and URL helpers", () => {
  it("detects shared parent domains while rejecting loopback, IPs, and lookalike hosts", () => {
    expect(canShareOnlyDictCookie("rub.onlydict.com", "https://onlydict.com", false)).toBe(true);
    expect(canShareOnlyDictCookie("onlydict.com", "https://onlydict.com", false)).toBe(true);
    expect(canShareOnlyDictCookie("RUB.ONLYDICT.COM", "https://onlydict.com/", false)).toBe(true);
    expect(canShareOnlyDictCookie("evilonlydict.com", "https://onlydict.com", false)).toBe(false);
    expect(canShareOnlyDictCookie("rub.example.com", "https://onlydict.com", false)).toBe(false);
    expect(canShareOnlyDictCookie("127.0.0.1", "https://onlydict.com", true)).toBe(false);
    expect(canShareOnlyDictCookie("127.0.0.1", "https://onlydict.com", false)).toBe(false);
    expect(canShareOnlyDictCookie("localhost", "https://onlydict.com", false)).toBe(false);
    expect(canShareOnlyDictCookie("rub.onlydict.com", "https://onlydict.com", true)).toBe(false);
    expect(canShareOnlyDictCookie("", "https://onlydict.com", false)).toBe(false);
  });

  it("normalizes safe http/https URLs and falls back on unsafe schemes", () => {
    expect(normalizeOnlyDictPublicUrl("https://onlydict.com/")).toBe("https://onlydict.com");
    expect(normalizeOnlyDictPublicUrl("javascript:alert(1)")).toBe("https://onlydict.com");
    expect(normalizeOnlyDictPublicUrl("not a url")).toBe("https://onlydict.com");
  });
});
