import { Lock, Eye, EyeOff } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { ApiError, api } from "../lib/api";

interface AuthGateProps {
  children: ReactNode;
}

type AuthState = "checking" | "authenticated" | "locked";

export function AuthGate({ children }: AuthGateProps) {
  const [state, setState] = useState<AuthState>("checking");
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api
      .authStatus(controller.signal)
      .then((res) => {
        setState(!res.authRequired || res.authenticated ? "authenticated" : "locked");
      })
      .catch(() => {
        // Fallback to showing app if status endpoint fails on older dev proxy
        setState("authenticated");
      });

    const handleUnauthorized = () => {
      setState("locked");
    };
    window.addEventListener("rub:unauthorized", handleUnauthorized);
    return () => {
      controller.abort();
      window.removeEventListener("rub:unauthorized", handleUnauthorized);
    };
  }, []);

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
      await api.login(trimmed);
      setToken("");
      setState("authenticated");
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : "Không thể đăng nhập. Vui lòng thử lại.",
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
            Nhập mã truy cập để xem kho video và đồng bộ hồ sơ cá nhân.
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

  return <>{children}</>;
}
