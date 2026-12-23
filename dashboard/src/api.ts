import type {
  CoresResponse,
  MetaResponse,
  OverviewResponse,
  ProcessesResponse,
  SeriesResponse,
} from "./shared/types";

let authToken = "";

export function setAuthToken(token: string) {
  authToken = token;
}

export async function apiGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (authToken) headers.authorization = `Bearer ${authToken}`;
  const res = await fetch(path, {
    signal,
    headers,
  });
  const payload = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok) {
    if (
      res.status === 401 &&
      /^\/api\/(cores|processes|series)/.test(path)
    ) {
      window.dispatchEvent(new Event("ivitals-auth-required"));
    }
    throw new Error(payload?.error ?? `请求失败 (HTTP ${res.status})`);
  }
  return payload as T;
}

/** Browser timezone offset east of UTC, in minutes (UTC+8 → 480). */
export function tzOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

function withTz(params: Record<string, string>): Record<string, string> {
  return { ...params, tzOffset: String(tzOffsetMinutes()) };
}

export async function login(password: string): Promise<string> {
  const res = await fetch("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ password }),
  });
  const payload = (await res.json().catch(() => null)) as
    | { token?: string; error?: string }
    | null;
  if (!res.ok) throw new Error(payload?.error ?? `登录失败 (HTTP ${res.status})`);
  return payload?.token ?? "";
}

export const api = {
  login,
  meta: (signal?: AbortSignal) =>
    apiGet<MetaResponse>(`/api/meta?tzOffset=${tzOffsetMinutes()}`, signal),
  overview: (signal?: AbortSignal) => apiGet<OverviewResponse>("/api/overview", signal),
  series: (params: Record<string, string>, signal?: AbortSignal) =>
    apiGet<SeriesResponse>(
      `/api/series?${new URLSearchParams(withTz(params))}`,
      signal,
    ),
  cores: (params: Record<string, string>, signal?: AbortSignal) =>
    apiGet<CoresResponse>(`/api/cores?${new URLSearchParams(withTz(params))}`, signal),
  processes: (params: Record<string, string>, signal?: AbortSignal) =>
    apiGet<ProcessesResponse>(
      `/api/processes?${new URLSearchParams(withTz(params))}`,
      signal,
    ),
};
