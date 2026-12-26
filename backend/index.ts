/**
 * Worker 入口：
 *  - /api/login、/api/session、/api/logout 在这里处理（Cookie + HMAC 签名）
 *  - 其他 /api/* 需要登录，转发给唯一的 Durable Object（TgAgent）
 *  - 静态管理界面由 Workers Assets 直接服务
 *  - Cron Trigger 只是兜底：正常调度靠 DO alarm
 */
import { TgAgent } from "./agent";
import { BUILD } from "./version";
import { checkUpdate } from "./update";
import type { Env } from "./env";
import { HOOK_PATH_PATTERN, shouldBlockWorkersDevHost } from "./gateway";

export { TgAgent };

const COOKIE_NAME = "tg_checkin";
/** 登录有效期：7 天（无状态 token，登出只清浏览器 Cookie，改密码/密钥才能全端失效） */
const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;
/** API 请求体上限 */
const MAX_BODY_BYTES = 64 * 1024;
/** 入站 Webhook 请求体上限（独立于管理接口的 64 KB） */
const HOOK_MAX_BODY_BYTES = 16 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  // 只影响 https 访问；自建纯 http 部署会被浏览器忽略，不会造成问题
  "strict-transport-security": "max-age=31536000; includeSubDomains",
};

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      // 状态随时在变，绝对不能让浏览器/边缘缓存住
      "cache-control": "no-store",
      ...SECURITY_HEADERS,
      ...headers,
    },
  });
}

/** 转发 DO 响应时补齐统一响应头（no-store + 安全头），避免代理出口漏掉安全头 */
function withProxyHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  headers.delete("expires");
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, headers });
}

function base64url(bytes: ArrayBuffer): string {
  const binary = String.fromCharCode(...new Uint8Array(bytes));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function secretOf(env: Env): string | null {
  const secret = env.SESSION_SECRET || env.ADMIN_PASSWORD;
  return secret ? secret : null;
}

async function digestHex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 口令比较：两侧各自 SHA-256 成等长十六进制串后再常量时间比较（不泄露长度） */
async function passwordMatches(input: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([digestHex(input), digestHex(expected)]);
  return constantTimeEqual(a, b);
}

async function sign(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return base64url(signature);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

/**
 * 按字节流读取请求体并封顶，超出上限立即停止；返回原始字节（不解码，供 HMAC 校验）。
 */
async function readBytesLimited(request: Request, maxBytes: number): Promise<{ ok: true; body: Uint8Array } | { ok: false }> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false };
  if (!request.body) return { ok: true, body: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false };
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, body: merged };
}

/**
 * 按字节流读取请求体并封顶，超出上限立即停止。
 */
async function readBodyLimited(request: Request, maxBytes: number): Promise<{ ok: true; body: string } | { ok: false }> {
  const limited = await readBytesLimited(request, maxBytes);
  if (!limited.ok) return limited;
  return { ok: true, body: new TextDecoder().decode(limited.body) };
}

async function isAuthenticated(request: Request, env: Env): Promise<boolean> {
  const secret = secretOf(env);
  if (!secret) return false;
  const token = readCookie(request, COOKIE_NAME);
  if (!token) return false;
  const [version, expRaw, signature] = token.split(".");
  if (version !== "v1" || !expRaw || !signature) return false;
  const expires = Number(expRaw);
  if (!Number.isFinite(expires) || expires < Date.now()) return false;
  const expected = await sign(secret, `v1.${expires}`);
  return constantTimeEqual(expected, signature);
}

function cookieHeader(value: string, maxAgeSeconds: number): string {
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}; Secure`;
}

/**
 * 拿到唯一的 DO stub。
 *
 * `DO_LOCATION_HINT`（可选）决定 DO 创建在哪个区域，从而决定连 Telegram 的出口区域。
 * 注意：locationHint 只在 **创建时** 生效，已有实例不会被迁移。
 */
function agentStub(env: Env) {
  const id = env.TG_AGENT.idFromName("main");
  const hint = env.DO_LOCATION_HINT?.trim();
  return hint ? env.TG_AGENT.get(id, { locationHint: hint as DurableObjectLocationHint }) : env.TG_AGENT.get(id);
}

interface TurnstileConfig {
  siteKey: string;
  secretKey: string;
}

/**
 * Turnstile 配置来源：**环境变量优先**（运维场景），否则用设置页里存的。
 * 两个 key 都齐了才启用 —— 只配一半视为没配，避免半残配置把人锁在门外。
 *
 * 设置页存在 DO 里，这里查一次并缓存 30 秒（登录是低频操作，够用且不啰嗦）。
 */
let turnstileCache: { at: number; value: TurnstileConfig | null } | null = null;

function turnstileFromEnv(env: Env): TurnstileConfig | null {
  const siteKey = (env.TURNSTILE_SITE_KEY ?? "").trim();
  const secretKey = (env.TURNSTILE_SECRET_KEY ?? "").trim();
  if (!siteKey || !secretKey) return null;
  return { siteKey, secretKey };
}

async function turnstileOf(env: Env): Promise<TurnstileConfig | null> {
  const fromEnv = turnstileFromEnv(env);
  if (fromEnv) return fromEnv;

  if (turnstileCache && Date.now() - turnstileCache.at < 30_000) return turnstileCache.value;

  // 只有 DO 明确应答（2xx 且结构完整）才写缓存：临时故障 / 非 2xx / 解析失败都不缓存，
  // 避免「一次瞬时错误让 Turnstile 在 30 秒内被当成未启用」
  try {
    const response = await agentStub(env).fetch("https://agent/auth/turnstile", {
      method: "GET",
      headers: { "x-internal-call": "turnstile" },
    });
    if (!response.ok) return null;
    const data = (await response.json()) as { siteKey?: string | null; secretKey?: string | null };
    if (data.siteKey && data.secretKey) {
      const value = { siteKey: data.siteKey, secretKey: data.secretKey };
      turnstileCache = { at: Date.now(), value };
      return value;
    }
    if (data.siteKey === null && data.secretKey === null) {
      turnstileCache = { at: Date.now(), value: null };
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

/** 设置页改了配置后清掉缓存，立刻生效 */
function invalidateTurnstileCache() {
  turnstileCache = null;
}

const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/**
 * 校验 Turnstile token。
 *
 * 失败一律 **fail closed**：校验服务不可用时拒绝登录（而不是放过）。
 * 如果 Turnstile 出故障需要应急登录，把 TURNSTILE_SECRET_KEY 删掉即可（Turnstile 视为未启用）。
 */
async function verifyTurnstile(
  config: TurnstileConfig,
  token: string,
  ip: string,
): Promise<{ ok: boolean; error?: string }> {
  if (!token) return { ok: false, error: "请先完成人机验证" };

  const form = new FormData();
  form.set("secret", config.secretKey);
  form.set("response", token);
  if (ip && ip !== "unknown") form.set("remoteip", ip);

  try {
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(8000),
    });
    const data = (await response.json()) as { success?: boolean; "error-codes"?: string[] };
    if (data.success) return { ok: true };
    const codes = (data["error-codes"] ?? []).join(",");
    return { ok: false, error: codes ? `人机验证未通过（${codes}）` : "人机验证未通过" };
  } catch {
    return { ok: false, error: "人机验证服务暂时不可用，请稍后再试" };
  }
}

/**
 * 登录限速：同一来源失败 10 次 / 10 分钟就锁定（429）。
 * 计数落在 DO 的 SQLite 里，多 colo 一致。
 *
 * mode=peek 只查询是否被封；mode=fail / mode=success 记录结果。
 */
async function authThrottle(
  env: Env,
  ip: string,
  mode: "peek" | "fail" | "success",
): Promise<{ allowed: boolean; retryAfterSeconds: number; justLocked: boolean }> {
  try {
    const response = await agentStub(env).fetch("https://agent/auth/attempt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ip, mode }),
    });
    const data = (await response.json()) as {
      allowed?: boolean;
      retryAfterSeconds?: number;
      justLocked?: boolean;
    };
    return {
      allowed: data.allowed !== false,
      retryAfterSeconds: Number(data.retryAfterSeconds ?? 0),
      justLocked: data.justLocked === true,
    };
  } catch {
    // DO 不可用时不要把人锁在门外
    return { allowed: true, retryAfterSeconds: 0, justLocked: false };
  }
}

/**
 * 口令被锁定时通知一次（DO 侧有 1 小时节流）。
 * 只在「刚锁定」这一刻调用，避免每次失败都打扰。
 */
async function notifyLoginLocked(env: Env, ip: string, retryAfterSeconds: number): Promise<void> {
  try {
    await agentStub(env).fetch("https://agent/notify/event", {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-call": "notify" },
      body: JSON.stringify({
        type: "login_failed",
        detail: `来源 IP ${ip} 连续输错口令，已锁定 ${Math.ceil(retryAfterSeconds / 60)} 分钟。`,
      }),
    });
  } catch {
    /* 通知失败不影响登录流程 */
  }
}

/** 状态变更类请求：浏览器跨站发来的（Origin 与本站不一致）直接拒绝 */
function originRejected(request: Request, url: URL): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false; // curl / 服务端调用没有 Origin
  try {
    return new URL(origin).host !== url.host;
  } catch {
    return true;
  }
}

async function proxyToAgent(request: Request, env: Env, url: URL): Promise<Response> {
  const doPath = url.pathname.replace(/^\/api/, "");
  const target = `https://agent${doPath}${url.search}`;
  const init: RequestInit = {
    method: request.method,
    headers: {
      "content-type": request.headers.get("content-type") ?? "application/json",
      // 把 Worker 侧的 colo 带给 DO，便于观察「这次运行从哪个机房出去」
      ...(request.cf?.colo ? { "x-cf-colo": String(request.cf.colo) } : {}),
    },
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    // 模板导入预览 / 确认按「文件 ≤64 KB」在 DO 里校验解码后的文本；外层 JSON 包装（引号/换行转义）留足余量
    const limit =
      url.pathname === "/api/templates/import" || url.pathname === "/api/templates"
        ? MAX_BODY_BYTES * 4
        : MAX_BODY_BYTES;
    const limited = await readBodyLimited(request, limit);
    if (!limited.ok) {
      return json({ error: `请求体过大（上限 ${Math.round(limit / 1024)} KB）` }, 413);
    }
    init.body = limited.body;
  }
  const response = await agentStub(env).fetch(target, init);
  return withProxyHeaders(response);
}

/**
 * 入站 Webhook 代理：不走登录 Cookie / Origin 校验，只做方法、16 KB 体积上限与 no-store。
 * 使用独立转发路径：原始字节 body 原样转发（不经过字符串解码重编码，保证 HMAC 能校验原始字节），
 * 只透传白名单请求头；通道 token / HMAC 校验由 DO 在 serialize() 内完成。
 */
async function proxyHookToAgent(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "POST") {
    return json({ error: "仅支持 POST 请求" }, 405, { allow: "POST" });
  }
  const limited = await readBytesLimited(request, HOOK_MAX_BODY_BYTES);
  if (!limited.ok) {
    return json({ error: `请求体过大（上限 ${Math.round(HOOK_MAX_BODY_BYTES / 1024)} KB）` }, 413);
  }
  const headers: Record<string, string> = {};
  for (const name of [
    "content-type",
    "authorization",
    "x-hook-token",
    "idempotency-key",
    "x-hook-signature",
    "x-hook-timestamp",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  const colo = request.cf?.colo ? String(request.cf.colo) : request.headers.get("x-cf-colo");
  if (colo) headers["x-cf-colo"] = colo;
  const clientIp = request.headers.get("cf-connecting-ip");
  if (clientIp) headers["x-hook-client-ip"] = clientIp.slice(0, 64);
  const doPath = url.pathname.replace(/^\/api/, "");
  const response = await agentStub(env).fetch(`https://agent${doPath}${url.search}`, {
    method: "POST",
    headers,
    body: limited.body,
  });
  return withProxyHeaders(response);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // 走 workers.dev 时只放行 /api/hook/*（管理界面与静态资源一律拒绝），避免绕过 Cloudflare Access
    if (shouldBlockWorkersDevHost(url.hostname, url.pathname)) {
      return json({ error: "该域名仅允许访问入站 Webhook 接口" }, 403);
    }

    // 只允许指定 Host（配置了 ALLOWED_HOSTS 时）：防止绕过 Cloudflare Access 直连 workers.dev
    const allowedHosts = (env.ALLOWED_HOSTS ?? "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (allowedHosts.length && !allowedHosts.includes(url.hostname.toLowerCase())) {
      return json({ error: "该域名不允许访问" }, 403);
    }

    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    const path = url.pathname;

    // 入站 Webhook：路径精确匹配，在登录校验之前放行，不走 Cookie / Origin 校验，由 DO 校验通道 token
    if (HOOK_PATH_PATTERN.test(path)) {
      try {
        return await proxyHookToAgent(request, env, url);
      } catch (error) {
        console.error("proxy hook to agent failed", error);
        return json({ error: "服务暂时不可用，请稍后重试" }, 502);
      }
    }

    // 公开：用来确认线上跑的是哪一版（不暴露任何配置）
    if (path === "/api/version") {
      return json({ ...BUILD, worker: "cf-tg-checkin" }, 200, { "cache-control": "no-store" });
    }

    if (path === "/api/session") {
      return json({
        authenticated: await isAuthenticated(request, env),
        needsSetup: !secretOf(env),
        // 站点 key 是公开信息；配了才会在登录页渲染 Turnstile
        turnstileSiteKey: (await turnstileOf(env))?.siteKey ?? null,
      });
    }

    if (path === "/api/login" && request.method === "POST") {
      // 登录也是状态变更（会下发 Cookie），同样挡掉跨站来源
      if (originRejected(request, url)) return json({ error: "请求来源不被允许" }, 403);

      const secret = secretOf(env);
      if (!secret) {
        return json({ error: "还没有配置 ADMIN_PASSWORD，请先执行 wrangler secret put ADMIN_PASSWORD" }, 500);
      }
      let password = "";
      let turnstileToken = "";
      const limited = await readBodyLimited(request, 4096);
      if (!limited.ok) return json({ error: "请求体过大" }, 413);
      try {
        const parsed = JSON.parse(limited.body || "{}") as { password?: string; turnstileToken?: string };
        password = String(parsed.password ?? "");
        turnstileToken = String(parsed.turnstileToken ?? "");
      } catch {
        return json({ error: "请求格式错误" }, 400);
      }

      const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
      // 先记账后校验（原子占位）：每次尝试一进入就记一次失败占位，成功后再用 success 清空。
      // 并发的错误尝试批没法先全部 peek 通过再集中记账，限速窗口不会被穿透。
      // 10 次是窗口内允许的总尝试次数（第 10 次仍可验证，第 11 次 429）。
      const verdict = await authThrottle(env, ip, "fail");
      if (!verdict.allowed) {
        return json(
          { error: `尝试次数过多，请 ${Math.ceil(verdict.retryAfterSeconds / 60)} 分钟后再试` },
          429,
          { "retry-after": String(verdict.retryAfterSeconds) },
        );
      }

      // 人机验证（配置了才要求）：本次尝试已在入口占位，失败直接拒绝
      const turnstile = await turnstileOf(env);
      if (turnstile) {
        const checked = await verifyTurnstile(turnstile, turnstileToken, ip);
        if (!checked.ok) {
          if (verdict.justLocked) await notifyLoginLocked(env, ip, 600);
          return json({ error: checked.error ?? "人机验证未通过" }, 400);
        }
      }

      if (!password || !(await passwordMatches(password, env.ADMIN_PASSWORD ?? ""))) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        if (verdict.justLocked) await notifyLoginLocked(env, ip, 600);
        return json({ error: "密码不正确" }, 401);
      }
      await authThrottle(env, ip, "success");
      const expires = Date.now() + TOKEN_TTL_MS;
      const signature = await sign(secret, `v1.${expires}`);
      return json(
        { ok: true },
        200,
        { "set-cookie": cookieHeader(`v1.${expires}.${signature}`, Math.floor(TOKEN_TTL_MS / 1000)) },
      );
    }

    if (path === "/api/logout" && request.method === "POST") {
      // 登出也是状态变更（会清 Cookie），同样挡掉跨站来源
      if (originRejected(request, url)) return json({ error: "请求来源不被允许" }, 403);
      return json({ ok: true }, 200, { "set-cookie": cookieHeader("", 0) });
    }

    if (!(await isAuthenticated(request, env))) {
      return json({ error: "未登录", authenticated: false }, 401);
    }

    // 状态变更类请求的跨站防护（SameSite=Lax 之外再加一层）
    if (request.method !== "GET" && request.method !== "HEAD" && originRejected(request, url)) {
      return json({ error: "请求来源不被允许" }, 403);
    }

    // 版本检查只依赖 Worker 自己的构建信息，不经过 DO（见 backend/update.ts 顶部说明）
    if (path === "/api/update-check" && request.method === "GET") {
      return json(await checkUpdate(env, url.searchParams.get("refresh") === "1"));
    }

    try {
      const response = await proxyToAgent(request, env, url);
      // 设置页可能改了 Turnstile 配置，清掉缓存让下一次登录立刻用新值
      if (url.pathname === "/api/settings") invalidateTurnstileCache();
      return response;
    } catch (error) {
      // 对外只返回统一错误文案（约束见 AGENTS.md 第 15 条）。
      console.error("proxy to agent failed", error);
      return json({ error: "服务暂时不可用，请稍后重试" }, 502);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      agentStub(env)
        .fetch("https://agent/tick", { method: "POST" })
        .catch(() => undefined),
    );
  },
};
