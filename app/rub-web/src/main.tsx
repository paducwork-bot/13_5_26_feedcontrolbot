import "@fontsource/be-vietnam-pro/400.css";
import "@fontsource/be-vietnam-pro/500.css";
import "@fontsource/be-vietnam-pro/600.css";
import "@fontsource/be-vietnam-pro/700.css";
import "@fontsource/space-grotesk/500.css";
import "@fontsource/space-grotesk/700.css";
import { Component, type ErrorInfo, lazy, type ReactNode, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { AuthGate } from "./components/auth-gate";
import { initVideoAccelerator, startBootstrapPrefetch } from "./lib/video-accelerator";
import "./styles.css";

// Kick off Service Worker registration, single-RTT bootstrap, and FeedScreen chunk in parallel before React renders
initVideoAccelerator();
void startBootstrapPrefetch();
const loadFeedScreen = () =>
  import("./screens/feed-screen").then((mod) => ({ default: mod.FeedScreen }));
void loadFeedScreen();
const FeedScreen = lazy(loadFeedScreen);

interface ErrorBoundaryState {
  errorMessage: string | null;
}

class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { errorMessage: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      errorMessage:
        error instanceof Error && error.message
          ? error.message
          : "Ứng dụng gặp lỗi hiển thị ngoài ý muốn.",
    };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("[rub-web] Uncaught render error:", error, info.componentStack);
  }

  render() {
    if (this.state.errorMessage) {
      return (
        <main className="app-shell">
          <div className="empty-state" role="alert">
            <h1>Không thể hiển thị giao diện.</h1>
            <p>{this.state.errorMessage}</p>
            <button
              type="button"
              className="primary-button"
              onClick={() => window.location.reload()}
            >
              Tải lại trang
            </button>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");

createRoot(root).render(
  <StrictMode>
    <AppErrorBoundary>
      <AuthGate>
        <Suspense
          fallback={
            <main className="app-shell">
              <div className="empty-state" role="status">
                <span className="loading-mark" />
                <h1>Đang tải kho video…</h1>
              </div>
            </main>
          }
        >
          <FeedScreen />
        </Suspense>
      </AuthGate>
    </AppErrorBoundary>
  </StrictMode>,
);
