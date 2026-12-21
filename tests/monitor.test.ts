/** 关键词监控：匹配、校验、轮询游标、限额、静默时段、状态机与 Store 级联/清理 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "./harness.ts";
import { Store } from "../backend/db.ts";
import {
  MONITOR_HOURLY_HIT_LIMIT,
  deliverMonitorHit,
  detectFloodWaitSeconds,
  isQuietHours,
  matchMonitorText,
  monitorMessageLink,
  normalizeMonitorInput,
  normalizeMonitorPatch,
  pollDueMonitors,
  publicMonitorHit,
  publicMonitorTargets,
  validateMonitorTargets,
  type Monitor,
  type MonitorMessage,
  type MonitorTelegramPort,
} from "../backend/monitor.ts";
import { notifyThrottleKey } from "../backend/notify/events.ts";
import { localDayStart } from "../backend/schedule/time.ts";
import { BudgetExhaustedError } from "../backend/telegram/deadline.ts";

class MemorySqlStorage {
  readonly db = new DatabaseSync(":memory:");

  exec(query: string, ...bindings: unknown[]) {
    const trimmed = query.trim();
    if (/^(SELECT|WITH|PRAGMA)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
      const stmt = this.db.prepare(query);
      const rows = stmt.all(...(bindings as never[]));
      return { toArray: () => rows };
    }
    const stmt = this.db.prepare(query);
    if (bindings.length) stmt.run(...(bindings as never[]));
    else stmt.run();
    return { toArray: () => [] };
  }

  get databaseSize() {
    return 0;
  }
}

function makeStore(): Store {
  return new Store(new MemorySqlStorage() as never);
}

const SOURCE = { kind: "channel" as const, id: "@some_channel", username: "some_channel", title: "示例频道" };

function makeInput(over: Record<string, unknown> = {}) {
  return normalizeMonitorInput(
    {
      name: "优惠监控",
      source: SOURCE,
      include: ["优惠", "限免"],
      exclude: ["广告"],
      matchMode: "any",
      useRegex: false,
      forwardTo: "self",
      notify: true,
      pollMinutes: 5,
      quietHours: null,
      dailyCap: 50,
      enabled: true,
      ...over,
    },
    { controlChat: "self", me: { id: "123456789", username: "me_user" } },
  );
}

function seedMonitor(
  store: Store,
  over: Record<string, unknown> = {},
  runtime: Partial<Monitor> = {},
  now = 1_000_000,
): Monitor {
  const parsed = makeInput(over);
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error);
  if (!parsed.ok) throw new Error(parsed.error);
  const created = store.createMonitor(
    {
      ...parsed.value,
      id: 0,
      baselinePending: false,
      lastMessageId: 100,
      lastPollAt: null,
      nextPollAt: now,
      backoffUntil: null,
      createdAt: now,
      updatedAt: now,
      ...runtime,
    },
    now,
  );
  return created;
}

function makePort(
  messages: MonitorMessage[],
  options: {
    forwardError?: (id: number, call: number) => unknown;
    sendError?: unknown;
    withFetchMessage?: boolean;
    verifyTargets?: MonitorTelegramPort["verifyTargets"];
  } = {},
) {
  const calls = {
    history: [] as Array<{ source: unknown; minId: number; offsetId: number; limit: number }>,
    forwards: [] as Array<{ source: unknown; dest: unknown; id: number }>,
    fetchMessages: [] as Array<{ source: unknown; id: number }>,
    texts: [] as Array<{ dest: unknown; text: string }>,
  };
  let nextId = 900;
  const port: MonitorTelegramPort = {
    async fetchHistory(source, params) {
      calls.history.push({ source, ...params });
      let list = messages.filter((item) => item.id > params.minId);
      if (params.offsetId) list = list.filter((item) => item.id < params.offsetId);
      list = list.slice().sort((a, b) => b.id - a.id);
      return list.slice(0, params.limit).map((item) => ({ ...item }));
    },
    async forward(source, dest, id) {
      calls.forwards.push({ source, dest, id });
      const error = options.forwardError?.(id, calls.forwards.length);
      if (error) throw error;
      return { messageId: nextId++ };
    },
    async sendText(dest, text) {
      calls.texts.push({ dest, text });
      if (options.sendError) throw options.sendError;
      return { messageId: nextId++ };
    },
    ...(options.verifyTargets ? { verifyTargets: options.verifyTargets } : {}),
    ...(options.withFetchMessage
      ? {
          async fetchMessage(source, id) {
            calls.fetchMessages.push({ source, id });
            return messages.find((item) => item.id === id) ?? null;
          },
        }
      : {}),
  };
  return { port, calls };
}

function rangeMessages(from: number, to: number, text = "优惠 限免", extra: Partial<MonitorMessage> = {}) {
  const list: MonitorMessage[] = [];
  for (let id = from; id <= to; id += 1) {
    list.push({ id, message: `${text} #${id}`, out: false, ...extra });
  }
  return list;
}

async function runPoll(
  store: Store,
  monitor: Monitor,
  port: MonitorTelegramPort,
  options: {
    now?: () => number;
    timezone?: number;
    deadline?: number;
    meId?: string | null;
    controlChat?: string | null;
    ownRanges?: (monitor: Monitor) => Array<[number, number]>;
  } = {},
) {
  const clock = options.now ?? (() => 2_000_000);
  const notified: Array<{ monitor: Monitor; title: string; text: string; subjectKey: string; force?: boolean }> = [];
  const logs: string[] = [];
  const result = await pollDueMonitors([monitor], {
    store,
    now: clock,
    timezone: options.timezone ?? 8,
    port,
    deadline: options.deadline ?? clock() + 20_000,
    meId: options.meId ?? "123456789",
    controlChat: options.controlChat ?? "self",
    ownRanges: options.ownRanges ?? (() => []),
    notify: async (m, payload, opts) => {
      notified.push({
        monitor: m,
        title: payload.title,
        text: payload.text,
        subjectKey: opts.subjectKey,
        force: opts.force,
      });
      return true;
    },
    logs,
  });
  return { result, notified, logs, fresh: store.getMonitor(monitor.id) as Monitor };
}

/* ------------------------------ 校验 / 匹配 ------------------------------ */

test("监控校验：来源只允许频道/群组，拒绝私聊、控制会话、收藏夹与转发目标自身", () => {
  const opts = { controlChat: "@control_group", me: { id: "123456789", username: "me_user" } };
  const base = {
    name: "测试",
    source: { kind: "channel", id: "@some_channel", username: "some_channel" },
    include: ["优惠"],
  };
  const ok = normalizeMonitorInput(base, opts);
  assert.equal(ok.ok, true);

  const privateSource = normalizeMonitorInput({ ...base, source: { kind: "user", id: "123456" } }, opts);
  assert.equal(privateSource.ok, false);
  if (!privateSource.ok) assert.match(privateSource.error, /私聊/);

  const selfSource = normalizeMonitorInput({ ...base, source: { kind: "channel", id: "self" } }, opts);
  assert.equal(selfSource.ok, false);
  if (!selfSource.ok) assert.match(selfSource.error, /收藏夹|当前账号/);

  const controlSource = normalizeMonitorInput(
    { ...base, source: { kind: "channel", id: "@control_group", username: "control_group" } },
    opts,
  );
  assert.equal(controlSource.ok, false);
  if (!controlSource.ok) assert.match(controlSource.error, /控制会话/);

  const sameTarget = normalizeMonitorInput(
    { ...base, forwardTo: { kind: "channel", id: "@some_channel", username: "some_channel" } },
    opts,
  );
  assert.equal(sameTarget.ok, false);
  if (!sameTarget.ok) assert.match(sameTarget.error, /同一个会话/);

  const controlDest = normalizeMonitorInput(
    { ...base, forwardTo: { kind: "channel", id: "@control_group", username: "control_group" } },
    opts,
  );
  assert.equal(controlDest.ok, false);
  if (!controlDest.ok) assert.match(controlDest.error, /控制会话/);

  // 默认转发到收藏夹允许
  const selfDest = normalizeMonitorInput({ ...base, forwardTo: "self" }, opts);
  assert.equal(selfDest.ok, true);

  // forwardTo 字符串同样走目标规范化（去 @、校验用户名、拒绝非法字符串）
  const stringDest = normalizeMonitorInput({ ...base, forwardTo: " @dest_group " }, opts);
  assert.equal(stringDest.ok, true);
  if (stringDest.ok) {
    assert.equal(typeof stringDest.value.forwardTo === "string" ? "" : stringDest.value.forwardTo.username, "dest_group");
  }
  const badStringDest = normalizeMonitorInput({ ...base, forwardTo: "not a valid handle!" }, opts);
  assert.equal(badStringDest.ok, false);
  if (!badStringDest.ok) assert.match(badStringDest.error, /转发去向格式错误/);
  const numericDest = normalizeMonitorInput({ ...base, forwardTo: " -1001234567890 " }, opts);
  assert.equal(numericDest.ok, true);
  if (numericDest.ok) {
    assert.equal(typeof numericDest.value.forwardTo === "string" ? "" : numericDest.value.forwardTo.id, "-1001234567890");
  }
});

test("监控校验：关键词数量/长度、正则安全校验、间隔与限额范围", () => {
  const opts = { controlChat: "self", me: { id: "1" } };
  const base = {
    name: "测试",
    source: { kind: "channel", id: "@some_channel" },
    include: ["优惠"],
  };
  assert.equal(normalizeMonitorInput({ ...base, include: [] }, opts).ok, false);
  const tooMany = normalizeMonitorInput(
    { ...base, include: Array.from({ length: 21 }, (_, i) => `词${i}`) },
    opts,
  );
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.match(tooMany.error, /最多 20/);
  const tooLong = normalizeMonitorInput({ ...base, include: ["a".repeat(101)] }, opts);
  assert.equal(tooLong.ok, false);
  if (!tooLong.ok) assert.match(tooLong.error, /过长/);

  const badRegex = normalizeMonitorInput({ ...base, useRegex: true, include: ["(a+)+"] }, opts);
  assert.equal(badRegex.ok, false);
  const goodRegex = normalizeMonitorInput({ ...base, useRegex: true, include: ["优惠\\d+"] }, opts);
  assert.equal(goodRegex.ok, true);
  const badExclude = normalizeMonitorInput(
    { ...base, useRegex: true, include: ["优惠"], exclude: ["(a*)*"] },
    opts,
  );
  assert.equal(badExclude.ok, false);

  for (const pollMinutes of [0, 61, 1.5, "abc"]) {
    const result = normalizeMonitorInput({ ...base, pollMinutes }, opts);
    assert.equal(result.ok, false, `pollMinutes=${String(pollMinutes)} 应被拒绝`);
  }
  assert.equal(normalizeMonitorInput({ ...base, pollMinutes: 1 }, opts).ok, true);
  assert.equal(normalizeMonitorInput({ ...base, pollMinutes: 60 }, opts).ok, true);

  for (const dailyCap of [0, 501, -1]) {
    assert.equal(normalizeMonitorInput({ ...base, dailyCap }, opts).ok, false);
  }
  assert.equal(normalizeMonitorInput({ ...base, quietHours: { start: 24, end: 7 } }, opts).ok, false);
  assert.equal(normalizeMonitorInput({ ...base, quietHours: { start: 22, end: 7 } }, opts).ok, true);
  assert.equal(normalizeMonitorInput({ ...base, matchMode: "xor" }, opts).ok, false);
  assert.equal(normalizeMonitorInput({ ...base, source: { kind: "channel", id: "" } }, opts).ok, false);
});

test("监控匹配：any / all / 排除词 / 正则", () => {
  const any = { include: ["优惠", "限免"], exclude: ["广告"], matchMode: "any" as const, useRegex: false };
  assert.equal(matchMonitorText(any, "今天有限免活动").matched, true);
  assert.deepEqual(matchMonitorText(any, "今天有限免活动").terms, ["限免"]);
  assert.equal(matchMonitorText(any, "优惠广告").matched, false);
  assert.equal(matchMonitorText(any, "普通消息").matched, false);

  const all = { include: ["优惠", "限免"], exclude: ["广告"], matchMode: "all" as const, useRegex: false };
  assert.equal(matchMonitorText(all, "优惠 限免 来了").matched, true);
  assert.equal(matchMonitorText(all, "只有优惠").matched, false);
  assert.equal(matchMonitorText(all, "优惠 限免 广告").matched, false);

  const regex = { include: ["限免\\s*\\d+件"], exclude: ["已过期"], matchMode: "any" as const, useRegex: true };
  assert.equal(matchMonitorText(regex, "限免 3件").matched, true);
  assert.equal(matchMonitorText(regex, "限免 3件 已过期").matched, false);
  assert.equal(matchMonitorText(regex, "限免").matched, false);

  // 非正则大小写不敏感
  assert.equal(
    matchMonitorText({ include: ["SALE"], exclude: [], matchMode: "any", useRegex: false }, "big sale").matched,
    true,
  );
});

test("客户端 accessHash 一律丢弃；PATCH 身份未变时保留服务端规范 id 与隐藏元数据", () => {
  const parsed = makeInput({ source: { ...SOURCE, accessHash: "client-create-hash" } });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal("accessHash" in parsed.value.source, false, "HTTP 规范化阶段丢弃客户端 accessHash");

  const current: Monitor = {
    ...parsed.value,
    source: {
      ...parsed.value.source,
      id: "-1001001",
      accessHash: "server-access-hash",
      peerKind: "channel",
    },
    id: 1,
    baselinePending: false,
    lastMessageId: 10,
    lastPollAt: null,
    nextPollAt: 1000,
    backoffUntil: null,
    createdAt: 1,
    updatedAt: 1,
  };
  const patched = normalizeMonitorPatch(
    {
      name: "新名字",
      source: {
        kind: "channel",
        id: "@some_channel",
        username: "some_channel",
        accessHash: "client-patch-hash",
      },
      token_hash: "evil",
      unknownField: 1,
    },
    current,
    { controlChat: "self", me: { id: "1" } },
  );
  assert.equal(patched.ok, true);
  if (!patched.ok) return;
  assert.equal(patched.value.name, "新名字");
  assert.equal("token_hash" in patched.value, false);
  assert.equal("unknownField" in patched.value, false);
  const patchedSource = patched.value.source as { id?: string; accessHash?: string; username?: string };
  assert.equal(patchedSource.accessHash, "server-access-hash");
  assert.equal(patchedSource.id, "-1001001", "同身份 PATCH 必须保留服务端规范数字 id");
  assert.equal(patchedSource.username, "some_channel");

  // 身份变化时不保留旧的 accessHash
  const moved = normalizeMonitorPatch(
    { source: { kind: "channel", id: "@other_channel", username: "other_channel", accessHash: "evil" } },
    current,
    { controlChat: "self", me: { id: "1" } },
  );
  assert.equal(moved.ok, true);
  if (moved.ok) {
    assert.equal((moved.value.source as { accessHash?: string }).accessHash, undefined);
  }

  // 同身份 PATCH 合并回服务端规范数字 id 后，必须继续拦住数字 controlChat
  const blocked = normalizeMonitorPatch(
    {
      source: { kind: "channel", id: "@some_channel", username: "some_channel" },
    },
    current,
    { controlChat: "-1001001", me: { id: "1" } },
  );
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.match(blocked.error, /控制会话/);
});

test("对外脱敏：source / forwardTo 不含 accessHash", () => {
  const parsed = makeInput({ source: SOURCE });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const monitor: Monitor = {
    ...parsed.value,
    source: { ...parsed.value.source, accessHash: "sourcehash" },
    forwardTo: { kind: "channel", id: "@dest_channel", username: "dest_channel", accessHash: "desthash" },
    id: 1,
    baselinePending: false,
    lastMessageId: null,
    lastPollAt: null,
    nextPollAt: null,
    backoffUntil: null,
    createdAt: 1,
    updatedAt: 1,
  };
  const publicTargets = publicMonitorTargets(monitor);
  assert.equal("accessHash" in publicTargets.source, false);
  assert.equal(typeof publicTargets.forwardTo === "string" ? null : "accessHash" in publicTargets.forwardTo, false);
  assert.equal(JSON.stringify(publicTargets).includes("accessHash"), false);
});

/* ------------------------------ 静默时段 / FloodWait ------------------------------ */

test("静默时段：跨午夜与本地时区判断", () => {
  const atLocalHour = (hour: number) => Date.UTC(2026, 0, 1, hour - 8, 0, 0); // tz=8
  const night = { start: 22, end: 7 };
  assert.equal(isQuietHours(night, atLocalHour(22), 8), true);
  assert.equal(isQuietHours(night, atLocalHour(23), 8), true);
  assert.equal(isQuietHours(night, atLocalHour(0), 8), true);
  assert.equal(isQuietHours(night, atLocalHour(6), 8), true);
  assert.equal(isQuietHours(night, atLocalHour(7), 8), false);
  assert.equal(isQuietHours(night, atLocalHour(12), 8), false);
  assert.equal(isQuietHours({ start: 8, end: 12 }, atLocalHour(8), 8), true);
  assert.equal(isQuietHours({ start: 8, end: 12 }, atLocalHour(12), 8), false);
  assert.equal(isQuietHours(null, atLocalHour(3), 8), false);
});

test("FloodWait 识别与链接降级", () => {
  assert.equal(detectFloodWaitSeconds(new Error("FLOOD_WAIT_42")), 42);
  assert.equal(detectFloodWaitSeconds({ errorMessage: "FLOOD_PREMIUM_WAIT_7" }), 7);
  assert.equal(
    detectFloodWaitSeconds({
      errorMessage: "FLOOD",
      message: "Please wait 30 seconds before repeating the action.",
      seconds: 30,
    }),
    30,
  );
  assert.equal(
    detectFloodWaitSeconds({ errorMessage: "FLOOD", message: "Please wait 15 seconds before repeating the action." }),
    15,
  );
  assert.equal(detectFloodWaitSeconds(new Error("PEER_ID_INVALID")), null);
  assert.equal(monitorMessageLink({ kind: "channel", id: "@some_channel", username: "some_channel" }, 9), "https://t.me/some_channel/9");
  assert.equal(monitorMessageLink({ kind: "channel", id: "-1001234567890" }, 9), "https://t.me/c/1234567890/9");
});

/* ------------------------------ 轮询 / 游标 / 基线 ------------------------------ */

test("基线：首次启用只记录最新消息 id，不回放历史", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, {}, { baselinePending: true, lastMessageId: null });
  const messages = rangeMessages(1, 120);
  const { port, calls } = makePort(messages);
  const { result, fresh, notified } = await runPoll(store, monitor, port);
  assert.equal(result.hits, 0);
  assert.equal(calls.forwards.length, 0);
  assert.equal(calls.history[0].limit, 1);
  assert.equal(fresh.baselinePending, false);
  assert.equal(fresh.lastMessageId, 120);
  assert.equal(fresh.nextPollAt, 2_000_000 + 5 * 60_000);
  assert.equal(notified.length, 0);
});

test("分页轮询：minId+offsetId 从旧到新翻页，单轮最多 50 条，游标逐条推进不漏消息", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, { dailyCap: 500 }, { lastMessageId: 10 }, 1_000_000);
  const messages = rangeMessages(1, 130);
  const { port, calls } = makePort(messages);
  const baseClock = 1_800_000_000_000;

  const first = await runPoll(store, monitor, port, { now: () => baseClock });
  assert.equal(first.result.processed, 50);
  assert.equal(first.result.hits, 50);
  assert.deepEqual(
    calls.forwards.map((item) => item.id),
    Array.from({ length: 50 }, (_, i) => 11 + i),
    "应按 id 升序处理并转发",
  );
  assert.equal(first.fresh.lastMessageId, 60);
  // 首页 minId=10、offsetId=0；后续翻页 offsetId 为上一页最旧 id
  assert.equal(calls.history[0].minId, 10);
  assert.equal(calls.history[0].offsetId, 0);
  assert.ok(calls.history.length >= 2);
  assert.ok(calls.history[1].offsetId > 10);

  const second = await runPoll(store, first.fresh, port, { now: () => baseClock + 2 * 3_600_000 });
  assert.equal(second.result.processed, 50);
  assert.equal(second.fresh.lastMessageId, 110);
  assert.deepEqual(
    calls.forwards.slice(50).map((item) => item.id),
    Array.from({ length: 50 }, (_, i) => 61 + i),
  );

  const third = await runPoll(store, second.fresh, port, { now: () => baseClock + 4 * 3_600_000 });
  assert.equal(third.result.processed, 20);
  assert.equal(third.fresh.lastMessageId, 130);
  assert.deepEqual(
    calls.forwards.slice(100).map((item) => item.id),
    Array.from({ length: 20 }, (_, i) => 111 + i),
  );
  const forwardedIds = calls.forwards.map((item) => item.id);
  assert.equal(new Set(forwardedIds).size, 120, "11–130 共 120 条全部处理且不重复");
});

test("积压超过 500 条：写 warn、游标跳到窗口之前、只处理最近 500 条", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, {}, { lastMessageId: 100 }, 1_000_000);
  const messages = rangeMessages(101, 1200);
  const { port } = makePort(messages);
  const { result, fresh, logs } = await runPoll(store, monitor, port);
  assert.equal(result.hits, 50);
  assert.equal(fresh.lastMessageId, 750);
  const warning = store.listLogs({ query: "积压超过 500 条" });
  assert.ok(warning.some((log) => log.source === "monitor" && log.level === "warn"));
  assert.ok(logs.some((line) => line.includes("积压超过 500 条")));
  const firstHit = store.listMonitorHits(monitor.id, 200).find((hit) => hit.sourceMsgId === 701);
  assert.ok(firstHit, "最近 500 条窗口的最旧一条应被处理");
  assert.equal(store.getMonitorHitBySource(monitor.id, 101), null, "更早积压应被明确跳过");
});

test("自己发的消息与已登记自身消息不命中，编辑消息不重复判定", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, { include: ["优惠"] }, { lastMessageId: 0 }, 1_000_000);
  const messages: MonitorMessage[] = [
    { id: 1, message: "优惠 自己发的", out: true },
    { id: 2, message: "优惠 别人发的", out: false },
    { id: 3, message: "优惠 sender 是自己", out: false, senderId: { userId: 123456789 } },
  ];
  const { port, calls } = makePort(messages);
  const { result, fresh } = await runPoll(store, monitor, port);
  assert.equal(result.hits, 1);
  assert.deepEqual(calls.forwards.map((item) => item.id), [2]);
  assert.equal(fresh.lastMessageId, 3);
});

test("静默时段：命中只记录不转发不通知", async () => {
  const store = makeStore();
  // 本地 23:00（tz=8）
  const nowMs = Date.UTC(2026, 0, 1, 15, 0, 0);
  const monitor = seedMonitor(
    store,
    { quietHours: { start: 22, end: 7 } },
    { lastMessageId: 0 },
    1_000_000,
  );
  const { port, calls } = makePort(rangeMessages(1, 2, "优惠消息"));
  const { result, notified, fresh } = await runPoll(store, monitor, port, { now: () => nowMs });
  assert.equal(result.hits, 2);
  assert.equal(calls.forwards.length, 0);
  assert.equal(notified.length, 0);
  assert.equal(fresh.lastMessageId, 2);
  const hits = store.listMonitorHits(monitor.id, 10);
  assert.equal(hits.length, 2);
  assert.equal(hits.every((hit) => hit.status === "confirmed" && !hit.forwarded), true);
  const hit = hits[0];
  assert.equal(publicMonitorHit(hit, fresh).link.includes("https://t.me/some_channel/"), true);
});

test("禁转频道降级为复制文本 + 原消息链接", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, {}, { lastMessageId: 0 }, 1_000_000);
  const { port, calls } = makePort(rangeMessages(1, 1, "优惠 限免"), {
    forwardError: () => new Error("CHAT_FORWARDS_RESTRICTED"),
  });
  const { result, notified } = await runPoll(store, monitor, port);
  assert.equal(result.forwarded, 1);
  assert.equal(calls.texts.length, 1);
  assert.ok(calls.texts[0].text.includes("优惠 限免"));
  assert.ok(calls.texts[0].text.includes("https://t.me/some_channel/1"));
  const hit = store.listMonitorHits(monitor.id, 1)[0];
  assert.equal(hit.status, "confirmed");
  assert.equal(hit.forwarded, true);
  assert.equal(notified.length, 1);
  assert.equal(notified[0].subjectKey, `monitor:${monitor.id}`);
});

test("去重与状态机：pending 可重试，sending 崩溃遗留标 uncertain 不自动重转", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, {}, { lastMessageId: 0 }, 1_000_000);
  const messages = rangeMessages(1, 1, "优惠");

  // 同一 (monitor_id, source_msg_id) 唯一，重复插入不创建
  const firstInsert = store.insertMonitorHit({
    monitorId: monitor.id,
    sourceMsgId: 1,
    matched: JSON.stringify(["优惠"]),
    excerpt: "优惠",
    at: 1_000_000,
  });
  assert.equal(firstInsert.created, true);
  const secondInsert = store.insertMonitorHit({
    monitorId: monitor.id,
    sourceMsgId: 1,
    matched: JSON.stringify(["优惠"]),
    excerpt: "优惠",
    at: 1_000_000,
  });
  assert.equal(secondInsert.created, false);

  // pending 遗留：本轮轮询安全补发一次
  const { port, calls } = makePort(messages, { withFetchMessage: true });
  const { result, fresh } = await runPoll(store, monitor, port);
  assert.equal(result.forwarded, 1);
  assert.equal(calls.forwards.length, 1);
  assert.equal(fresh.lastMessageId, 1);
  const confirmed = store.getMonitorHit(firstInsert.hit.id)!;
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.forwarded, true);

  // 再插入一条并模拟发送中崩溃：下次轮询标 uncertain，不自动重转
  const crashed = store.insertMonitorHit({
    monitorId: monitor.id,
    sourceMsgId: 2,
    matched: JSON.stringify(["优惠"]),
    excerpt: "优惠",
    at: 1_000_000,
  });
  store.markMonitorHitSending(crashed.hit.id);
  const second = await runPoll(store, fresh, port);
  assert.equal(second.result.forwarded, 0);
  assert.equal(calls.forwards.length, 1, "sending 遗留不会自动重转");
  assert.equal(store.getMonitorHit(crashed.hit.id)?.status, "uncertain");
  const warning = store.listLogs({ query: "发送中断" });
  assert.ok(warning.length >= 1);
});

test("业务失败标 uncertain 不自动重转；FloodWait 整轮跳过并写 backoff_until", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, {}, { lastMessageId: 0 }, 1_000_000);
  const { port, calls } = makePort(rangeMessages(1, 2, "优惠"), {
    forwardError: () => new Error("CHAT_WRITE_FORBIDDEN"),
  });
  const first = await runPoll(store, monitor, port);
  assert.equal(first.result.forwarded, 0);
  assert.equal(first.result.uncertain, 2);
  assert.equal(calls.forwards.length, 2);
  const hits = store.listMonitorHits(monitor.id, 10);
  assert.equal(hits.every((hit) => hit.status === "uncertain"), true);
  // 下一轮不会自动重转 uncertain
  const second = await runPoll(store, first.fresh, port);
  assert.equal(calls.forwards.length, 2);
  assert.equal(second.result.forwarded, 0);

  // FloodWait：hit 回到 pending，写 backoff_until，并跳过同轮剩余消息
  const floodStore = makeStore();
  const floodMonitor = seedMonitor(floodStore, {}, { lastMessageId: 0 }, 1_000_000);
  const { port: floodPort, calls: floodCalls } = makePort(rangeMessages(1, 5, "优惠"), {
    forwardError: () => new Error("FLOOD_WAIT_30"),
  });
  const clock = 1_500_000;
  const { result, fresh } = await runPoll(floodStore, floodMonitor, floodPort, { now: () => clock });
  assert.equal(result.flooded, true);
  assert.equal(floodCalls.forwards.length, 1, "第一条触发 FloodWait 后整轮跳过");
  assert.equal(fresh.backoffUntil, clock + 30_000);
  assert.equal(fresh.lastMessageId, 1);
  const pendingHit = floodStore.getMonitorHitBySource(floodMonitor.id, 1);
  assert.equal(pendingHit?.status, "pending");
  // 退避未到期时 dueMonitors 不选中，到点后恢复
  assert.equal(floodStore.dueMonitors(clock + 10_000).length, 0);
  assert.equal(floodStore.earliestMonitorWakeAt(), Math.max(fresh.nextPollAt ?? 0, clock + 30_000));
  assert.equal(floodStore.dueMonitors(clock + 30_000).length, 1);
});

test("每日转发上限：超过上限只记录不转发", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, { dailyCap: 2 }, { lastMessageId: 0 }, 1_000_000);
  const { port, calls } = makePort(rangeMessages(1, 5, "优惠"));
  const { result } = await runPoll(store, monitor, port);
  assert.equal(result.forwarded, 2);
  assert.equal(calls.forwards.length, 2);
  const hits = store.listMonitorHits(monitor.id, 10);
  assert.equal(hits.length, 5);
  assert.equal(hits.filter((hit) => hit.forwarded).length, 2);
  const warn = store.listLogs({ query: "每日转发上限" });
  assert.ok(warn.length >= 1);
});

test("1 小时内命中超过 100 条自动暂停并通知（force 不受节流压制）", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, {}, { lastMessageId: 0 }, 1_000_000);
  const messages = rangeMessages(1, MONITOR_HOURLY_HIT_LIMIT + 1, "优惠");
  const { port, calls } = makePort(messages);
  let current = monitor;
  let notified: Awaited<ReturnType<typeof runPoll>>["notified"] = [];
  for (let round = 0; round < 3; round += 1) {
    const outcome = await runPoll(store, current, port, { now: () => 1_000_000 + round * 1000 });
    current = outcome.fresh;
    notified = notified.concat(outcome.notified);
    if (current.enabled === false) break;
  }
  assert.equal(current.enabled, false);
  assert.equal(current.baselinePending, true);
  assert.equal(current.nextPollAt, null);
  assert.equal(store.getMonitor(monitor.id)?.enabled, false);
  assert.ok(calls.forwards.length >= 1);
  const pauseNotice = notified.find((item) => item.title.includes("自动暂停"));
  assert.ok(pauseNotice, "自动暂停应通知");
  assert.equal(pauseNotice?.force, true);
  assert.equal(pauseNotice?.subjectKey, `monitor:${monitor.id}`);
  const warn = store.listLogs({ query: "自动暂停" });
  assert.ok(warn.length >= 1);
  // 已暂停不再处理
  const after = await runPoll(store, current, port, { now: () => 2_000_000 });
  assert.equal(after.result.monitors, 0);
});

test("通知节流键：monitor_hit 使用 monitor:<id> 主体键", () => {
  assert.equal(notifyThrottleKey("monitor_hit", "monitor:7"), "notify:monitor_hit:monitor:7:at");
});

/* ------------------------------ Store：调度 / 清理 / 级联 ------------------------------ */

test("Store：monitors / monitor_hits 表与索引、级联删除、30 天分批清理", () => {
  const storage = new MemorySqlStorage();
  const store = new Store(storage as never);
  const columns = storage.db.prepare("PRAGMA table_info(monitors)").all() as Array<{ name: string }>;
  const names = new Set(columns.map((item) => item.name));
  for (const name of [
    "baseline_pending",
    "last_message_id",
    "next_poll_at",
    "backoff_until",
    "daily_cap",
    "quiet_hours",
  ]) {
    assert.equal(names.has(name), true, `缺少列 ${name}`);
  }
  const hitColumns = storage.db.prepare("PRAGMA table_info(monitor_hits)").all() as Array<{ name: string }>;
  const hitNames = new Set(hitColumns.map((item) => item.name));
  for (const name of ["monitor_id", "source_msg_id", "matched", "excerpt", "status", "forwarded", "at"]) {
    assert.equal(hitNames.has(name), true, `缺少列 ${name}`);
  }

  const monitor = seedMonitor(store, {}, { lastMessageId: 0 }, 1_000_000);
  const old = 1_000_000 - 31 * 86_400_000;
  for (let i = 1; i <= 5; i += 1) {
    store.insertMonitorHit({
      monitorId: monitor.id,
      sourceMsgId: i,
      matched: "[]",
      excerpt: "x",
      at: i <= 3 ? old : 1_000_000,
    });
  }
  assert.equal(store.pruneMonitorHits(1_000_000 - 30 * 86_400_000, 2), 2, "分批清理单批上限 2");
  assert.equal(store.listMonitorHits(monitor.id, 10).length, 3);
  assert.equal(store.pruneMonitorHits(1_000_000 - 30 * 86_400_000, 200), 1);
  assert.equal(store.listMonitorHits(monitor.id, 10).length, 2);

  // 节流 kv 与命中记录随监控删除级联清理
  store.setKv("notify:monitor_hit:monitor:1:at", "123");
  assert.equal(store.deleteMonitor(monitor.id), true);
  assert.equal(store.getMonitor(monitor.id), null);
  assert.equal(store.listMonitorHits(monitor.id, 10).length, 0);
  assert.equal(store.getKv("notify:monitor_hit:monitor:1:at"), null);
});

test("Store：dueMonitors 尊重 next_poll_at / backoff_until，earliestMonitorWakeAt 取较晚者", () => {
  const store = makeStore();
  const monitor = seedMonitor(
    store,
    {},
    { lastMessageId: 0, nextPollAt: 1000, backoffUntil: null },
    1_000,
  );
  assert.deepEqual(store.dueMonitors(999).map((item) => item.id), []);
  assert.deepEqual(store.dueMonitors(1000).map((item) => item.id), [monitor.id]);
  assert.equal(store.earliestMonitorWakeAt(), 1000);
  store.updateMonitor(monitor.id, { backoffUntil: 5000 }, 1000);
  assert.deepEqual(store.dueMonitors(1000), []);
  assert.deepEqual(store.dueMonitors(5000).map((item) => item.id), [monitor.id]);
  assert.equal(store.earliestMonitorWakeAt(), 5000);
  store.updateMonitor(monitor.id, { enabled: false, nextPollAt: null, backoffUntil: null }, 1000);
  assert.equal(store.earliestMonitorWakeAt(), null);
});

test("每日转发上限按本地日统计，转发计数跨日归零", async () => {
  const store = makeStore();
  const start = Date.UTC(2026, 0, 1, 0, 0, 0); // 本地 08:00
  const monitor = seedMonitor(store, { dailyCap: 1 }, { lastMessageId: 0 }, start);
  store.insertMonitorHit({
    monitorId: monitor.id,
    sourceMsgId: 1,
    matched: "[]",
    excerpt: "x",
    at: start,
  });
  const hit = store.getMonitorHitBySource(monitor.id, 1)!;
  assert.equal(store.claimMonitorForward(hit.id, monitor.id, monitor.dailyCap, start, 8), true);
  store.markMonitorHitConfirmed(hit.id, 1);
  assert.equal(
    store.countMonitorForwardedSince(monitor.id, localDayStart(start, 8)),
    1,
  );
  assert.equal(
    store.countMonitorForwardedBetween(
      monitor.id,
      localDayStart(start, 8),
      localDayStart(start, 8) + 86_400_000,
    ),
    1,
  );
  assert.equal(
    store.countMonitorForwardedSince(monitor.id, localDayStart(start + 86_400_000, 8)),
    0,
  );
});

test("deliverMonitorHit：手动转发写入发送中状态，成功回填 confirmed", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, {}, { lastMessageId: 0 }, 1_000_000);
  const inserted = store.insertMonitorHit({
    monitorId: monitor.id,
    sourceMsgId: 9,
    matched: "[]",
    excerpt: "优惠",
    at: 1_000_000,
  });
  const { port, calls } = makePort([{ id: 9, message: "优惠" }]);
  const result = await deliverMonitorHit(monitor, inserted.hit, "优惠", {
    store,
    port,
    now: () => 1_000_000,
  });
  assert.equal(result.status, "confirmed");
  assert.equal(calls.forwards[0].id, 9);
  assert.equal(store.getMonitorHit(inserted.hit.id)?.status, "confirmed");
  assert.equal(store.getMonitorHit(inserted.hit.id)?.forwarded, true);
});

test("预算耗尽：deliverMonitorHit 恢复发送前状态，不标 uncertain 也不占每日额度", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, { dailyCap: 1 }, { lastMessageId: 0 }, 1_000_000);
  const pending = store.insertMonitorHit({
    monitorId: monitor.id,
    sourceMsgId: 1,
    matched: JSON.stringify(["优惠"]),
    excerpt: "优惠",
    at: 1_000_000,
  });
  const { port, calls } = makePort([], {
    forwardError: () => new BudgetExhaustedError(100),
  });
  const first = await deliverMonitorHit(monitor, pending.hit, "优惠", {
    store,
    port,
    now: () => 1_000_000,
  });
  assert.equal(first.deferred, true);
  assert.equal(first.status, "pending");
  assert.equal(first.forwarded, false);
  assert.equal(calls.forwards.length, 1);
  const pendingRow = store.getMonitorHit(pending.hit.id)!;
  assert.equal(pendingRow.status, "pending");
  assert.equal(pendingRow.forwardedAt, null);

  // 手动转发的 uncertain 命中恢复为 uncertain，不因预算耗尽误标
  const manual = store.insertMonitorHit({
    monitorId: monitor.id,
    sourceMsgId: 2,
    matched: JSON.stringify(["优惠"]),
    excerpt: "优惠",
    at: 1_000_000,
  });
  store.markMonitorHitUncertain(manual.hit.id);
  const second = await deliverMonitorHit(monitor, store.getMonitorHit(manual.hit.id)!, "优惠", {
    store,
    port,
    now: () => 1_000_000,
  });
  assert.equal(second.deferred, true);
  assert.equal(second.status, "uncertain");
  assert.equal(store.getMonitorHit(manual.hit.id)?.status, "uncertain");

  // 禁转来源走复制分支时 sendText 预算耗尽同样恢复 pending
  const copyStore = makeStore();
  const copyMonitor = seedMonitor(copyStore, { dailyCap: 1 }, { lastMessageId: 0 }, 1_000_000);
  const copyHit = copyStore.insertMonitorHit({
    monitorId: copyMonitor.id,
    sourceMsgId: 3,
    matched: JSON.stringify(["优惠"]),
    excerpt: "优惠",
    at: 1_000_000,
  });
  const { port: copyPort, calls: copyCalls } = makePort([], {
    forwardError: () => new Error("CHAT_FORWARDS_RESTRICTED"),
    sendError: new BudgetExhaustedError(50),
  });
  const copyResult = await deliverMonitorHit(copyMonitor, copyHit.hit, "优惠", {
    store: copyStore,
    port: copyPort,
    now: () => 1_000_000,
  });
  assert.equal(copyResult.deferred, true);
  assert.equal(copyResult.status, "pending");
  assert.equal(copyCalls.texts.length, 1);
  const copyRow = copyStore.getMonitorHit(copyHit.hit.id)!;
  assert.equal(copyRow.status, "pending");
  assert.equal(copyRow.forwardedAt, null);
});

test("轮询预算耗尽：deferred 不推进游标，pending 命中下一轮补发且不重复", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, { dailyCap: 50 }, { lastMessageId: 0 }, 1_000_000);
  const failing = makePort(rangeMessages(1, 2, "优惠"), {
    forwardError: () => new BudgetExhaustedError(100),
  });
  const first = await runPoll(store, monitor, failing.port);
  assert.equal(first.result.deferred, true);
  assert.equal(first.fresh.lastMessageId, 0, "预算耗尽不能推进 lastMessageId");
  assert.equal(failing.calls.forwards.length, 1);
  assert.equal(store.getMonitorHitBySource(monitor.id, 1)?.status, "pending");

  const retryPort = makePort(rangeMessages(1, 2, "优惠"));
  const second = await runPoll(store, first.fresh, retryPort.port, { now: () => 2_000_000 });
  assert.equal(second.result.deferred, false);
  assert.equal(second.fresh.lastMessageId, 2);
  assert.deepEqual(
    retryPort.calls.forwards.map((item) => item.id),
    [1, 2],
    "下一轮先补发 pending #1，再处理 #2，不能重复转发",
  );

  // 遗留 pending 循环遇到预算耗尽：立即结束本轮，不拉历史、不动游标
  const pendingStore = makeStore();
  const pendingMonitor = seedMonitor(pendingStore, {}, { lastMessageId: 10 }, 1_000_000);
  pendingStore.insertMonitorHit({
    monitorId: pendingMonitor.id,
    sourceMsgId: 5,
    source: pendingMonitor.source,
    matched: JSON.stringify(["优惠"]),
    excerpt: "优惠",
    at: 1_000_000,
  });
  const pendingPort = makePort(rangeMessages(1, 12, "优惠"), {
    forwardError: () => new BudgetExhaustedError(100),
  });
  const pendingRun = await runPoll(pendingStore, pendingMonitor, pendingPort.port, { now: () => 2_000_000 });
  assert.equal(pendingRun.result.deferred, true);
  assert.equal(pendingRun.fresh.lastMessageId, 10);
  assert.equal(pendingPort.calls.history.length, 0);
  assert.equal(pendingStore.getMonitorHitBySource(pendingMonitor.id, 5)?.status, "pending");
});

test("轮询前规范身份复核：解析后命中数字 controlChat 或解析为非频道/群组时自动停用", async () => {
  const store = makeStore();
  const monitor = seedMonitor(
    store,
    { source: { kind: "channel", id: "@some_channel", username: "some_channel" } },
    { lastMessageId: 0 },
    1_000_000,
  );
  const { port, calls } = makePort(rangeMessages(1, 1, "优惠"), {
    verifyTargets: async () => ({
      source: { kind: "channel", id: "-1001001", username: "some_channel" },
      forwardTo: "self",
    }),
  });
  const run = await runPoll(store, monitor, port, { controlChat: "-1001001" });
  assert.equal(run.result.monitors, 0);
  assert.equal(run.fresh.enabled, false);
  assert.equal(run.fresh.baselinePending, true);
  assert.equal(run.fresh.nextPollAt, null);
  assert.equal(calls.history.length, 0, "规范身份复核失败时不能拉取历史消息");
  assert.ok(store.listLogs({ query: "自动停用" }).some((log) => log.source === "monitor"));

  const privateStore = makeStore();
  const privateMonitor = seedMonitor(privateStore, {}, { lastMessageId: 0 }, 1_000_000);
  const privatePort = makePort(rangeMessages(1, 1, "优惠"), {
    verifyTargets: async () => {
      throw new Error("来源只能是频道或群组，不支持私聊");
    },
  });
  const privateRun = await runPoll(privateStore, privateMonitor, privatePort.port);
  assert.equal(privateRun.fresh.enabled, false);
  assert.equal(privatePort.calls.history.length, 0);
});

test("来源快照：来源修改后 pending 重试/手动转发/链接仍使用命中时的来源", async () => {
  const store = makeStore();
  const oldSource = { kind: "channel" as const, id: "@old_channel", username: "old_channel", title: "旧频道" };
  const newSource = { kind: "channel" as const, id: "@new_channel", username: "new_channel", title: "新频道" };
  const monitor = seedMonitor(store, { source: oldSource, dailyCap: 500 }, { lastMessageId: 10 }, 1_000_000);
  const inserted = store.insertMonitorHit({
    monitorId: monitor.id,
    sourceMsgId: 5,
    source: oldSource,
    matched: JSON.stringify(["优惠"]),
    excerpt: "优惠 旧来源快照",
    at: 1_000_000,
  });
  assert.equal(inserted.hit.source?.username, "old_channel");
  store.updateMonitor(monitor.id, { source: newSource }, 1_000_001);
  const { port, calls } = makePort([], { withFetchMessage: true });
  const updatedMonitor = store.getMonitor(monitor.id)!;
  const { fresh } = await runPoll(store, updatedMonitor, port, { now: () => 2_000_000 });
  assert.equal(calls.forwards.length, 1);
  assert.equal((calls.forwards[0].source as { username?: string }).username, "old_channel");
  assert.equal((calls.fetchMessages[0].source as { username?: string }).username, "old_channel");
  assert.equal((calls.history[0].source as { username?: string }).username, "new_channel");
  const hit = store.getMonitorHitBySource(monitor.id, 5)!;
  const publicHit = publicMonitorHit(hit, fresh);
  assert.equal(publicHit.link, "https://t.me/old_channel/5");
  assert.equal(JSON.stringify(publicHit).includes("accessHash"), false);
});

test("正则语法：明确拒绝 /pattern/flags 写法，不破坏量词", () => {
  const opts = { controlChat: "self", me: { id: "1" } };
  const base = {
    name: "测试",
    source: { kind: "channel", id: "@some_channel" },
    include: ["/优惠/i"],
    useRegex: true,
  };
  const flags = normalizeMonitorInput(base, opts);
  assert.equal(flags.ok, false);
  if (!flags.ok) assert.match(flags.error, /flags/);
  const wrapped = normalizeMonitorInput({ ...base, include: ["/优惠/"] }, opts);
  assert.equal(wrapped.ok, false);
  const quantifier = normalizeMonitorInput({ ...base, include: ["优惠{1,3}", "a,b"] }, opts);
  assert.equal(quantifier.ok, true, quantifier.ok ? "" : quantifier.error);
});

test("普通关键词 Unicode 规范化匹配，正则保留显式语义", () => {
  const plain = { include: ["Café"], exclude: [], matchMode: "any" as const, useRegex: false };
  assert.equal(matchMonitorText(plain, "Cafe\u0301 开业").matched, true);
  const decomposedRule = { include: ["Cafe\u0301"], exclude: [], matchMode: "any" as const, useRegex: false };
  assert.equal(matchMonitorText(decomposedRule, "Café 开业").matched, true);
  const regex = { include: ["Café"], exclude: [], matchMode: "any" as const, useRegex: true };
  assert.equal(matchMonitorText(regex, "Café 开业").matched, true);
  assert.equal(matchMonitorText(regex, "Cafe\u0301 开业").matched, false, "正则保留显式语义，不做规范化");
});

test("复制降级：4000 字消息截断正文但保留原消息链接", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, { dailyCap: 500 }, { lastMessageId: 0 }, 1_000_000);
  const longText = `优惠${"甲".repeat(3998)}`;
  const { port, calls } = makePort([{ id: 1, message: longText, out: false }], {
    forwardError: () => new Error("CHAT_FORWARDS_RESTRICTED"),
  });
  const { result } = await runPoll(store, monitor, port);
  assert.equal(result.forwarded, 1);
  assert.equal(calls.texts.length, 1);
  const sent = calls.texts[0].text;
  assert.ok(sent.length <= 4000, `len=${sent.length}`);
  assert.ok(sent.endsWith("https://t.me/some_channel/1"), "链接不能被截断");
  assert.ok(sent.includes("原消息："));
  assert.ok(sent.startsWith("优惠甲甲"));
});

test("账号级 FloodWait 冷却：多监控整轮跳过，冷却期间 dueMonitors 不再唤醒", async () => {
  const store = makeStore();
  const first = seedMonitor(store, { name: "第一个" }, { lastMessageId: 0 }, 1_000_000);
  const second = seedMonitor(store, { name: "第二个" }, { lastMessageId: 0 }, 1_000_000);
  const messages = rangeMessages(1, 2, "优惠");
  const { port, calls } = makePort(messages, {
    forwardError: () => ({ errorMessage: "FLOOD", message: "Please wait 30 seconds.", seconds: 30 }),
  });
  const baseDeps = {
    store,
    timezone: 8,
    port,
    meId: "123456789",
    controlChat: "self",
    ownRanges: () => [],
    notify: async () => true,
  };
  const now = 2_000_000;
  const firstRun = await pollDueMonitors([first, second], {
    ...baseDeps,
    now: () => now,
    deadline: now + 20_000,
  });
  assert.equal(firstRun.flooded, true);
  assert.equal(calls.forwards.length, 1, "第一个监控触发 FloodWait 后本轮不再处理第二个");
  assert.equal(store.getMonitor(second.id)?.lastMessageId, 0);
  assert.equal(store.getMonitorCooldownUntil(), now + 30_000);
  assert.deepEqual(store.dueMonitors(now + 10_000), []);
  assert.equal(store.earliestMonitorWakeAt(), now + 30_000);

  const historyCountBefore = calls.history.length;
  const secondRun = await pollDueMonitors([first, second], {
    ...baseDeps,
    now: () => now + 10_000,
    deadline: now + 30_000,
  });
  assert.equal(secondRun.monitors, 0);
  assert.equal(secondRun.deferred, true);
  assert.equal(calls.history.length, historyCountBefore);
  assert.equal(store.dueMonitors(now + 30_000).length, 2);
});

test("dailyCap 按发送日 forwarded_at 统计：跨午夜旧 pending 发送计入当日并共享手动入口", async () => {
  const store = makeStore();
  const day1 = Date.UTC(2026, 0, 1, 4, 0, 0); // 本地 12:00
  const day2 = day1 + 86_400_000;
  const day3 = day2 + 86_400_000;
  const monitor = seedMonitor(store, { dailyCap: 1 }, { lastMessageId: 999 }, day1);
  const first = store.insertMonitorHit({
    monitorId: monitor.id,
    sourceMsgId: 1,
    source: monitor.source,
    matched: "[]",
    excerpt: "优惠",
    at: day1,
  });
  const second = store.insertMonitorHit({
    monitorId: monitor.id,
    sourceMsgId: 2,
    source: monitor.source,
    matched: "[]",
    excerpt: "优惠",
    at: day1,
  });
  const { port, calls } = makePort([]);
  const sent1 = await deliverMonitorHit(monitor, first.hit, "优惠", {
    store,
    port,
    now: () => day2,
    timezone: 8,
  });
  assert.equal(sent1.status, "confirmed");
  assert.equal(store.getMonitorHit(first.hit.id)?.forwardedAt, day2);
  const blocked = await deliverMonitorHit(monitor, second.hit, "优惠", {
    store,
    port,
    now: () => day2 + 1000,
    timezone: 8,
  });
  assert.equal(blocked.limitReached, true);
  assert.equal(calls.forwards.length, 1);
  assert.equal(store.getMonitorHit(second.hit.id)?.status, "pending", "未发送的命中保持 pending 不占用额度");
  const sentNextDay = await deliverMonitorHit(monitor, second.hit, "优惠", {
    store,
    port,
    now: () => day3,
    timezone: 8,
  });
  assert.equal(sentNextDay.status, "confirmed");
  assert.equal(calls.forwards.length, 2);
  assert.equal(store.getMonitorHit(second.hit.id)?.forwardedAt, day3);
});

test("轮询前回环复查：数字 id 与 @username 等价，冲突监控自动停用", async () => {
  const store = makeStore();
  const monitor = seedMonitor(store, {}, { lastMessageId: 0 }, 1_000_000);
  const { port } = makePort(rangeMessages(1, 1, "优惠"));
  const { fresh } = await runPoll(store, monitor, port, {
    controlChat: "@some_channel",
    now: () => 2_000_000,
  });
  assert.equal(fresh.enabled, false);
  assert.equal(fresh.baselinePending, true);
  assert.equal(fresh.nextPollAt, null);
  assert.ok(store.listLogs({ query: "自动停用" }).some((log) => log.source === "monitor"));

  // 数字 id 与 @username 的同会话判断（解析后统一校验）
  assert.match(
    validateMonitorTargets(
      { kind: "channel", id: "-1001234567890", username: "some_channel" },
      "self",
      { controlChat: "@some_channel", me: null },
    ) ?? "",
    /控制会话/,
  );
  assert.match(
    validateMonitorTargets(
      { kind: "channel", id: "-1001234567890", username: "some_channel" },
      "self",
      { controlChat: "-1001234567890", me: null },
    ) ?? "",
    /控制会话/,
  );
  assert.equal(
    validateMonitorTargets(
      { kind: "channel", id: "-1001234567890", username: "some_channel" },
      { kind: "channel", id: "-1001234567890", username: "some_channel" },
      { controlChat: "self", me: { id: "1" } },
    ),
    "来源和转发去向不能是同一个会话",
  );
});

test("来源代次：切换来源后新来源同消息 id 仍能正常命中（唯一索引含 generation）", async () => {
  const store = makeStore();
  const sourceA = { kind: "channel" as const, id: "@channel_a", username: "channel_a" };
  const sourceB = { kind: "channel" as const, id: "@channel_b", username: "channel_b" };
  const monitor = seedMonitor(store, { source: sourceA, dailyCap: 500 }, { lastMessageId: 0 }, 1_000_000);
  assert.equal(monitor.generation, 1);
  const firstPort = makePort([{ id: 1, message: "优惠 A 来源", out: false }]);
  const first = await runPoll(store, monitor, firstPort.port, { now: () => 2_000_000 });
  assert.equal(first.result.hits, 1);
  assert.equal(first.result.forwarded, 1);
  assert.equal(store.getMonitorHitBySource(monitor.id, 1, 1)?.source?.username, "channel_a");

  // 模拟 PATCH 来源：代次 +1，基线重建
  store.updateMonitor(
    monitor.id,
    { source: sourceB, generation: 2, lastMessageId: 0, baselinePending: false },
    2_000_001,
  );
  const secondPort = makePort([{ id: 1, message: "优惠 B 来源", out: false }]);
  const second = await runPoll(store, store.getMonitor(monitor.id)!, secondPort.port, {
    now: () => 2_000_002,
  });
  assert.equal(second.result.hits, 1, "新来源同 id 消息不应被旧代次命中挡住");
  assert.equal(second.result.forwarded, 1);
  assert.equal(secondPort.calls.forwards.length, 1);
  assert.equal(secondPort.calls.forwards[0].id, 1);
  const allHits = store.listMonitorHits(monitor.id, 10);
  assert.equal(allHits.length, 2);
  assert.deepEqual(allHits.map((hit) => hit.generation).sort(), [1, 2]);
  assert.equal(store.getMonitorHitBySource(monitor.id, 1, 2)?.source?.username, "channel_b");
  assert.equal(store.getMonitorHitBySource(monitor.id, 1, 1)?.source?.username, "channel_a");
  // 同代次重复仍被去重
  const duplicate = store.insertMonitorHit({
    monitorId: monitor.id,
    sourceMsgId: 1,
    generation: 2,
    source: sourceB,
    matched: "[]",
    excerpt: "重复",
    at: 2_000_003,
  });
  assert.equal(duplicate.created, false);
});

test("Store：旧全局冷却键启动时迁移到当前账号命名空间", () => {
  const storage = new MemorySqlStorage();
  const store = new Store(storage as never);
  store.setJson("account:me", { id: "555", username: "u", firstName: "测试" });
  const until = Date.now() + 60_000;
  store.setKv("monitor:cooldownUntil", String(until));
  const migrated = new Store(storage as never);
  assert.equal(migrated.getKv("monitor:cooldownUntil"), null);
  assert.equal(migrated.getKv("monitor:cooldownUntil:555"), String(until));
  assert.equal(migrated.getMonitorCooldownUntil(), until);
});

test("旧库迁移：回填来源快照、无法确认来源的遗留 pending 转 uncertain、重建去重索引", () => {
  const storage = new MemorySqlStorage();
  storage.db.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE monitors (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, source TEXT NOT NULL, include TEXT NOT NULL,
      exclude TEXT NOT NULL DEFAULT '[]', match_mode TEXT NOT NULL DEFAULT 'any', use_regex INTEGER NOT NULL DEFAULT 0,
      forward_to TEXT NOT NULL DEFAULT '"self"', notify INTEGER NOT NULL DEFAULT 1, poll_minutes INTEGER NOT NULL DEFAULT 5,
      quiet_hours TEXT, daily_cap INTEGER NOT NULL DEFAULT 50, enabled INTEGER NOT NULL DEFAULT 1,
      baseline_pending INTEGER NOT NULL DEFAULT 1, last_message_id INTEGER, last_poll_at INTEGER,
      next_poll_at INTEGER, backoff_until INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE monitor_hits (
      id INTEGER PRIMARY KEY AUTOINCREMENT, monitor_id INTEGER NOT NULL, source_msg_id INTEGER NOT NULL,
      matched TEXT, excerpt TEXT, status TEXT NOT NULL DEFAULT 'pending', forwarded INTEGER NOT NULL DEFAULT 0,
      at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX idx_hits_dedupe ON monitor_hits(monitor_id, source_msg_id);
  `);
  storage.db
    .prepare(
      `INSERT INTO monitors (id, name, source, include, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      1,
      "旧监控",
      JSON.stringify({ kind: "channel", id: "@legacy_channel", username: "legacy_channel", title: "旧来源" }),
      JSON.stringify(["优惠"]),
      1000,
      1000,
    );
  storage.db
    .prepare(
      `INSERT INTO monitor_hits (monitor_id, source_msg_id, matched, excerpt, status, forwarded, at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(1, 10, JSON.stringify(["优惠"]), "可回填", "pending", 2000);
  storage.db
    .prepare(
      `INSERT INTO monitor_hits (monitor_id, source_msg_id, matched, excerpt, status, forwarded, at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(999, 11, JSON.stringify(["优惠"]), "来源已删", "pending", 3000);

  const store = new Store(storage as never);
  const migrated = store.getMonitorHitBySource(1, 10)!;
  assert.equal(migrated.status, "pending");
  assert.equal(migrated.source?.username, "legacy_channel");
  assert.equal(migrated.sourceId, "@legacy_channel");
  assert.equal(migrated.sourceUsername, "legacy_channel");
  assert.equal(migrated.generation, 1);
  assert.equal(publicMonitorHit(migrated, store.getMonitor(1)).link, "https://t.me/legacy_channel/10");
  assert.ok(store.listPendingMonitorHits(1, 10).some((hit) => hit.sourceMsgId === 10));

  const orphan = store.getMonitorHitBySource(999, 11)!;
  assert.equal(orphan.status, "uncertain", "无法确认来源的遗留 pending 不再自动重试");
  assert.equal(orphan.source, null);
  assert.equal(store.listPendingMonitorHits(999, 10).length, 0);

  const indexColumns = storage.db.prepare("PRAGMA index_info('idx_hits_dedupe')").all() as Array<{ name: string }>;
  assert.deepEqual(
    indexColumns.map((item) => item.name),
    ["monitor_id", "generation", "source_msg_id"],
  );
  const monitorColumns = storage.db.prepare("PRAGMA table_info(monitors)").all() as Array<{ name: string }>;
  assert.ok(monitorColumns.some((item) => item.name === "generation"));
  // 迁移后同一消息 id 不同代次可共存
  const nextGen = store.insertMonitorHit({
    monitorId: 1,
    sourceMsgId: 10,
    generation: 2,
    source: { kind: "channel", id: "@new_channel", username: "new_channel" },
    matched: "[]",
    excerpt: "新代次",
    at: 4000,
  });
  assert.equal(nextGen.created, true);
});
