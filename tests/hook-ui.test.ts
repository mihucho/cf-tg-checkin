/** 入站 Webhook 前端纯函数：解析目标时的话题覆盖与投递次数文案 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  hookDeliveryAttemptLabel,
  resolveHookThreadId,
} from "../frontend/src/features/settings/hooks.ts";

test("HookPanel 解析目标：输入带 #话题时覆盖旧值，否则保留原值", () => {
  assert.equal(resolveHookThreadId("", "@example_bot#12"), "12");
  assert.equal(resolveHookThreadId("34", "@example_bot#12"), "12");
  assert.equal(resolveHookThreadId("34", "@example_bot"), "34");
  assert.equal(resolveHookThreadId("", "@example_bot"), "");
  assert.equal(resolveHookThreadId("34", "  -1001234567890#56  "), "56");
});

test("HookPanel 投递次数文案：区分失败次数与已重试次数", () => {
  assert.equal(hookDeliveryAttemptLabel({ status: "pending", attempts: 0 }), null);
  assert.equal(hookDeliveryAttemptLabel({ status: "sent", attempts: 0 }), null);
  assert.equal(hookDeliveryAttemptLabel({ status: "pending", attempts: 1 }), "失败 1 次");
  assert.equal(hookDeliveryAttemptLabel({ status: "pending", attempts: 2 }), "已重试 1 次");
  assert.equal(hookDeliveryAttemptLabel({ status: "failed", attempts: 4 }), "失败 4 次");
  assert.equal(hookDeliveryAttemptLabel({ status: "sent", attempts: 1 }), "已重试 1 次");
  assert.equal(hookDeliveryAttemptLabel({ status: "sent", attempts: 3 }), "已重试 3 次");
  assert.equal(hookDeliveryAttemptLabel({ status: "sent", attempts: Number.NaN }), null);
});
