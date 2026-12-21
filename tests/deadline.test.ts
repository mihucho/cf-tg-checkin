/** tick 全局截止时间包装：调用前预算不足 / RPC 已启动后超时的区分，以及阶段预留 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  BudgetExhaustedError,
  MIN_RPC_BUDGET_MS,
  RpcTimeoutError,
  isBudgetExhaustedError,
  isRpcTimeoutError,
  raceWithDeadline,
  withDeadlineClient,
} from "../backend/telegram/deadline.ts";
import { TICK_OTHER_WORK_RESERVE_MS } from "../backend/gateway.ts";

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

test("withDeadlineClient：注入剩余预算的 timeout/abortSignal，调用前预算不足抛 BudgetExhaustedError", async () => {
  const calls: Array<{ request: unknown; dcId: unknown; options: Record<string, unknown> }> = [];
  const fake = {
    async invoke(request: unknown, dcId?: unknown, options?: Record<string, unknown>) {
      calls.push({ request, dcId, options: options ?? {} });
      return { ok: true };
    },
    async sendMessage(entity: unknown, params: unknown) {
      return (this as typeof fake).invoke({ entity, params });
    },
  };
  const deadline = NOW + 3_000;
  const bounded = withDeadlineClient(fake, deadline, () => NOW);
  await bounded.sendMessage("chat", { message: "hi" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.timeout, 3_000);
  assert.ok(calls[0].options.abortSignal instanceof AbortSignal);

  const limited = withDeadlineClient(fake, NOW + MIN_RPC_BUDGET_MS - 1, () => NOW);
  await assert.rejects(
    () => limited.sendMessage("chat", { message: "suppressed" }),
    (error: unknown) => error instanceof BudgetExhaustedError && isBudgetExhaustedError(error),
  );
  assert.equal(calls.length, 1);
});

test("withDeadlineClient：单次 RPC 跨过截止时间会被 abort 并抛 RpcTimeoutError（不是预算延后）", async () => {
  let aborted = false;
  const fake = {
    invoke(_request: unknown, _dcId?: unknown, options?: { abortSignal?: AbortSignal }) {
      return new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener("abort", () => {
          aborted = true;
          reject(options.abortSignal?.reason ?? new Error("aborted"));
        });
      });
    },
  };
  const budget = MIN_RPC_BUDGET_MS + 100;
  const deadline = Date.now() + budget;
  const bounded = withDeadlineClient(fake, deadline);
  await assert.rejects(
    () => bounded.invoke({ _: "test" }),
    (error: unknown) =>
      error instanceof RpcTimeoutError && isRpcTimeoutError(error) && /timed out/.test(String((error as Error).message)),
  );
  assert.equal(aborted, true);
});

test("单次发送持续到 hookDeadline 必须中止，随后任务仍有预留预算", async () => {
  let aborted = false;
  const fake = {
    invoke(_request: unknown, _dcId?: unknown, options?: { abortSignal?: AbortSignal }) {
      return new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener("abort", () => {
          aborted = true;
          reject(options.abortSignal?.reason ?? new Error("aborted"));
        });
      });
    },
    async sendMessage(entity: unknown, params: unknown) {
      return (this as typeof fake).invoke({ entity, params });
    },
  };
  const hookBudget = MIN_RPC_BUDGET_MS + 100;
  const hookDeadline = Date.now() + hookBudget;
  const taskDeadline = hookDeadline + TICK_OTHER_WORK_RESERVE_MS;
  const queueClient = withDeadlineClient(fake, hookDeadline);
  const started = Date.now();
  await assert.rejects(() => queueClient.sendMessage("chat", { message: "slow" }), isRpcTimeoutError);
  const elapsed = Date.now() - started;
  assert.equal(aborted, true);
  assert.ok(elapsed >= hookBudget - 20 && elapsed < hookBudget + 500, `elapsed=${elapsed}`);
  assert.ok(taskDeadline - Date.now() >= TICK_OTHER_WORK_RESERVE_MS - 100);
});

test("withDeadlineClient：截止时间附近抛出的业务异常原样保留，不当作预算超时", async () => {
  let current = NOW;
  const fake = {
    async invoke() {
      // 请求在截止时间附近失败，但不是本包装器触发的超时
      current = NOW + 5_000;
      throw new Error("PEER_ID_INVALID");
    },
  };
  const bounded = withDeadlineClient(fake, NOW + 1_000, () => current);
  await assert.rejects(
    () => bounded.invoke({ _: "test" }),
    (error: unknown) =>
      error instanceof Error &&
      error.message === "PEER_ID_INVALID" &&
      !isRpcTimeoutError(error) &&
      !isBudgetExhaustedError(error),
  );
});

test("withDeadlineClient 双层包装：折叠为最小 deadline，外层不覆盖内层 timeout/abortSignal", async () => {
  const calls: Array<{ options: Record<string, unknown> }> = [];
  const fake = {
    async invoke(_request: unknown, _dcId?: unknown, options?: Record<string, unknown>) {
      calls.push({ options: options ?? {} });
      return { ok: true };
    },
    async sendMessage(entity: unknown, params: unknown) {
      return (this as typeof fake).invoke({ entity, params });
    },
  };
  const now = () => NOW;
  const inner = withDeadlineClient(fake, NOW + 10_000, now);
  // 外层阶段 deadline 更早：生产里曾出现外层 tickDeadline 覆盖内层阶段值
  const outerEarlier = withDeadlineClient(inner, NOW + 2_000, now);
  await outerEarlier.sendMessage("chat", { message: "double" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.timeout, 2_000);
  assert.ok(calls[0].options.abortSignal instanceof AbortSignal);

  // 内层更早时也必须取最小值
  const innerEarlier = withDeadlineClient(fake, NOW + 2_000, now);
  const outerLater = withDeadlineClient(innerEarlier, NOW + 10_000, now);
  await outerLater.sendMessage("chat", { message: "double2" });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].options.timeout, 2_000);
});

test("client.api 按 wrapper 独立缓存：连续两个不同 deadline 包装互不污染基础 client", async () => {
  const calls: Array<{ request: unknown; options: Record<string, unknown> }> = [];
  class FakeTeleprotoClient {
    _apiProxy?: {
      messages: { send: (params: unknown, options?: Record<string, unknown>) => Promise<unknown> };
    };

    async invoke(request: unknown, _dcId?: unknown, options?: Record<string, unknown>) {
      calls.push({ request, options: options ?? {} });
      return { ok: true };
    }

    get api() {
      if (!this._apiProxy) {
        this._apiProxy = {
          messages: {
            send: (params: unknown, options?: Record<string, unknown>) =>
              this.invoke({ method: "send", params }, undefined, options),
          },
        };
      }
      return this._apiProxy;
    }
  }
  const base = new FakeTeleprotoClient();
  const now = () => NOW;
  const first = withDeadlineClient(base, NOW + 2_000, now);
  const second = withDeadlineClient(base, NOW + 5_000, now);

  await first.api.messages.send({ message: "one" });
  await second.api.messages.send({ message: "two" });
  await first.api.messages.send({ message: "three" });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].options.timeout, 2_000);
  assert.equal(calls[1].options.timeout, 5_000);
  assert.equal(calls[2].options.timeout, 2_000);
  // 基础 client 的懒加载缓存不能被阶段包装写入
  assert.equal(base._apiProxy, undefined);
  // 同一 wrapper 的 api 视图保持稳定
  assert.equal(first.api, first.api);
});

test("连接受剩余时间控制：raceWithDeadline 超时抛 RpcTimeoutError，预算不足抛 BudgetExhaustedError", async () => {
  const never = new Promise<never>(() => undefined);
  await assert.rejects(
    () => raceWithDeadline(never, Date.now() + MIN_RPC_BUDGET_MS + 100),
    (error: unknown) => isRpcTimeoutError(error),
  );
  await assert.rejects(
    () => raceWithDeadline(never, NOW + MIN_RPC_BUDGET_MS - 1, () => NOW),
    (error: unknown) => isBudgetExhaustedError(error),
  );
});
