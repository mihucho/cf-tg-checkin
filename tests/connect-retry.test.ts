/** 建连重试：连接错误退避重试，会话/鉴权错误立即失败，受 deadline 约束 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  CONNECT_RETRY_DELAYS_MS,
  connectWithRetries,
  isRetryableConnectError,
  isSessionError,
} from "../backend/telegram/client.ts";

test("建连重试：连接错误最多 3 次尝试，按 500ms / 1000ms 退避，成功后返回", async () => {
  const sleeps: number[] = [];
  let attempts = 0;
  const result = await connectWithRetries(
    async () => {
      attempts += 1;
      if (attempts < 3) throw new Error(`socket timeout #${attempts}`);
      return "connected";
    },
    { sleep: async (ms) => { sleeps.push(ms); }, now: () => 0 },
  );
  assert.equal(result, "connected");
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [...CONNECT_RETRY_DELAYS_MS]);
});

test("建连重试：重试耗尽抛出最后错误；会话/鉴权错误不重试", async () => {
  const sleeps: number[] = [];
  let attempts = 0;
  await assert.rejects(
    () =>
      connectWithRetries(
        async () => {
          attempts += 1;
          throw new Error(`connection failed #${attempts}`);
        },
        { sleep: async (ms) => { sleeps.push(ms); }, now: () => 0 },
      ),
    /connection failed #3/,
  );
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [500, 1000]);

  let sessionAttempts = 0;
  const sessionSleeps: number[] = [];
  await assert.rejects(
    () =>
      connectWithRetries(
        async () => {
          sessionAttempts += 1;
          throw new Error("AUTH_KEY_UNREGISTERED");
        },
        { sleep: async (ms) => { sessionSleeps.push(ms); }, now: () => 0 },
      ),
    /AUTH_KEY_UNREGISTERED/,
  );
  assert.equal(sessionAttempts, 1, "会话失效重试无意义，应立即失败");
  assert.deepEqual(sessionSleeps, []);
  assert.equal(isSessionError(new Error("SESSION_EXPIRED")), true);
  assert.equal(isRetryableConnectError(new Error("AUTH_KEY_UNREGISTERED")), false);
  assert.equal(isRetryableConnectError(new Error("socket timeout")), true);
  assert.equal(isRetryableConnectError(new Error("400 Bad Request")), false);
});

test("建连重试：deadline 不足以完成退避时立即抛出最后错误", async () => {
  let attempts = 0;
  const sleeps: number[] = [];
  await assert.rejects(
    () =>
      connectWithRetries(
        async () => {
          attempts += 1;
          throw new Error("ETIMEDOUT");
        },
        {
          deadline: 700,
          minBudgetMs: 500,
          sleep: async (ms) => { sleeps.push(ms); },
          now: () => 0,
        },
      ),
    /ETIMEDOUT/,
  );
  assert.equal(attempts, 1, "剩余 700ms 不够 500ms 退避 + 500ms 最小预算，不再重试");
  assert.deepEqual(sleeps, []);
});
