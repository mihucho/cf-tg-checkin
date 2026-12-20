/**
 * 触发器自身消息识别（ownMessages 纯函数）：
 * 区间压缩、游标裁剪、消息判定与待核对补登记。
 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  addOwnIds,
  addPendingOwn,
  capOwnRanges,
  countOwnIds,
  decideTriggerMessage,
  hasOwnId,
  isControlChatTarget,
  PENDING_OWN_MAX,
  PENDING_OWN_TTL_MS,
  pruneOwnRanges,
  prunePendingOwn,
  reconcilePendingOwn,
  type OwnRange,
} from "../backend/ownMessages.ts";

test("ownMessages：addOwnIds 合并相邻与重叠区间", () => {
  let ranges: OwnRange[] = [];
  ranges = addOwnIds(ranges, [10]);
  ranges = addOwnIds(ranges, [12]);
  assert.deepEqual(ranges, [
    [10, 10],
    [12, 12],
  ]);
  ranges = addOwnIds(ranges, [11]);
  assert.deepEqual(ranges, [[10, 12]]);
  ranges = addOwnIds(ranges, [1, 2, 11, 13, 14]);
  assert.deepEqual(ranges, [
    [1, 2],
    [10, 14],
  ]);
  assert.equal(hasOwnId(ranges, 11), true);
  assert.equal(hasOwnId(ranges, 3), false);
  assert.equal(countOwnIds(ranges), 2 + 5);
});

test("ownMessages：pruneOwnRanges 丢弃游标之前并截断跨游标区间", () => {
  const ranges: OwnRange[] = [
    [1, 5],
    [10, 20],
    [30, 30],
  ];
  assert.deepEqual(pruneOwnRanges(ranges, 5), [
    [10, 20],
    [30, 30],
  ]);
  assert.deepEqual(pruneOwnRanges(ranges, 15), [
    [16, 20],
    [30, 30],
  ]);
  assert.deepEqual(pruneOwnRanges(ranges, 30), []);
});

test("ownMessages：capOwnRanges 保留最新登记并推进被丢弃区间的游标", () => {
  const result = capOwnRanges([[10, 14], [20, 22]], 5, 4);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.ranges, [
    [14, 14],
    [20, 22],
  ]);
  assert.equal(result.cursor, 13);
  assert.equal(countOwnIds(result.ranges), 4);

  const withinLimit = capOwnRanges(
    [
      [1, 2],
      [10, 12],
    ],
    5,
    4,
  );
  assert.equal(withinLimit.truncated, false);
  assert.deepEqual(withinLimit.ranges, [[10, 12]]);
  assert.equal(withinLimit.cursor, 5);
});

test("ownMessages：首次轮询前 capOwnRanges 截断登记但不清空游标", () => {
  const result = capOwnRanges([[1, 10]], 0, 4);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.ranges, [[7, 10]]);
  assert.equal(result.cursor, 0, "首次轮询基线尚未建立时不能提前写游标");
});

test("ownMessages：判定——系统登记的消息跳过，用户笔记解析", () => {
  const own: OwnRange[] = [[100, 105]];
  assert.equal(
    decideTriggerMessage({ out: true, id: 102, ownKeyPresent: true, ranges: own, isOwnReplyMarker: false }),
    "skip-own",
  );
  assert.equal(
    decideTriggerMessage({ out: true, id: 106, ownKeyPresent: true, ranges: own, isOwnReplyMarker: false }),
    "parse",
  );
  // 用户笔记恰好以系统标记开头、但已登记机制生效时仍按用户消息解析
  assert.equal(
    decideTriggerMessage({ out: true, id: 106, ownKeyPresent: true, ranges: own, isOwnReplyMarker: true }),
    "parse",
  );
});

test("ownMessages：判定——登记键缺失（升级前历史）才走首字符兜底", () => {
  assert.equal(
    decideTriggerMessage({ out: true, id: 50, ownKeyPresent: false, ranges: [], isOwnReplyMarker: true }),
    "skip-legacy-marker",
  );
  assert.equal(
    decideTriggerMessage({ out: true, id: 50, ownKeyPresent: false, ranges: [], isOwnReplyMarker: false }),
    "parse",
  );
});

test("ownMessages：判定——机器人自己发的消息（out=false）永不走首字符兜底", () => {
  assert.equal(
    decideTriggerMessage({ out: false, id: 50, ownKeyPresent: true, ranges: [], isOwnReplyMarker: true }),
    "parse",
  );
  assert.equal(
    decideTriggerMessage({ out: false, id: 50, ownKeyPresent: false, ranges: [], isOwnReplyMarker: true }),
    "parse",
  );
});

test("ownMessages：控制会话把 self、me 和当前账号 ID/用户名归一化", () => {
  const me = { id: "123456789", username: "Example_User" };
  assert.equal(isControlChatTarget("self", "me", me), true);
  assert.equal(isControlChatTarget("123456789", "me", me), true);
  assert.equal(isControlChatTarget("@example_user", "me", me), true);
  assert.equal(
    isControlChatTarget("self", { id: "123456789", username: "example_user" }, me),
    true,
  );
  assert.equal(
    isControlChatTarget("@example_group", { id: "999", username: "example_group" }, me),
    true,
  );
  assert.equal(
    isControlChatTarget("@example_group", { id: "123456789", username: "example_user" }, me),
    false,
  );
  assert.equal(
    isControlChatTarget("-100123456789", { id: "123456789", kind: "channel" }, me),
    true,
    "Api.Channel 的原始正数 id 应归一化成 -100 前缀",
  );
  assert.equal(
    isControlChatTarget("-123", { id: "123", kind: "chat" }, me),
    true,
    "Api.Chat 的原始正数 id 应归一化成负数 chat id",
  );
  assert.equal(
    isControlChatTarget(
      "https://t.me/example_group",
      { id: "999", username: "example_group", kind: "channel" },
      me,
    ),
    true,
    "控制会话支持 t.me 链接形式",
  );
});

test("ownMessages：待核对记录按文本+时间窗认领，重复文本一次性消费", () => {
  const now = 1_000_000;
  const pending = [
    { text: "第一条 通知", at: now - 5_000 },
    { text: "第二条通知", at: now - 4_000 },
  ];
  const outMessages = [
    { id: 201, text: "第一条  通知", at: now - 4_500 },
    { id: 202, text: "第二条通知", at: now - 3_500 },
  ];
  const { matchedIds, remaining } = reconcilePendingOwn(pending, outMessages, now);
  assert.deepEqual(matchedIds, [201, 202]);
  assert.deepEqual(remaining, []);

  // 只有一条待核对时，重复文本只认领最早的 out 消息一次
  const second = reconcilePendingOwn(
    [{ text: "重复", at: now - 1_000 }],
    [
      { id: 300, text: "重复", at: now - 900 },
      { id: 301, text: "重复", at: now - 800 },
    ],
    now,
  );
  assert.deepEqual(second.matchedIds, [300]);
  assert.deepEqual(second.remaining, []);
});

test("ownMessages：待核对记录过期清理与上限", () => {
  const now = 1_000_000;
  const list = prunePendingOwn(
    [
      { text: "旧", at: now - PENDING_OWN_TTL_MS - 1 },
      { text: "新", at: now - 1_000 },
    ],
    now,
  );
  assert.deepEqual(list.map((item) => item.text), ["新"]);

  let many: Array<{ text: string; at: number }> = [];
  for (let i = 0; i < PENDING_OWN_MAX + 5; i += 1) many = addPendingOwn(many, `消息 ${i}`, now);
  assert.equal(many.length, PENDING_OWN_MAX);
  assert.equal(many[0].text, "消息 5");
});

test("ownMessages：一条 out 消息只能认领一条待核对记录", () => {
  const now = 1_000_000;
  const { matchedIds, remaining } = reconcilePendingOwn(
    [
      { text: "重复", at: now - 2_000 },
      { text: "重复", at: now - 1_000 },
    ],
    [{ id: 400, text: "重复", at: now - 1_500 }],
    now,
  );
  assert.deepEqual(matchedIds, [400]);
  assert.equal(remaining.length, 1);
});
