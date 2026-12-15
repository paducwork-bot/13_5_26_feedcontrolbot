// This module runs independently of React and Zod in the production HTML.
// The module registry shares its one request with the normal app entry.
let sessionId = "";
let pending: ReturnType<typeof beginBootstrap> | null = null;
let controller: AbortController | null = null;

export function getInitialSessionId(): string {
  if (!sessionId) {
    sessionId = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }
  return sessionId;
}

async function fetchBootstrap(signal: AbortSignal): Promise<Response | null> {
  const query = new URLSearchParams({
    sessionId: getInitialSessionId(),
    limit: "12",
    includeExercises: "1",
  });
  try {
    return await fetch(`/api/bootstrap?${query}`, { credentials: "same-origin", signal });
  } catch {
    // The app falls back to auth/status and a normal feed load.
    return null;
  }
}

function beginBootstrap() {
  const current = new AbortController();
  controller = current;
  const timer = setTimeout(() => current.abort(), 15_000);
  return { current, timer, response: fetchBootstrap(current.signal) };
}

export async function takeBootstrapRequest<T>(
  read: (response: Response) => Promise<T>,
): Promise<T | null> {
  const request = pending ?? beginBootstrap();
  pending = null;
  try {
    const response = await request.response;
    if (!response || request.current.signal.aborted) return null;
    return await read(response);
  } finally {
    clearTimeout(request.timer);
    if (controller === request.current) controller = null;
  }
}

export function resetBootstrapRequest(): void {
  controller?.abort();
  if (pending) clearTimeout(pending.timer);
  controller = null;
  pending = null;
  sessionId = "";
}

if (typeof window !== "undefined") pending = beginBootstrap();
