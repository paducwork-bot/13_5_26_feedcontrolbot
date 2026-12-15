import { AlertTriangle, ExternalLink, Eye, EyeOff, Link2, Lock, LogOut, RefreshCw } from "lucide-react";
import {
  createContext,
  type FormEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { AuthStatusResponse, AuthUser, SsoMode } from "../../shared/contracts";
import { ApiError, api } from "../lib/api";
import {
  clearAcceleratorMediaCache,
  resetBootstrapCache,
  startBootstrapPrefetch,
} from "../lib/video-accelerator";

export interface AuthSessionContextValue {
  user: AuthUser | null;
  authRequired: boolean;
  isLoopback: boolean;
  accountCount: number;
  ssoMode: SsoMode;
  onlydictPublicUrl: string;
  switchAccount: (nextUser: AuthUser) => void;
  logout: () => Promise<void>;
}

const AuthSessionContext = createContext<AuthSessionContextValue>({
  user: null,
  authRequired: false,
  isLoopback: false,
  accountCount: 0,
  ssoMode: "off",
  onlydictPublicUrl: "https://onlydict.com",
  switchAccount: () => undefined,
  logout: async () => undefined,
});

export function useAuthSession(): AuthSessionContextValue {
  return useContext(AuthSessionContext);
}

interface AuthGateProps {
  children: ReactNode;
}

type AuthState = "checking" | "authenticated" | "locked" | "conflict" | "upstream_unavailable";

export function AuthGate({ children }: AuthGateProps) {
  const [state, setState] = useState<AuthState>("checking");
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [isLoopback, setIsLoopback] = useState(false);
  const [accountCount, setAccountCount] = useState(0);
  const [ssoMode, setSsoMode] = useState<SsoMode>("off");
  const [onlydictPublicUrl, setOnlydictPublicUrl] = useState("https://onlydict.com");
  const [authStatusSnapshot, setAuthStatusSnapshot] = useState<AuthStatusResponse | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState(0);

  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [odEmail, setOdEmail] = useState("");
  const [odPassword, setOdPassword] = useState("");
  const [showOdPassword, setShowOdPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyAuthStatus = useCallback((res: AuthStatusResponse) => {
    setAuthStatusSnapshot(res);
    setAuthRequired(res.authRequired);
    setIsLoopback(Boolean(res.isLoopback));
    setAccountCount(res.accountCount ?? 0);
    setSsoMode(res.ssoMode ?? "off");
    if (res.onlydictPublicUrl) setOnlydictPublicUrl(res.onlydictPublicUrl);
    setUser(res.user ?? null);

    if (res.conflict) {
      setState("conflict");
    } else if (res.upstreamUnavailable) {
      setState("upstream_unavailable");
    } else if (!res.authRequired || res.authenticated) {
      setState("authenticated");
    } else {
      setState("locked");
    }
  }, []);

  const refreshAuthStatus = useCallback(
    async (signal?: AbortSignal) => {
      const res = await api.authStatus(signal);
      applyAuthStatus(res);
      return res;
    },
    [applyAuthStatus],
  );

  useEffect(() => {
    const controller = new AbortController();
    void startBootstrapPrefetch().then((boot) => {
      if (controller.signal.aborted) return;
      if (boot?.auth) {
        applyAuthStatus(boot.auth);
        return;
      }
      return refreshAuthStatus(controller.signal).catch(() => {
        if (!controller.signal.aborted) setState("authenticated");
      });
    });

    const handleUnauthorized = () => {
      clearAcceleratorMediaCache();
      resetBootstrapCache();
      setUser(null);
      void refreshAuthStatus().catch(() => setState("locked"));
    };
    const handleConflictOrOutage = () => {
      resetBootstrapCache();
      void refreshAuthStatus().catch(() => setState("locked"));
    };
    window.addEventListener("rub:unauthorized", handleUnauthorized);
    window.addEventListener("rub:auth-conflict", handleConflictOrOutage);
    window.addEventListener("rub:auth-unavailable", handleConflictOrOutage);
    return () => {
      controller.abort();
      window.removeEventListener("rub:unauthorized", handleUnauthorized);
      window.removeEventListener("rub:auth-conflict", handleConflictOrOutage);
      window.removeEventListener("rub:auth-unavailable", handleConflictOrOutage);
    };
  }, [applyAuthStatus, refreshAuthStatus]);

  useEffect(() => {
    if (state !== "locked") return;
    const win = window as unknown as {
      __RUB_MOBILE_APP__?: boolean;
      ReactNativeWebView?: { postMessage?: (msg: string) => void };
    };
    if (!win.__RUB_MOBILE_APP__) return;
    try {
      win.ReactNativeWebView?.postMessage?.(JSON.stringify({ type: "rub:logout" }));
    } catch {
      // Non-native browser environment
    }
  }, [state]);

  const switchAccount = useCallback((nextUser: AuthUser) => {
    resetBootstrapCache();
    setUser(nextUser);
    setState("authenticated");
    setSessionEpoch((prev) => prev + 1);
  }, []);

  const logout = useCallback(async () => {
    clearAcceleratorMediaCache();
    resetBootstrapCache();
    setError(null);
    try {
      await api.logout();
    } catch {
      // Proceed to re-check status even on transient error
    }
    try {
      const rnBridge = (window as unknown as { ReactNativeWebView?: { postMessage?: (msg: string) => void } })
        .ReactNativeWebView;
      rnBridge?.postMessage?.(JSON.stringify({ type: "rub:logout" }));
    } catch {
      // Non-native browser environment
    }
    try {
      const status = await refreshAuthStatus();
      if (status.authenticated) {
        setSessionEpoch((prev) => prev + 1);
      }
    } catch {
      setUser(null);
      setState("locked");
    }
  }, [refreshAuthStatus]);

  const handleLinkOnlyDict = useCallback(async () => {
    const csrf = authStatusSnapshot?.linkCsrfToken;
    if (!csrf) {
      setError("Thiếu mã bảo mật liên kết. Hãy bấm Kiểm tra lại.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.linkOnlyDict(csrf);
      resetBootstrapCache();
      setUser(res.user);
      setAuthStatusSnapshot((prev) => (prev ? { ...prev, conflict: false, authenticated: true } : prev));
      setSessionEpoch((prev) => prev + 1);
      setState("authenticated");
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Không thể liên kết tài khoản OnlyDict lúc này. Vui lòng thử lại.",
      );
    } finally {
      setSubmitting(false);
    }
  }, [authStatusSnapshot?.linkCsrfToken]);

  const contextValue = useMemo<AuthSessionContextValue>(
    () => ({
      user,
      authRequired,
      isLoopback,
      accountCount,
      ssoMode,
      onlydictPublicUrl,
      switchAccount,
      logout,
    }),
    [accountCount, authRequired, isLoopback, logout, onlydictPublicUrl, ssoMode, switchAccount, user],
  );

  async function handleOnlyDictLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleanEmail = odEmail.trim();
    if (!cleanEmail || !odPassword) {
      setError("Vui lòng nhập đầy đủ email và mật khẩu OnlyDict.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.loginOnlyDict(cleanEmail, odPassword);
      resetBootstrapCache();
      setOdPassword("");
      const status = await refreshAuthStatus();
      if (status.authenticated) {
        setSessionEpoch((prev) => prev + 1);
      }
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Không thể đăng nhập OnlyDict. Vui lòng thử lại.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setError("Vui lòng nhập mã truy cập.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.login(trimmed);
      resetBootstrapCache();
      setToken("");
      // Re-check auth status in case OnlyDict SSO cookie is ALSO present -> triggers clean link flow instead of silent conflict!
      if (ssoMode !== "off") {
        const status = await refreshAuthStatus();
        if (status.authenticated) {
          setSessionEpoch((prev) => prev + 1);
        }
      } else {
        if (res.user) {
          setUser(res.user);
        } else {
          await refreshAuthStatus().catch(() => undefined);
        }
        setSessionEpoch((prev) => prev + 1);
        setState("authenticated");
      }
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Không thể đăng nhập. Vui lòng thử lại.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  if (state === "checking") {
    return (
      <main className="app-shell auth-shell">
        <div className="auth-card" role="status" aria-live="polite">
          <div className="auth-icon" aria-hidden="true">
            <Lock size={22} />
          </div>
          <p className="auth-subtitle">Đang kiểm tra phiên truy cập…</p>
        </div>
      </main>
    );
  }

  if (state === "conflict") {
    const rubLabel = authStatusSnapshot?.rubSession?.displayName ?? "Rub-Web";
    const rubId = authStatusSnapshot?.rubSession?.userId ?? "";
    const odEmail =
      authStatusSnapshot?.onlydictSession?.email ??
      authStatusSnapshot?.onlydictSession?.name ??
      "OnlyDict";
    const canLink = Boolean(authStatusSnapshot?.canLink && authStatusSnapshot?.linkCsrfToken);
    return (
      <main className="app-shell auth-shell">
        <div className="auth-card auth-card-wide" role="alert">
          <div className="auth-icon auth-icon-warn" aria-hidden="true">
            <Link2 size={24} />
          </div>
          <h1 className="auth-title">Liên kết tài khoản OnlyDict</h1>
          <p className="auth-subtitle">
            {authStatusSnapshot?.conflictMessageVi ??
              "Phát hiện đồng thời phiên OnlyDict và phiên Rub-Web trên cùng trình duyệt."}
          </p>
          <div className="auth-conflict-box">
            <div>
              <span>OnlyDict:</span> <strong>{odEmail}</strong>
            </div>
            <div>
              <span>Rub-Web:</span>{" "}
              <strong>
                {rubLabel}
                {rubId ? ` (${rubId})` : ""}
              </strong>
            </div>
          </div>
          {error ? (
            <p className="auth-error" role="alert">
              {error}
            </p>
          ) : null}
          {canLink ? (
            <button
              type="button"
              className="primary-button auth-submit"
              disabled={submitting}
              onClick={() => void handleLinkOnlyDict()}
            >
              <Link2 size={16} />
              {submitting
                ? "Đang liên kết & đồng bộ…"
                : `Liên kết OnlyDict vào hồ sơ ${rubLabel}`}
            </button>
          ) : null}
          <button
            type="button"
            className="secondary-button auth-submit"
            disabled={submitting}
            onClick={() => void logout()}
          >
            <LogOut size={15} /> Đăng xuất Rub-Web (dùng riêng OnlyDict)
          </button>
          <button
            type="button"
            className="auth-link-btn"
            disabled={submitting}
            onClick={() => {
              setError(null);
              void refreshAuthStatus();
            }}
          >
            <RefreshCw size={13} /> Kiểm tra lại phiên
          </button>
        </div>
      </main>
    );
  }

  if (state === "upstream_unavailable") {
    return (
      <main className="app-shell auth-shell">
        <div className="auth-card auth-card-wide" role="alert">
          <div className="auth-icon auth-icon-warn" aria-hidden="true">
            <AlertTriangle size={24} />
          </div>
          <h1 className="auth-title">OnlyDict tạm gián đoạn</h1>
          <p className="auth-subtitle">
            Không thể xác thực phiên OnlyDict (<code>{onlydictPublicUrl}</code>) lúc này. Để đảm
            bảo an toàn phiên đăng nhập, Rub-Web không tự bỏ qua xác thực.
          </p>
          <button
            type="button"
            className="primary-button auth-submit"
            onClick={() => void refreshAuthStatus()}
          >
            <RefreshCw size={15} /> Thử kiểm tra lại
          </button>
          {ssoMode === "dual" ? (
            <a
              className="secondary-button auth-submit"
              href={onlydictPublicUrl}
              rel="noreferrer"
            >
              <ExternalLink size={15} /> Mở OnlyDict kiểm tra phiên
            </a>
          ) : null}
        </div>
      </main>
    );
  }

  if (state === "locked") {
    const showSso = ssoMode !== "off";
    const showPasskey = ssoMode !== "sso_required";
    const onlydictHost =
      onlydictPublicUrl.replace(/^https?:\/\//i, "").replace(/\/.*$/, "") || "onlydict.com";
    return (
      <main className="app-shell auth-shell">
        <div className="auth-card">
          <div className="auth-icon" aria-hidden="true">
            <Lock size={24} />
          </div>
          <h1 className="auth-title">Rub by OnlyDict</h1>
          <p className="auth-subtitle">
            {showSso
              ? "Đăng nhập bằng tài khoản OnlyDict để đồng bộ hồ sơ & từ vựng học tập."
              : accountCount > 1
                ? "Nhập mã truy cập của tài khoản bạn muốn dùng — mỗi mã là một hồ sơ và luồng AI đề xuất riêng biệt."
                : "Nhập mã truy cập để xem kho video và đồng bộ hồ sơ cá nhân."}
          </p>

          {showSso ? (
            <form className="auth-sso-stack" onSubmit={handleOnlyDictLogin}>
              <div className="auth-field">
                <input
                  type="email"
                  name="email"
                  autoComplete="email"
                  placeholder="Email tài khoản OnlyDict…"
                  value={odEmail}
                  onChange={(e) => setOdEmail(e.target.value)}
                  disabled={submitting}
                  className="auth-input"
                />
              </div>
              <div className="auth-field">
                <input
                  type={showOdPassword ? "text" : "password"}
                  name="onlydict-password"
                  autoComplete="current-password"
                  placeholder="Mật khẩu OnlyDict…"
                  value={odPassword}
                  onChange={(e) => setOdPassword(e.target.value)}
                  disabled={submitting}
                  className="auth-input"
                />
                <button
                  type="button"
                  className="auth-toggle"
                  onClick={() => setShowOdPassword((prev) => !prev)}
                  aria-label={showOdPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                >
                  {showOdPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
              <button
                type="submit"
                className="primary-button auth-submit"
                disabled={submitting}
              >
                {submitting ? "Đang xác thực OnlyDict…" : `Tiếp tục với OnlyDict (${onlydictHost})`}
              </button>
              <a
                className="secondary-button auth-submit auth-sso-button"
                href={onlydictPublicUrl}
                target="_blank"
                rel="noreferrer"
              >
                <ExternalLink size={15} /> Mở {onlydictHost} (Google / Apple / Đăng ký)
              </a>
            </form>
          ) : null}

          {showSso && showPasskey ? (
            <div className="auth-divider">
              <span>hoặc dùng mã truy cập Rub-Web</span>
            </div>
          ) : null}

          {showPasskey ? (
            <form className="auth-sso-stack" onSubmit={handleSubmit}>
              <div className="auth-field">
                <input
                  type={showToken ? "text" : "password"}
                  name="password"
                  autoComplete="current-password"
                  placeholder="Nhập mã truy cập…"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  disabled={submitting}
                  autoFocus={!showSso}
                  className="auth-input"
                />
                <button
                  type="button"
                  className="auth-toggle"
                  onClick={() => setShowToken((prev) => !prev)}
                  aria-label={showToken ? "Ẩn mã truy cập" : "Hiện mã truy cập"}
                >
                  {showToken ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
              {error ? (
                <p className="auth-error" role="alert">
                  {error}
                </p>
              ) : null}
              <button
                type="submit"
                className={`${showSso ? "secondary-button" : "primary-button"} auth-submit`}
                disabled={submitting}
              >
                {submitting ? "Đang xác thực…" : "Mở khóa bằng mã truy cập"}
              </button>
            </form>
          ) : error ? (
            <p className="auth-error" role="alert">
              {error}
            </p>
          ) : null}
          <div className="auth-legal-links">
            <a href="/privacy" target="_blank" rel="noreferrer">
              Quyền riêng tư
            </a>
            <span aria-hidden="true">·</span>
            <a href="/terms" target="_blank" rel="noreferrer">
              Điều khoản
            </a>
            <span aria-hidden="true">·</span>
            <a href="/support" target="_blank" rel="noreferrer">
              Hỗ trợ
            </a>
          </div>
        </div>
      </main>
    );
  }

  return (
    <AuthSessionContext.Provider value={contextValue}>
      <div key={`${user?.userId ?? "default"}-${sessionEpoch}`} className="auth-session-root">
        {children}
      </div>
    </AuthSessionContext.Provider>
  );
}
