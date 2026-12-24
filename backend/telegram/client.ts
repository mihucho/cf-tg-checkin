/**
 * teleproto 客户端工厂。
 *
 * 注意：teleproto 默认走 node:net，这里换成 CloudflareTransport —— 用 workers 的
 * cloudflare:sockets 直连 Telegram DC。session 用 StringSession 存在 DO 的 SQLite 里。
 */
import { TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { CloudflareTransport } from "./transport";
import { BUILD } from "../version";

export interface TgCredentials {
  apiId: number;
  apiHash: string;
  session: string;
}

/**
 * Telegram 官方 DC 种子地址（与 teleproto 内置表一致）。
 * 只有「登录阶段被要求迁移」时才兜底用，正常情况下地址从 help.getConfig 拿。
 */
export const DC_SEEDS: Record<number, string> = {
  1: "149.154.175.50",
  2: "149.154.167.51",
  3: "149.154.175.100",
  4: "149.154.167.91",
  5: "149.154.171.5",
};

const DC_PORT = 443;

function clientOptions() {
  return {
    transport: new CloudflareTransport(),
    connectionRetries: 3,
    // 注意：teleproto 的重试循环连 DC 迁移 / msg_wait / flood_wait 一起兜，
    // 设成 1 等于关掉所有自愈（会直接把 PHONE_MIGRATE_n 抛给调用方）
    requestRetries: 5,
    retryDelay: 500,
    autoReconnect: false,
    timeout: 15,
    floodSleepThreshold: 0,
    deviceModel: "CF Worker",
    systemVersion: "1.0.0",
    appVersion: BUILD.version,
    langCode: "zh",
    systemLangCode: "zh-CN",
    useWSS: false,
  } as ConstructorParameters<typeof TelegramClient>[3];
}

export function createTgClient(creds: TgCredentials): TelegramClient {
  const session = new StringSession(creds.session?.trim() ? creds.session : "");
  return new TelegramClient(session, Number(creds.apiId), creds.apiHash, clientOptions());
}

/**
 * 在指定 DC 上开一个新连接（auth key 会在该 DC 上重新协商）。
 * 用于登录阶段收到 `PHONE_MIGRATE_n` / `NETWORK_MIGRATE_n` 时重试：
 * 账号归属另一个 DC 时，验证码必须在该 DC 上请求。
 */
export function createTgClientOnDc(
  creds: Pick<TgCredentials, "apiId" | "apiHash">,
  dcId: number,
  address?: string,
): TelegramClient {
  const session = new StringSession("");
  session.setDC(dcId, address || DC_SEEDS[dcId] || DC_SEEDS[2], DC_PORT);
  return new TelegramClient(session, Number(creds.apiId), creds.apiHash, clientOptions());
}

/** 从 `PHONE_MIGRATE_5` / `NETWORK_MIGRATE_4` 这类错误里取出目标 DC */
export function migrateDcFromError(error: unknown): number | null {
  const match = /^(?:PHONE|NETWORK)_MIGRATE_(\d+)$/.exec(errorMessage(error));
  return match ? Number(match[1]) : null;
}

/**
 * 这个错误值不值得「换条新连接重试一次」。
 *
 * 只认连接/socket 层面的错误：像"目标不存在""参数不合法"这类业务错误重试也没用，
 * 反而会把副作用（已经发出的消息、已经建好的任务）再执行一遍。
 */
export function isConnectionError(error: unknown): boolean {
  const message = errorMessage(error);
  return /disconnect|not connected|socket|timeout|timed out|network|closed|econn|etimedout|dc \d+|connection/i.test(
    message,
  );
}

/** 建连重试的退避间隔：最多重试 2 次（总 3 次尝试） */
export const CONNECT_RETRY_DELAYS_MS: readonly number[] = [500, 1000];

/** 会话 / 鉴权错误：重试无意义，立即上报告警 */
export function isSessionError(error: unknown): boolean {
  const message = errorMessage(error);
  return /AUTH_KEY|SESSION_(REVOKED|EXPIRED)|USER_DEACTIVATED|AUTH_KEY_UNREGISTERED/i.test(message);
}

/** 建连是否值得重试：连接层错误且不是会话/鉴权错误 */
export function isRetryableConnectError(error: unknown): boolean {
  return isConnectionError(error) && !isSessionError(error);
}

export interface ConnectRetryOptions {
  delaysMs?: readonly number[];
  deadline?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  minBudgetMs?: number;
}

/**
 * 新建连接的重试封装：只重试 connect 阶段的连接类错误（不重放业务操作），
 * 默认最多 3 次尝试（退避 500ms / 1000ms）；受 deadline 约束，预算不足时停止并抛出最后错误。
 */
export async function connectWithRetries<T>(
  connect: (attempt: number) => Promise<T>,
  options: ConnectRetryOptions = {},
): Promise<T> {
  const delays = options.delaysMs ?? CONNECT_RETRY_DELAYS_MS;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const minBudget = options.minBudgetMs ?? 500;
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    if (attempt > 0) {
      const delay = delays[attempt - 1] ?? 0;
      if (options.deadline !== undefined && options.deadline - now() - delay < minBudget) {
        throw lastError ?? new Error("连接重试超出时间预算");
      }
      if (delay > 0) await sleep(delay);
      if (options.deadline !== undefined && options.deadline - now() < minBudget) {
        throw lastError ?? new Error("连接重试超出时间预算");
      }
    }
    try {
      return await connect(attempt);
    } catch (error) {
      lastError = error;
      if (!isRetryableConnectError(error) || attempt === delays.length) throw error;
    }
  }
  throw lastError ?? new Error("连接失败");
}

/** teleproto 的错误对象通常带 errorMessage 字段 */
export function errorMessage(error: unknown): string {
  if (!error) return "未知错误";
  if (typeof error === "string") return error;
  const candidate = error as { errorMessage?: string; message?: string };
  return candidate.errorMessage ?? candidate.message ?? String(error);
}
