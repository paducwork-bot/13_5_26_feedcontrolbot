export class TransportNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransportNetworkError";
  }
}

export interface JsonHttpResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
}

export interface PostJsonRetryOptions {
  fetchFn?: typeof fetch;
  xhrPostFn?: (url: string, body: string, timeoutMs: number) => Promise<JsonHttpResult<unknown>>;
  sleepFn?: (ms: number) => Promise<void>;
  retryDelaysMs?: readonly number[];
  timeoutMs?: number;
}

const DEFAULT_RETRY_DELAYS_MS = [450, 950] as const;
const DEFAULT_TIMEOUT_MS = 12_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function postJsonViaXhr<T>(
  url: string,
  body: string,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<JsonHttpResult<T>> {
  return new Promise((resolve, reject) => {
    if (typeof XMLHttpRequest === "undefined") {
      reject(new TransportNetworkError("XMLHttpRequest is unavailable."));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url, true);
    xhr.timeout = timeoutMs;
    xhr.withCredentials = false;
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.setRequestHeader("Accept", "application/json");
    xhr.onload = () => {
      let data: T | null = null;
      try {
        data = xhr.responseText ? (JSON.parse(xhr.responseText) as T) : null;
      } catch {
        data = null;
      }
      resolve({
        ok: xhr.status >= 200 && xhr.status < 300,
        status: xhr.status,
        data,
      });
    };
    xhr.onerror = () => {
      reject(new TransportNetworkError("XMLHttpRequest network/SSL error."));
    };
    xhr.ontimeout = () => {
      reject(new TransportNetworkError("XMLHttpRequest timed out."));
    };
    xhr.send(body);
  });
}

async function postJsonViaFetch<T>(
  fetchFn: typeof fetch,
  url: string,
  body: string,
): Promise<JsonHttpResult<T>> {
  const response = await fetchFn(url, {
    method: "POST",
    credentials: "omit",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body,
  });
  const data = (await response.json().catch(() => null)) as T | null;
  return {
    ok: response.ok,
    status: response.status,
    data,
  };
}

/**
 * Posts JSON with safe transport-only retries across both ExpoFetchModule (fetch)
 * and React Native's separate RCTHTTPRequestHandler (XMLHttpRequest).
 *
 * Retries ONLY when no HTTP response is received (e.g. iOS -1200 SSL/QUIC abort while
 * resuming from background on cellular 5G), so single-use PKCE codes are never double-spent.
 */
export async function postJsonWithRetry<T>(
  url: string,
  payload: unknown,
  options: PostJsonRetryOptions = {},
): Promise<JsonHttpResult<T>> {
  const fetchFn = options.fetchFn ?? fetch;
  const xhrPostFn = options.xhrPostFn ?? postJsonViaXhr;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const serialized = JSON.stringify(payload);

  const attempts: Array<() => Promise<JsonHttpResult<T>>> = [
    () => postJsonViaFetch<T>(fetchFn, url, serialized),
    () => xhrPostFn(url, serialized, timeoutMs) as Promise<JsonHttpResult<T>>,
    () => postJsonViaFetch<T>(fetchFn, url, serialized),
  ];

  let lastErrorMessage = "Network request failed";
  for (let i = 0; i < attempts.length; i += 1) {
    try {
      return await attempts[i]!();
    } catch (err) {
      lastErrorMessage = err instanceof Error ? err.message : String(err);
      const delay = retryDelaysMs[i];
      if (i < attempts.length - 1 && typeof delay === "number" && delay > 0) {
        await sleepFn(delay);
      }
    }
  }
  throw new TransportNetworkError(lastErrorMessage);
}
