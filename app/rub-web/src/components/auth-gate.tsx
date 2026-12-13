import { Eye, EyeOff, Lock } from "lucide-react";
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
import type { AuthUser } from "../../shared/contracts";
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
  switchAccount: (nextUser: AuthUser) => void;
  logout: () => Promise<void>;
}

const AuthSessionContext = createContext<AuthSessionContextValue>({
  user: null,
  authRequired: false,
  isLoopback: false,
  accountCount: 0,
  switchAccount: () => undefined,
  logout: async () => undefined,
});

export function useAuthSession(): AuthSessionContextValue {
  return useContext(AuthSessionContext);
}

interface AuthGateProps {
  children: ReactNode;
}

type AuthState = "checking" | "authenticated" | "locked";

export function AuthGate({ children }: AuthGateProps) {
  const [state, setState] = useState<AuthState>("checking");
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [isLoopback, setIsLoopback] = useState(false);
  const [accountCount, setAccountCount] = useState(0);
  const [sessionEpoch, setSessionEpoch] = useState(0);

  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshAuthStatus = useCallback(async (signal?: AbortSignal) => {
    const res = await api.authStatus(signal);
    setAuthRequired(res.authRequired);
    setIsLoopback(Boolean(res.isLoopback));
    setAccountCount(res.accountCount ?? 0);
    setUser(res.user ?? null);
    setState(!res.authRequired || res.authenticated ? "authenticated" : "locked");
    return res;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void startBootstrapPrefetch()
      .then((boot) => {
        if (controller.signal.aborted) return;
        if (boot?.auth) {
          const res = boot.auth;
          setAuthRequired(res.authRequired);
          setIsLoopback(Boolean(res.isLoopback));
          setAccountCount(res.accountCount ?? 0);
          setUser(res.user ?? null);
          setState(!res.authRequired || res.authenticated ? "authenticated" : "locked");
          return;
        }
        return refreshAuthStatus(controller.signal).catch(() => {
          // Fallback to showing app if status endpoint fails on older dev proxy
          if (!controller.signal.aborted) setState("authenticated");
        });
      });

    const handleUnauthorized = () => {
      clearAcceleratorMediaCache();
      resetBootstrapCache();
      setUser(null);
      setState("locked");
    };
    window.addEventListener("rub:unauthorized", handleUnauthorized);
    return () => {
      controller.abort();
      window.removeEventListener("rub:unauthorized", handleUnauthorized);
    };
  }, [refreshAuthStatus]);

  const switchAccount = useCallback((nextUser: AuthUser) => {
    resetBootstrapCache();
    setUser(nextUser);
    setState("authenticated");
    setSessionEpoch((prev) => prev + 1);
  }, []);

  const logout = useCallback(async () => {
    clearAcceleratorMediaCache();
    resetBootstrapCache();
    try {
      await api.logout();
    } catch {
      // Proceed to re-check status even on transient error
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

  const contextValue = useMemo<AuthSessionContextValue>(
    () => ({
      user,
      authRequired,
      isLoopback,
      accountCount,
      switchAccount,
      logout,
    }),
    [accountCount, authRequired, isLoopback, logout, switchAccount, user],
  );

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
      if (res.user) {
        setUser(res.user);
      } else {
        await refreshAuthStatus().catch(() => undefined);
      }
      setSessionEpoch((prev) => prev + 1);
      setState("authenticated");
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

  if (state === "locked") {
    return (
      <main className="app-shell auth-shell">
        <form className="auth-card" onSubmit={handleSubmit}>
          <div className="auth-icon" aria-hidden="true">
            <Lock size={24} />
          </div>
          <h1 className="auth-title">Kho Video Riêng Tư</h1>
          <p className="auth-subtitle">
            {accountCount > 1
              ? "Nhập mã truy cập của tài khoản bạn muốn dùng — mỗi mã là một hồ sơ và luồng AI đề xuất riêng biệt."
              : "Nhập mã truy cập để xem kho video và đồng bộ hồ sơ cá nhân."}
          </p>
          <div className="auth-field">
            <input
              type={showToken ? "text" : "password"}
              name="password"
              autoComplete="current-password"
              placeholder="Nhập mã truy cập…"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              disabled={submitting}
              autoFocus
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
          <button type="submit" className="primary-button auth-submit" disabled={submitting}>
            {submitting ? "Đang xác thực…" : "Mở khóa"}
          </button>
        </form>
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
