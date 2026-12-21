/**
 * tick 全局时间预算：给客户端加一层绝对截止时间包装。
 *
 * - 调用前剩余预算不足（< MIN_RPC_BUDGET_MS）抛 BudgetExhaustedError（RPC 未启动，可安全延后）；
 * - RPC 已启动后超时抛 RpcTimeoutError（按连接/超时失败处理，计入重试与退避）；
 * - 每次 invoke 注入 `timeout` 与 `abortSignal`，单次 RPC 不会超过剩余预算。
 */
export const MIN_RPC_BUDGET_MS = 500;

/** 调用前预算不足：请求还没发出，可以保持 pending 留给下一轮 */
export class BudgetExhaustedError extends Error {
  constructor(remainingMs: number) {
    super(`tick budget exhausted before RPC (remaining ${remainingMs}ms)`);
    this.name = "BudgetExhaustedError";
  }
}

/** RPC 已启动后超出剩余预算被中止：按超时/连接错误处理 */
export class RpcTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`RPC timed out after ${timeoutMs}ms within tick budget`);
    this.name = "RpcTimeoutError";
  }
}

export function isBudgetExhaustedError(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && (error as { name?: string }).name === "BudgetExhaustedError",
  );
}

export function isRpcTimeoutError(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && (error as { name?: string }).name === "RpcTimeoutError",
  );
}

export function remainingMs(deadline: number, now: number = Date.now()): number {
  return deadline - now;
}

function hasBudget(deadline: number, now: () => number): boolean {
  return remainingMs(deadline, now()) >= MIN_RPC_BUDGET_MS;
}

/**
 * 给任意 Promise（如 client.connect()）套上绝对截止时间：
 * 调用前预算不足抛 BudgetExhaustedError；已开始后在 deadline 超时抛 RpcTimeoutError。
 */
export async function raceWithDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  now: () => number = Date.now,
): Promise<T> {
  const remaining = remainingMs(deadline, now());
  if (remaining < MIN_RPC_BUDGET_MS) throw new BudgetExhaustedError(remaining);
  const timeout = Math.max(1, Math.floor(remaining));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new RpcTimeoutError(timeout));
    }, timeout);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } catch (error) {
    if (timedOut || isRpcTimeoutError(error)) throw new RpcTimeoutError(timeout);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface ClientDeadlineMeta {
  base: object;
  deadline: number;
}

const clientDeadlineMeta = new WeakMap<object, ClientDeadlineMeta>();

function findGetter(obj: object, prop: string): ((this: unknown) => unknown) | null {
  let current: object | null = obj;
  while (current) {
    const descriptor = Object.getOwnPropertyDescriptor(current, prop);
    if (descriptor?.get) return descriptor.get as (this: unknown) => unknown;
    current = Object.getPrototypeOf(current);
  }
  return null;
}

/**
 * 包装 TelegramClient（或其他带 invoke 的客户端）：所有调用共享绝对截止时间 deadline。
 *
 * - 可以组合：重复包装同一客户端时折叠为最内层基础客户端 + 最小 deadline，只保留一层 wrapper，
 *   避免外层用更大的 timeout/abortSignal 覆盖内层阶段截止时间；
 * - `api` 视图按 wrapper 独立缓存（不写回基础 client 的 `_apiProxy`），每个阶段各自闭包自己的 deadline。
 */
export function withDeadlineClient<T extends object>(
  client: T,
  deadline: number,
  now: () => number = Date.now,
): T {
  const existingMeta = clientDeadlineMeta.get(client as object);
  const base = existingMeta ? existingMeta.base : (client as object);
  const effectiveDeadline = existingMeta ? Math.min(existingMeta.deadline, deadline) : deadline;
  const originalInvoke = (base as { invoke?: (...args: unknown[]) => Promise<unknown> }).invoke;
  if (typeof originalInvoke !== "function") return client;

  const invokeWithDeadline = async (thisArg: unknown, args: unknown[]): Promise<unknown> => {
    const remaining = remainingMs(effectiveDeadline, now());
    if (remaining < MIN_RPC_BUDGET_MS) throw new BudgetExhaustedError(remaining);
    const timeout = Math.max(1, Math.floor(remaining));
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const error = new RpcTimeoutError(timeout);
        controller.abort(error);
        reject(error);
      }, timeout);
    });
    try {
      const [request, second, third] = args;
      // 兼容 invoke(request) / invoke(request, dcId, options) / invoke(request, options)
      let dcId: number | undefined;
      let options: Record<string, unknown> = {};
      if (typeof second === "number") {
        dcId = second;
        if (third && typeof third === "object") options = third as Record<string, unknown>;
      } else if (second && typeof second === "object") {
        options = second as Record<string, unknown>;
      }
      const merged = { ...options, timeout, abortSignal: controller.signal };
      const result = await Promise.race([
        originalInvoke.apply(thisArg, [request, dcId, merged]),
        timeoutPromise,
      ]);
      return result;
    } catch (error) {
      // 只有自身计时器触发才算 RPC 超时；截止时间附近抛出的业务/连接异常原样保留
      if (timedOut || isRpcTimeoutError(error)) throw new RpcTimeoutError(timeout);
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  let apiView: unknown;
  let apiInitialized = false;
  const proxy = new Proxy(base as Record<PropertyKey, unknown>, {
    get(target, prop, receiver) {
      if (prop === "invoke") {
        return (...args: unknown[]) => invokeWithDeadline(receiver, args);
      }
      if (prop === "api") {
        const getter = findGetter(target, "api");
        if (!getter) return Reflect.get(target, prop, receiver);
        if (!apiInitialized) {
          // 在包装器私有的轻量对象上跑 teleproto 的 api getter：_apiProxy 缓存只属于当前 wrapper
          const frame = {
            _apiProxy: undefined as unknown,
            invoke: (...args: unknown[]) =>
              (
                receiver as unknown as {
                  invoke: (...invokeArgs: unknown[]) => Promise<unknown>;
                }
              ).invoke(...args),
          };
          getter.call(frame);
          apiView = frame._apiProxy;
          apiInitialized = true;
        }
        return apiView;
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      // 内部同步辅助方法（如 _getResponseMessage）不能被包装成 Promise
      if (typeof prop === "string" && prop.startsWith("_")) return value;
      return (...args: unknown[]) => {
        if (!hasBudget(effectiveDeadline, now)) {
          return Promise.reject(new BudgetExhaustedError(remainingMs(effectiveDeadline, now())));
        }
        // 用 receiver（proxy）作为 this，让内部对 client.invoke 的调用也经过截止时间包装
        return value.apply(receiver, args);
      };
    },
  }) as unknown as T;
  clientDeadlineMeta.set(proxy as object, { base, deadline: effectiveDeadline });
  return proxy;
}
