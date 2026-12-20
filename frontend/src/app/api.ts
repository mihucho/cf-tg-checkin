export class ApiError<T = unknown> extends Error {
  status: number;
  data: T | null;

  constructor(message: string, status: number, data: T | null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}

type UnauthorizedHandler = () => void;

let unauthorizedHandler: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

export async function api<T = unknown>(
  path: string,
  { method = "GET", body, auth = true }: { method?: string; body?: unknown; auth?: boolean } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  const init: RequestInit = {
    method,
    credentials: "same-origin",
    headers,
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let response: Response;
  try {
    response = await fetch(path, init);
  } catch {
    throw new ApiError("网络请求失败，无法连接到服务端", 0, null);
  }

  let data: unknown = null;
  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    data = await response.json().catch(() => null);
  } else {
    const text = await response.text().catch(() => "");
    data = text ? { error: text.slice(0, 300) } : null;
  }

  const record = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  if (response.status === 401) {
    if (auth && typeof unauthorizedHandler === "function") unauthorizedHandler();
    throw new ApiError(String(record?.error || "未登录或登录已过期"), 401, record);
  }
  if (!response.ok) {
    throw new ApiError(String(record?.error || `请求失败（HTTP ${response.status}）`), response.status, record);
  }
  return (data ?? {}) as T;
}
