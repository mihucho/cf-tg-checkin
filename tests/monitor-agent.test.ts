/** 关键词监控：TgAgent API、tick/run 编排、手动转发/忽略、调度与脱敏（真实 Store + Fake Telegram） */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "./harness.ts";
import { TgAgent } from "../backend/agent.ts";
import { Store } from "../backend/db.ts";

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

interface FakeMessage {
  id: number;
  message: string;
  out: boolean;
  senderId?: unknown;
  date?: number;
}

function fakeTelegram() {
  const history: FakeMessage[] = [];
  const historyCalls: Array<{ minId: number; offsetId: number; limit: number }> = [];
  const forwards: Array<{ dest: unknown; messageId: number; fromPeer: unknown }> = [];
  const texts: Array<{ dest: unknown; text: string }> = [];
  let nextSentId = 8000;
  let forwardError: unknown = null;
  const client = {
    async connect() {},
    async disconnect() {},
    get connected() {
      return true;
    },
    session: { save: () => "sess", _entities: new Map() },
    async getEntity(ref: unknown) {
      const raw =
        typeof ref === "string"
          ? ref
          : ref && typeof ref === "object" && "username" in (ref as Record<string, unknown>)
            ? String((ref as { username?: unknown }).username ?? "")
            : ref && typeof ref === "object" && "id" in (ref as Record<string, unknown>)
              ? String((ref as { id?: unknown }).id ?? "")
              : "";
      const trimmed = raw.trim();
      const numeric = /^-?\d+$/.exec(trimmed);
      let username = trimmed.replace(/^@/, "") || "some_channel";
      if (numeric) {
        const digits = trimmed.replace(/^-100/, "").replace(/^-/, "");
        username = digits === "1003" ? "other_channel" : digits === "1002" ? "dest_channel" : "some_channel";
      }
      const id = username === "other_channel" ? 1003 : username === "dest_channel" ? 1002 : 1001;
      return {
        className: "Channel",
        id,
        title: "示例频道",
        username,
        accessHash: 777n,
        broadcast: true,
      };
    },
    async getPeerId(entity: { id?: number } | unknown) {
      const id = Number((entity as { id?: number } | null)?.id ?? 1001);
      return `-100${id}`;
    },
    async getInputEntity(entity: { id?: number } | unknown) {
      const id = Number((entity as { id?: number } | null)?.id ?? 1001);
      return { className: "InputPeerChannel", channelId: id };
    },
    async invoke(request: { className?: string; minId?: number; offsetId?: number; limit?: number }) {
      if (request?.className !== "messages.GetHistory") return {};
      historyCalls.push({
        minId: Number(request.minId ?? 0),
        offsetId: Number(request.offsetId ?? 0),
        limit: Number(request.limit ?? 0),
      });
      let list = history.filter(
        (item) => item.id > Number(request.minId ?? 0) && (!request.offsetId || item.id < Number(request.offsetId)),
      );
      list = list.sort((a, b) => b.id - a.id).slice(0, Number(request.limit ?? 0));
      return { messages: list.map((item) => ({ ...item, className: "Message" })) };
    },
    async forwardMessages(dest: unknown, params: { messages: number[]; fromPeer?: unknown }) {
      const messageId = Number(params.messages[0]);
      forwards.push({ dest, messageId, fromPeer: params.fromPeer });
      if (forwardError) throw forwardError;
      const id = nextSentId++;
      return [{ id }];
    },
    async sendMessage(entity: unknown, params: { message: string }) {
      texts.push({ dest: entity, text: params.message });
      return { id: nextSentId++ };
    },
    async getMessages(_entity: unknown, params: { ids?: number[] }) {
      const ids = params.ids ?? [];
      return history.filter((item) => ids.includes(item.id));
    },
    async getDialogs() {
      return [];
    },
  };
  return { client, history, historyCalls, forwards, texts, setForwardError(error: unknown) { forwardError = error; } };
}

function setup() {
  const storage = new MemorySqlStorage();
  let alarm: number | null = null;
  const ctx = {
    storage: {
      sql: storage,
      getAlarm: async () => alarm,
      setAlarm: async (at: number) => {
        alarm = at;
      },
      deleteAlarm: async () => {
        alarm = null;
      },
    },
  };
  const agent = new TgAgent(ctx as never, {} as never);
  const store = new Store(storage as never);
  store.setKv("account:creds", JSON.stringify({ apiId: 12345, apiHash: "hash" }));
  store.setKv("account:session", "sess");
  store.setJson("account:me", { id: "123456789", username: "me_user", firstName: "测试账号" });
  store.saveSettings({
    triggerEnabled: false,
    notifyEvents: [],
    notifyOnFailure: false,
    timezone: 8,
    pollSeconds: 3600,
  });
  const fake = fakeTelegram();
  (agent as unknown as { cachedClient: unknown; cachedClientKey: string }).cachedClient = fake.client;
  (agent as unknown as { cachedClient: unknown; cachedClientKey: string }).cachedClientKey = "12345:sess";
  const dispose = () => {
    const holder = agent as unknown as { idleTimer: ReturnType<typeof setTimeout> | null; cachedClient: unknown };
    if (holder.idleTimer) clearTimeout(holder.idleTimer);
    holder.idleTimer = null;
    holder.cachedClient = null;
  };
  return { agent, store, fake, getAlarm: () => alarm, dispose };
}

async function callApi(
  agent: TgAgent,
  path: string,
  method = "GET",
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown>; headers: Headers }> {
  const response = await agent.fetch(
    new Request(`http://do${path}`, {
      method,
      ...(body !== undefined
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    }),
  );
  return {
    status: response.status,
    data: (await response.json()) as Record<string, unknown>,
    headers: response.headers,
  };
}

const baseMonitorBody = {
  name: "优惠监控",
  source: { kind: "channel", id: "@some_channel", username: "some_channel", accessHash: "secret-hash" },
  include: ["优惠", "限免"],
  exclude: ["广告"],
  matchMode: "any",
  useRegex: false,
  forwardTo: "self",
  notify: true,
  pollMinutes: 5,
  dailyCap: 50,
  enabled: true,
};

test("监控 API：创建/列表/详情/删除、目标脱敏且不泄露 accessHash，写操作触发 alarm", async () => {
  const env = setup();
  try {
    const created = await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const monitor = created.data.monitor as Record<string, unknown>;
    assert.equal(monitor.name, "优惠监控");
    assert.equal(monitor.baselinePending, true);
    assert.equal(monitor.lastMessageId, null);
    assert.equal(typeof monitor.nextPollAt, "number");
    assert.equal(JSON.stringify(created.data).includes("accessHash"), false, "响应不应包含 accessHash");
    assert.equal(JSON.stringify(created.data).includes("secret-hash"), false);
    const alarm = env.getAlarm();
    const now = Date.now();
    assert.ok(alarm !== null && alarm >= now + 4_000 && alarm <= now + 5 * 60_000 + 5_000, `alarm=${alarm}`);

    const list = await callApi(env.agent, "/monitors");
    assert.equal((list.data.monitors as unknown[]).length, 1);
    assert.equal(list.data.limit, 10);
    assert.equal(JSON.stringify(list.data).includes("accessHash"), false);

    const stateAfterCreate = await callApi(env.agent, "/state");
    const createdStats = stateAfterCreate.data.stats as {
      totalMonitors: number;
      enabledMonitors: number;
      monitorLimit: number;
    };
    assert.equal(createdStats.totalMonitors, 1);
    assert.equal(createdStats.enabledMonitors, 1);
    assert.equal(createdStats.monitorLimit, 10);

    const detail = await callApi(env.agent, "/monitors/1");
    assert.equal((detail.data.monitor as { id: number }).id, 1);

    const removed = await callApi(env.agent, "/monitors/1", "DELETE");
    assert.equal(removed.status, 200);
    const stateAfterDelete = await callApi(env.agent, "/state");
    const deletedStats = stateAfterDelete.data.stats as {
      totalMonitors: number;
      enabledMonitors: number;
    };
    assert.equal(deletedStats.totalMonitors, 0);
    assert.equal(deletedStats.enabledMonitors, 0);
    const missing = await callApi(env.agent, "/monitors/1");
    assert.equal(missing.status, 404);
  } finally {
    env.dispose();
  }
});

test("监控 API：输入校验与 PATCH 字段白名单/隐藏元数据保留、停用重新启用重置基线", async () => {
  const env = setup();
  try {
    const badSource = await callApi(env.agent, "/monitors", "POST", {
      ...baseMonitorBody,
      source: { kind: "user", id: "123456" },
    });
    assert.equal(badSource.status, 400);
    assert.match(String(badSource.data.error), /私聊/);

    const badRegex = await callApi(env.agent, "/monitors", "POST", {
      ...baseMonitorBody,
      useRegex: true,
      include: ["(a+)+"],
    });
    assert.equal(badRegex.status, 400);
    const badPoll = await callApi(env.agent, "/monitors", "POST", { ...baseMonitorBody, pollMinutes: 0 });
    assert.equal(badPoll.status, 400);

    const created = await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200);
    const stored = env.store.getMonitor(1)!;
    assert.equal(stored.source.accessHash, "777", "解析/入库后使用服务端解析出的 accessHash");
    assert.notEqual(stored.source.accessHash, "secret-hash", "客户端传入的 accessHash 必须丢弃");
    assert.equal(stored.source.id, "-1001001", "入库目标使用服务端规范数字 id");
    const initialAccessHash = stored.source.accessHash;

    // 客户端回传脱敏后的目标（并夹带伪造 accessHash）：身份未变应保留服务端 accessHash 与规范 id
    const patched = await callApi(env.agent, "/monitors/1", "PATCH", {
      name: "改名监控",
      source: {
        kind: "channel",
        id: "@some_channel",
        username: "some_channel",
        accessHash: "client-patch-hash",
      },
      unknownField: "ignored",
      pollMinutes: 10,
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.data));
    assert.equal(env.store.getMonitor(1)?.source.accessHash, initialAccessHash);
    assert.notEqual(env.store.getMonitor(1)?.source.accessHash, "client-patch-hash");
    assert.equal(env.store.getMonitor(1)?.source.id, "-1001001");
    assert.equal(env.store.getMonitor(1)?.name, "改名监控");

    // 停用 → next_poll_at 清空且置基线；重新启用 → 重置基线并要求下次重建
    const disabled = await callApi(env.agent, "/monitors/1", "PATCH", { enabled: false });
    assert.equal(disabled.status, 200);
    const afterDisable = env.store.getMonitor(1)!;
    assert.equal(afterDisable.enabled, false);
    assert.equal(afterDisable.baselinePending, true);
    assert.equal(afterDisable.nextPollAt, null);
    const disabledState = await callApi(env.agent, "/state");
    const disabledStats = disabledState.data.stats as { totalMonitors: number; enabledMonitors: number };
    assert.equal(disabledStats.totalMonitors, 1);
    assert.equal(disabledStats.enabledMonitors, 0);

    const before = Date.now();
    const enabled = await callApi(env.agent, "/monitors/1", "PATCH", { enabled: true });
    assert.equal(enabled.status, 200);
    const afterEnable = env.store.getMonitor(1)!;
    assert.equal(afterEnable.enabled, true);
    assert.equal(afterEnable.baselinePending, true);
    assert.equal(afterEnable.lastMessageId, null);
    assert.ok((afterEnable.nextPollAt ?? 0) >= before + 10 * 60_000 - 1000);
    assert.ok(env.getAlarm() !== null);
    const enabledState = await callApi(env.agent, "/state");
    const enabledStats = enabledState.data.stats as { totalMonitors: number; enabledMonitors: number };
    assert.equal(enabledStats.totalMonitors, 1);
    assert.equal(enabledStats.enabledMonitors, 1);

    // 上限 10 个
    for (let i = 0; i < 9; i += 1) {
      const response = await callApi(env.agent, "/monitors", "POST", {
        ...baseMonitorBody,
        name: `监控 ${i + 2}`,
      });
      assert.equal(response.status, 200, JSON.stringify(response.data));
    }
    const eleventh = await callApi(env.agent, "/monitors", "POST", {
      ...baseMonitorBody,
      name: "第十一个",
    });
    assert.equal(eleventh.status, 400);
    assert.match(String(eleventh.data.error), /上限/);
  } finally {
    env.dispose();
  }
});

test("监控编排：试运行预览、基线、轮询转发、命中记录与手动转发/忽略", async () => {
  const env = setup();
  try {
    env.fake.history.push(
      { id: 10, message: "普通消息", out: false },
      { id: 11, message: "今天有限免活动", out: false },
      { id: 12, message: "优惠 广告", out: false },
    );
    const preview = await callApi(env.agent, "/monitors/test", "POST", {
      source: { kind: "channel", id: "@some_channel", username: "some_channel" },
      include: ["优惠", "限免"],
      exclude: ["广告"],
      matchMode: "any",
      useRegex: false,
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.equal(preview.data.checked, 3);
    assert.equal(preview.data.matched, 1);
    const items = preview.data.messages as Array<{ id: number; matched: boolean; matchedTerms: string[] }>;
    assert.equal(items.find((item) => item.id === 11)?.matched, true);
    assert.deepEqual(items.find((item) => item.id === 11)?.matchedTerms, ["限免"]);
    assert.equal(items.find((item) => item.id === 12)?.matched, false);
    const previewCall = env.fake.historyCalls[env.fake.historyCalls.length - 1];
    assert.equal(previewCall.limit, 50);

    const created = await callApi(env.agent, "/monitors", "POST", {
      ...baseMonitorBody,
      forwardTo: "self",
    });
    assert.equal(created.status, 200);
    const monitorId = (created.data.monitor as { id: number }).id;

    // 首次 run：建立基线（12），不回放历史消息
    const baselineRun = await callApi(env.agent, `/monitors/${monitorId}/run`, "POST");
    assert.equal(baselineRun.status, 200, JSON.stringify(baselineRun.data));
    const baselineResult = baselineRun.data.result as { baseline: boolean; forwarded: number };
    assert.equal(baselineResult.baseline, true);
    assert.equal(baselineResult.forwarded, 0);
    assert.equal(env.fake.forwards.length, 0);
    assert.equal(env.store.getMonitor(monitorId)?.lastMessageId, 12);

    // 新消息 13/14：13 命中，14 是自己发的（不命中）
    env.fake.history.push(
      { id: 13, message: "限免 新活动", out: false },
      { id: 14, message: "优惠 自己发", out: true },
    );
    const run = await callApi(env.agent, `/monitors/${monitorId}/run`, "POST");
    assert.equal(run.status, 200, JSON.stringify(run.data));
    const result = run.data.result as { processed: number; hits: number; forwarded: number };
    assert.equal(result.hits, 1);
    assert.equal(result.forwarded, 1);
    assert.deepEqual(env.fake.forwards.map((item) => item.messageId), [13]);
    assert.equal(env.fake.forwards[0].dest, "me");
    assert.equal(env.store.getMonitor(monitorId)?.lastMessageId, 14);

    const hits = await callApi(env.agent, `/monitors/${monitorId}/hits`);
    assert.equal(hits.status, 200);
    const hitList = hits.data.hits as Array<{ id: number; sourceMsgId: number; status: string; forwarded: boolean; link: string }>;
    assert.equal(hitList.length, 1);
    assert.equal(hitList[0].sourceMsgId, 13);
    assert.equal(hitList[0].status, "confirmed");
    assert.equal(hitList[0].forwarded, true);
    assert.match(hitList[0].link, /t\.me\/some_channel\/13/);
    assert.equal(JSON.stringify(hits.data).includes("accessHash"), false);

    // 手动：遗留 sending → 下次 run 标 uncertain；可手动转发，也可忽略
    const uncertainA = env.store.insertMonitorHit({
      monitorId,
      sourceMsgId: 20,
      matched: JSON.stringify(["优惠"]),
      excerpt: "优惠 待核对",
      at: Date.now(),
    });
    env.store.markMonitorHitSending(uncertainA.hit.id);
    await callApi(env.agent, `/monitors/${monitorId}/run`, "POST");
    assert.equal(env.store.getMonitorHit(uncertainA.hit.id)?.status, "uncertain");

    const manualForward = await callApi(
      env.agent,
      `/monitors/${monitorId}/hits/${uncertainA.hit.id}/forward`,
      "POST",
    );
    assert.equal(manualForward.status, 200, JSON.stringify(manualForward.data));
    assert.equal(manualForward.data.ok, true);
    assert.equal(env.store.getMonitorHit(uncertainA.hit.id)?.status, "confirmed");
    assert.equal(env.store.getMonitorHit(uncertainA.hit.id)?.forwarded, true);

    const uncertainB = env.store.insertMonitorHit({
      monitorId,
      sourceMsgId: 21,
      matched: JSON.stringify(["优惠"]),
      excerpt: "优惠 忽略我",
      at: Date.now(),
    });
    env.store.markMonitorHitSending(uncertainB.hit.id);
    const ignore = await callApi(env.agent, `/monitors/${monitorId}/hits/${uncertainB.hit.id}/ignore`, "POST");
    assert.equal(ignore.status, 200);
    assert.equal(env.store.getMonitorHit(uncertainB.hit.id)?.status, "confirmed");
    assert.equal(env.store.getMonitorHit(uncertainB.hit.id)?.forwarded, false);

    // 通知事件目录包含 monitor_hit
    const state = await callApi(env.agent, "/state");
    const catalog = state.data.notifyCatalog as Array<{ id: string; throttled: boolean }>;
    const monitorEvent = catalog.find((item) => item.id === "monitor_hit");
    assert.ok(monitorEvent);
    assert.equal(monitorEvent?.throttled, true);

    // 删除监控级联删除命中
    const deleted = await callApi(env.agent, `/monitors/${monitorId}`, "DELETE");
    assert.equal(deleted.status, 200);
    assert.equal(env.store.listMonitorHits(monitorId, 100).length, 0);
  } finally {
    env.dispose();
  }
});

test("监控 API：来源解析为私聊时拒绝创建", async () => {
  const env = setup();
  try {
    const original = env.fake.client.getEntity;
    env.fake.client.getEntity = async () =>
      ({ className: "User", id: 42, username: "someone", bot: false, accessHash: 1n }) as never;
    const response = await callApi(env.agent, "/monitors", "POST", {
      ...baseMonitorBody,
      source: { kind: "channel", id: "@someone", username: "someone" },
    });
    assert.equal(response.status, 400);
    assert.match(String(response.data.error), /频道或群组/);
    env.fake.client.getEntity = original;
  } finally {
    env.dispose();
  }
});

test("监控 API：解析失败不回退落库；创建与改来源均返回 400", async () => {
  const env = setup();
  try {
    const original = env.fake.client.getEntity;
    env.fake.client.getEntity = async () => {
      throw new Error("Disconnected from dc 5");
    };
    const failedCreate = await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(failedCreate.status, 400, JSON.stringify(failedCreate.data));
    assert.match(String(failedCreate.data.error), /无法解析/);
    assert.equal(env.store.countMonitors(), 0);

    env.fake.client.getEntity = original;
    const created = await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200);
    const before = env.store.getMonitor(1)!;
    env.fake.client.getEntity = async () => {
      throw new Error("Disconnected from dc 5");
    };
    const failedPatch = await callApi(env.agent, "/monitors/1", "PATCH", {
      source: { kind: "channel", id: "@other_channel", username: "other_channel" },
    });
    assert.equal(failedPatch.status, 400, JSON.stringify(failedPatch.data));
    assert.match(String(failedPatch.data.error), /无法解析/);
    assert.deepEqual(env.store.getMonitor(1)?.source, before.source);
  } finally {
    env.dispose();
  }
});

test("监控 API：未登录创建丢弃客户端 accessHash，登录后首次轮询校验来源失败自动停用", async () => {
  const env = setup();
  try {
    env.store.deleteKv("account:session");
    const created = await callApi(env.agent, "/monitors", "POST", {
      ...baseMonitorBody,
      source: { kind: "channel", id: "@someone", username: "someone", accessHash: "client-only-hash" },
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const id = (created.data.monitor as { id: number }).id;
    const stored = env.store.getMonitor(id)!;
    assert.equal(stored.source.accessHash, undefined, "未登录创建也不能落库客户端 accessHash");
    assert.equal(JSON.stringify(stored.source).includes("client-only-hash"), false);

    env.store.setKv("account:session", "sess");
    const original = env.fake.client.getEntity;
    env.fake.client.getEntity = async () =>
      ({ className: "User", id: 42, username: "someone", bot: false, accessHash: 1n }) as never;
    const run = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal(run.status, 200, JSON.stringify(run.data));
    assert.equal(env.store.getMonitor(id)?.enabled, false);
    assert.equal(env.store.getMonitor(id)?.baselinePending, true);
    assert.equal(env.fake.historyCalls.length, 0);
    assert.equal(env.fake.forwards.length, 0);
    assert.ok(env.store.listLogs({ query: "自动停用" }).some((log) => log.source === "monitor"));
    env.fake.client.getEntity = original;
  } finally {
    env.dispose();
  }
});

test("监控 API：未登录用 @username 创建，登录后按规范数字 id 复核数字 controlChat 并停用", async () => {
  const env = setup();
  try {
    env.store.deleteKv("account:session");
    env.store.saveSettings({ controlChat: "-1001001" });
    const created = await callApi(env.agent, "/monitors", "POST", {
      ...baseMonitorBody,
      source: { kind: "channel", id: "@some_channel", username: "some_channel" },
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const id = (created.data.monitor as { id: number }).id;

    env.store.setKv("account:session", "sess");
    env.fake.history.push({ id: 1, message: "优惠 秘密", out: false });
    const run = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal(run.status, 200, JSON.stringify(run.data));
    assert.equal(env.store.getMonitor(id)?.enabled, false);
    assert.equal(env.fake.historyCalls.length, 0, "解析出数字 id 命中控制会话后不能读取历史");
    assert.equal(env.fake.forwards.length, 0);
  } finally {
    env.dispose();
  }
});

test("监控 API：同身份 PATCH 保留服务端规范 id，用户名别名不能绕过数字 controlChat", async () => {
  const env = setup();
  try {
    const created = await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200);
    assert.equal(env.store.getMonitor(1)?.source.id, "-1001001");
    env.store.saveSettings({ controlChat: "-1001001" });
    const patched = await callApi(env.agent, "/monitors/1", "PATCH", {
      source: { kind: "channel", id: "@some_channel", username: "some_channel" },
    });
    assert.equal(patched.status, 400, JSON.stringify(patched.data));
    assert.match(String(patched.data.error), /控制会话/);
    assert.equal(env.store.getMonitor(1)?.source.id, "-1001001");
    assert.equal(env.store.getMonitor(1)?.source.accessHash, "777");
  } finally {
    env.dispose();
  }
});

test("监控试运行：编辑私有频道沿用服务端 accessHash，来源未改动可省略 source", async () => {
  const env = setup();
  try {
    const created = await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200);
    const id = (created.data.monitor as { id: number }).id;
    assert.equal(env.store.getMonitor(id)?.source.accessHash, "777");
    env.fake.history.push({ id: 100, message: "优惠 私有频道", out: false });

    const original = env.fake.client.getEntity;
    env.fake.client.getEntity = async (ref: unknown) => {
      const hasHash =
        Boolean(ref) &&
        typeof ref === "object" &&
        (ref as { accessHash?: unknown }).accessHash !== undefined &&
        (ref as { accessHash?: unknown }).accessHash !== null;
      if (!hasHash) throw new Error("Could not find the input entity for peer");
      return {
        className: "Channel",
        id: 1001,
        title: "示例频道",
        username: "some_channel",
        accessHash: 777n,
        broadcast: true,
      } as never;
    };
    const redactedSource = { kind: "channel", id: "@some_channel", username: "some_channel" };
    const basePreview = {
      include: ["优惠"],
      exclude: [],
      matchMode: "any",
      useRegex: false,
    };
    const previewWithRedactedSource = await callApi(env.agent, "/monitors/test", "POST", {
      monitorId: id,
      source: redactedSource,
      ...basePreview,
    });
    assert.equal(previewWithRedactedSource.status, 200, JSON.stringify(previewWithRedactedSource.data));
    assert.equal(previewWithRedactedSource.data.checked, 1);
    assert.equal(previewWithRedactedSource.data.matched, 1);

    const previewWithoutSource = await callApi(env.agent, "/monitors/test", "POST", {
      monitorId: id,
      ...basePreview,
    });
    assert.equal(previewWithoutSource.status, 200, JSON.stringify(previewWithoutSource.data));
    assert.equal(previewWithoutSource.data.matched, 1);

    const previewWithoutMonitor = await callApi(env.agent, "/monitors/test", "POST", {
      source: redactedSource,
      ...basePreview,
    });
    assert.equal(previewWithoutMonitor.status, 400, "缺少服务端 accessHash 的私有频道解析应失败");
    env.fake.client.getEntity = original;
  } finally {
    env.dispose();
  }
});

test("监控调度：tick 到期会执行监控并复用连接，退避期间不重复执行", async () => {
  const env = setup();
  try {
    env.store.saveSettings({ triggerEnabled: false, notifyEvents: [], notifyOnFailure: false, timezone: 8 });
    const created = await callApi(env.agent, "/monitors", "POST", {
      ...baseMonitorBody,
      pollMinutes: 1,
    });
    assert.equal(created.status, 200);
    const id = (created.data.monitor as { id: number }).id;
    // 手动把监控变为到期并清除基线（走 tick）
    env.fake.history.push({ id: 50, message: "优惠 旧消息", out: false });
    env.store.updateMonitor(
      id,
      { baselinePending: false, lastMessageId: 50, nextPollAt: Date.now() - 1000, backoffUntil: null },
      Date.now(),
    );
    env.fake.history.push({ id: 51, message: "优惠 新消息", out: false });
    const tick = await callApi(env.agent, "/tick", "POST");
    assert.equal(tick.status, 200);
    assert.equal(env.fake.forwards.filter((item) => item.messageId === 51).length, 1);
    const fresh = env.store.getMonitor(id)!;
    assert.equal(fresh.lastMessageId, 51);
    assert.ok((fresh.nextPollAt ?? 0) > Date.now());
  } finally {
    env.dispose();
  }
});

test("监控停用/重新启用：FloodWait 遗留 pending 转为未转发终态，不再自动补发", async () => {
  const env = setup();
  try {
    const created = await callApi(env.agent, "/monitors", "POST", { ...baseMonitorBody, dailyCap: 50 });
    assert.equal(created.status, 200);
    const id = (created.data.monitor as { id: number }).id;
    const baseline = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal((baseline.data.result as { baseline: boolean }).baseline, true);

    env.fake.history.push({ id: 1, message: "优惠 会触发限流", out: false });
    env.fake.setForwardError({ errorMessage: "FLOOD", message: "Please wait 30 seconds.", seconds: 30 });
    const flooded = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal(flooded.status, 200, JSON.stringify(flooded.data));
    assert.equal((flooded.data.result as { flooded: boolean }).flooded, true);
    const pendingHit = env.store.getMonitorHitBySource(id, 1);
    assert.equal(pendingHit?.status, "pending");
    assert.equal(env.fake.forwards.filter((item) => item.messageId === 1).length, 1);
    assert.ok((env.store.getMonitorCooldownUntil() ?? 0) > Date.now());
    env.store.clearMonitorCooldown();

    const disabled = await callApi(env.agent, `/monitors/${id}`, "PATCH", { enabled: false });
    assert.equal(disabled.status, 200);
    const finalized = env.store.getMonitorHit(pendingHit!.id)!;
    assert.equal(finalized.status, "confirmed");
    assert.equal(finalized.forwarded, false);
    assert.equal(env.store.listPendingMonitorHits(id, 10).length, 0);

    const enabled = await callApi(env.agent, `/monitors/${id}`, "PATCH", { enabled: true });
    assert.equal(enabled.status, 200);
    assert.equal(env.store.listPendingMonitorHits(id, 10).length, 0);
    const rebaseline = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal((rebaseline.data.result as { baseline: boolean }).baseline, true);

    env.fake.setForwardError(null);
    env.fake.history.push({ id: 2, message: "优惠 新消息", out: false });
    const run = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal(run.status, 200, JSON.stringify(run.data));
    assert.equal(env.fake.forwards.filter((item) => item.messageId === 1).length, 1, "旧 pending 不能再次自动转发");
    assert.equal(env.fake.forwards.filter((item) => item.messageId === 2).length, 1);
  } finally {
    env.dispose();
  }
});

test("监控回环复查：解析后数字 id 与 @username 统一校验，修改控制会话自动停用", async () => {
  const numericControl = setup();
  try {
    numericControl.store.saveSettings({ controlChat: "-1001001" });
    const response = await callApi(numericControl.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(response.status, 400);
    assert.match(String(response.data.error), /控制会话/);
  } finally {
    numericControl.dispose();
  }

  const usernameControl = setup();
  try {
    usernameControl.store.saveSettings({ controlChat: "@some_channel" });
    const response = await callApi(usernameControl.agent, "/monitors", "POST", {
      ...baseMonitorBody,
      source: { kind: "channel", id: "-1001001" },
    });
    assert.equal(response.status, 400);
    assert.match(String(response.data.error), /控制会话/);
  } finally {
    usernameControl.dispose();
  }

  const changed = setup();
  try {
    const created = await callApi(changed.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200);
    assert.equal((created.data.monitor as { enabled: boolean }).enabled, true);
    const saved = await callApi(changed.agent, "/settings", "POST", { controlChat: "@some_channel" });
    assert.equal(saved.status, 200);
    const monitor = changed.store.getMonitor(1)!;
    assert.equal(monitor.enabled, false);
    assert.equal(monitor.baselinePending, true);
    assert.equal(monitor.nextPollAt, null);
    assert.ok(changed.store.listLogs({ query: "自动停用" }).some((log) => log.source === "monitor"));
  } finally {
    changed.dispose();
  }
});

test("监控手动转发：共享每日上限原子校验，FloodWait 冷却期间手动执行返回 429", async () => {
  const env = setup();
  try {
    const created = await callApi(env.agent, "/monitors", "POST", { ...baseMonitorBody, dailyCap: 1 });
    assert.equal(created.status, 200);
    const id = (created.data.monitor as { id: number }).id;
    const monitor = env.store.getMonitor(id)!;
    const now = Date.now();
    const first = env.store.insertMonitorHit({
      monitorId: id,
      sourceMsgId: 10,
      source: monitor.source,
      matched: "[]",
      excerpt: "优惠",
      at: now,
    });
    assert.equal(env.store.claimMonitorForward(first.hit.id, id, 1, now, 8), true);
    env.store.markMonitorHitConfirmed(first.hit.id, 1);
    const second = env.store.insertMonitorHit({
      monitorId: id,
      sourceMsgId: 11,
      source: monitor.source,
      matched: "[]",
      excerpt: "优惠",
      at: now,
    });
    env.store.markMonitorHitUncertain(second.hit.id);
    const forwardsBefore = env.fake.forwards.length;
    const blocked = await callApi(env.agent, `/monitors/${id}/hits/${second.hit.id}/forward`, "POST");
    assert.equal(blocked.status, 200, JSON.stringify(blocked.data));
    assert.equal(blocked.data.ok, false);
    assert.equal((blocked.data.result as { limitReached?: boolean }).limitReached, true);
    assert.equal(env.fake.forwards.length, forwardsBefore);
    assert.equal(env.store.getMonitorHit(second.hit.id)?.status, "uncertain");

    env.store.setMonitorCooldown(Date.now() + 60_000);
    const run = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal(run.status, 429);
    assert.match(String(run.data.error), /冷却/);
    const manual = await callApi(env.agent, `/monitors/${id}/hits/${second.hit.id}/forward`, "POST");
    assert.equal(manual.status, 429);
  } finally {
    env.dispose();
  }
});

test("监控自身消息生产路径：识别到的自身消息写入来源维度登记，后续 out=false 也不再命中", async () => {
  const env = setup();
  try {
    const created = await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200);
    const id = (created.data.monitor as { id: number }).id;
    const baseline = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal((baseline.data.result as { baseline: boolean }).baseline, true);

    env.fake.history.push({ id: 1, message: "优惠 自己发的", out: true });
    const first = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal(first.status, 200);
    assert.equal((first.data.result as { hits: number }).hits, 0);
    assert.equal(env.fake.forwards.length, 0);
    const ownRaw = env.store.getKv("monitor:own:123456789:some_channel");
    assert.ok(ownRaw && ownRaw.includes("1"), `own=${ownRaw}`);

    env.fake.history[0] = { id: 1, message: "优惠 自己发的", out: false };
    env.store.updateMonitor(id, { lastMessageId: 0 }, Date.now());
    const second = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal(second.status, 200);
    assert.equal((second.data.result as { hits: number }).hits, 0);
    assert.equal(env.fake.forwards.length, 0, "已登记自身消息不再命中");
  } finally {
    env.dispose();
  }
});

test("监控来源修改与启停组合 PATCH：两种顺序都递增代次，B 的 #1 不被旧命中去重", async () => {
  const disabledThenMove = setup();
  try {
    const created = await callApi(disabledThenMove.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200);
    const id = (created.data.monitor as { id: number }).id;
    await callApi(disabledThenMove.agent, `/monitors/${id}/run`, "POST");
    disabledThenMove.fake.history.push({ id: 1, message: "优惠 A", out: false });
    const firstHit = await callApi(disabledThenMove.agent, `/monitors/${id}/run`, "POST");
    assert.equal((firstHit.data.result as { hits: number }).hits, 1);
    const disabled = await callApi(disabledThenMove.agent, `/monitors/${id}`, "PATCH", { enabled: false });
    assert.equal(disabled.status, 200);
    assert.equal(disabledThenMove.store.getMonitor(id)?.generation, 1);

    // 停用状态 A → 同次 PATCH 改来源 B 并启用
    const combined = await callApi(disabledThenMove.agent, `/monitors/${id}`, "PATCH", {
      source: { kind: "channel", id: "@other_channel", username: "other_channel" },
      enabled: true,
    });
    assert.equal(combined.status, 200, JSON.stringify(combined.data));
    const moved = disabledThenMove.store.getMonitor(id)!;
    assert.equal(moved.generation, 2);
    assert.equal(moved.enabled, true);
    assert.equal(moved.baselinePending, true);
    assert.equal(moved.lastMessageId, null);
    assert.equal(typeof moved.nextPollAt, "number");

    disabledThenMove.fake.history.length = 0;
    const rebaseline = await callApi(disabledThenMove.agent, `/monitors/${id}/run`, "POST");
    assert.equal((rebaseline.data.result as { baseline: boolean }).baseline, true);
    disabledThenMove.fake.history.push({ id: 1, message: "优惠 B", out: false });
    const secondHit = await callApi(disabledThenMove.agent, `/monitors/${id}/run`, "POST");
    assert.equal(secondHit.status, 200, JSON.stringify(secondHit.data));
    assert.equal((secondHit.data.result as { hits: number }).hits, 1);
    assert.equal(disabledThenMove.store.listMonitorHits(id, 10).length, 2);
  } finally {
    disabledThenMove.dispose();
  }

  const moveThenDisable = setup();
  try {
    const created = await callApi(moveThenDisable.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200);
    const id = (created.data.monitor as { id: number }).id;
    await callApi(moveThenDisable.agent, `/monitors/${id}/run`, "POST");
    moveThenDisable.fake.history.push({ id: 1, message: "优惠 A", out: false });
    await callApi(moveThenDisable.agent, `/monitors/${id}/run`, "POST");
    assert.equal(moveThenDisable.store.getMonitor(id)?.generation, 1);

    // 启用状态 A → 同次 PATCH 改来源 B 并停用
    const combined = await callApi(moveThenDisable.agent, `/monitors/${id}`, "PATCH", {
      source: { kind: "channel", id: "@other_channel", username: "other_channel" },
      enabled: false,
    });
    assert.equal(combined.status, 200, JSON.stringify(combined.data));
    const moved = moveThenDisable.store.getMonitor(id)!;
    assert.equal(moved.generation, 2);
    assert.equal(moved.enabled, false);
    assert.equal(moved.baselinePending, true);
    assert.equal(moved.nextPollAt, null);

    const enabled = await callApi(moveThenDisable.agent, `/monitors/${id}`, "PATCH", { enabled: true });
    assert.equal(enabled.status, 200);
    assert.equal(moveThenDisable.store.getMonitor(id)?.generation, 2, "仅重新启用不再次递增代次");
    moveThenDisable.fake.history.length = 0;
    await callApi(moveThenDisable.agent, `/monitors/${id}/run`, "POST");
    moveThenDisable.fake.history.push({ id: 1, message: "优惠 B", out: false });
    const secondHit = await callApi(moveThenDisable.agent, `/monitors/${id}/run`, "POST");
    assert.equal(secondHit.status, 200, JSON.stringify(secondHit.data));
    assert.equal((secondHit.data.result as { hits: number }).hits, 1);
    assert.equal(moveThenDisable.store.listMonitorHits(id, 10).length, 2);
  } finally {
    moveThenDisable.dispose();
  }
});

test("监控自动补发：改来源 B 后控制会话改回旧来源 A，旧 pending 快照命中被禁止自动转发", async () => {
  const env = setup();
  try {
    const created = await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200);
    const id = (created.data.monitor as { id: number }).id;
    await callApi(env.agent, `/monitors/${id}/run`, "POST");
    env.fake.history.push({ id: 1, message: "优惠 A", out: false });
    env.fake.setForwardError({ errorMessage: "FLOOD", message: "Please wait 30 seconds.", seconds: 30 });
    const flooded = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal((flooded.data.result as { flooded: boolean }).flooded, true);
    const pendingHit = env.store.getMonitorHitBySource(id, 1)!;
    assert.equal(pendingHit.status, "pending");
    assert.equal(pendingHit.source?.username, "some_channel");
    env.store.clearMonitorCooldown();
    env.fake.setForwardError(null);

    const moved = await callApi(env.agent, `/monitors/${id}`, "PATCH", {
      source: { kind: "channel", id: "@other_channel", username: "other_channel" },
    });
    assert.equal(moved.status, 200);
    assert.equal(env.store.getMonitor(id)?.generation, 2);
    env.fake.history.length = 0;
    const baseline = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal((baseline.data.result as { baseline: boolean }).baseline, true);
    assert.equal(env.store.getMonitor(id)?.enabled, true);

    // 控制会话改为旧来源 A：当前来源 B 不冲突，但旧 pending 快照 A 与控制会话冲突
    const settingsSaved = await callApi(env.agent, "/settings", "POST", { controlChat: "@some_channel" });
    assert.equal(settingsSaved.status, 200);
    assert.equal(env.store.getMonitor(id)?.enabled, true, "当前来源 B 与控制会话 A 不冲突");
    const attemptsBefore = env.fake.forwards.filter((item) => item.messageId === 1).length;
    const run = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal(run.status, 200, JSON.stringify(run.data));
    assert.equal((run.data.result as { forwarded: number }).forwarded, 0);
    assert.equal(env.fake.forwards.filter((item) => item.messageId === 1).length, attemptsBefore);
    const blockedHit = env.store.getMonitorHit(pendingHit.id)!;
    assert.equal(blockedHit.status, "uncertain", "冲突的旧 pending 转 uncertain 不自动重试");
    assert.equal(env.store.listPendingMonitorHits(id, 10).length, 0);
    assert.ok(
      env.store.listLogs({ query: "回环校验失败" }).some((log) => log.source === "monitor" && log.level === "warn"),
    );
  } finally {
    env.dispose();
  }
});

test("监控冷却过期清理：清除当前账号命名空间键且不影响其他账号；旧全局键迁移读取", async () => {
  const env = setup();
  try {
    env.store.setKv("monitor:cooldownUntil:999", String(Date.now() + 60_000));
    env.store.setMonitorCooldown(Date.now() - 1000);
    assert.ok(env.store.getKv("monitor:cooldownUntil:123456789"));
    await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(env.store.getKv("monitor:cooldownUntil:123456789"), null, "过期冷却应在调度时清理");
    assert.ok(env.store.getKv("monitor:cooldownUntil:999"), "其他账号冷却不受影响");

    const future = Date.now() + 120_000;
    env.store.setKv("monitor:cooldownUntil", String(future));
    assert.equal(env.store.getMonitorCooldownUntil(), future);
    assert.equal(env.store.getKv("monitor:cooldownUntil"), null);
    assert.equal(env.store.getKv("monitor:cooldownUntil:123456789"), String(future));
  } finally {
    env.dispose();
  }
});

test("监控来源修改递增代次：切到空频道后同消息 id 正常命中", async () => {
  const env = setup();
  try {
    const created = await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200);
    const id = (created.data.monitor as { id: number }).id;
    const baseline = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal((baseline.data.result as { baseline: boolean }).baseline, true);

    env.fake.history.push({ id: 1, message: "优惠 来自 A", out: false });
    const first = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal((first.data.result as { hits: number }).hits, 1);
    assert.equal(env.store.getMonitor(id)?.generation, 1);

    const patched = await callApi(env.agent, `/monitors/${id}`, "PATCH", {
      source: { kind: "channel", id: "@other_channel", username: "other_channel" },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.data));
    const changed = env.store.getMonitor(id)!;
    assert.equal(changed.generation, 2);
    assert.equal(changed.baselinePending, true);
    assert.equal(changed.lastMessageId, null);

    // 新频道 B 为空：建立基线
    env.fake.history.length = 0;
    const rebaseline = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal((rebaseline.data.result as { baseline: boolean }).baseline, true);
    assert.equal(env.store.getMonitor(id)?.lastMessageId, 0);

    env.fake.history.push({ id: 1, message: "优惠 来自 B", out: false });
    const second = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal(second.status, 200, JSON.stringify(second.data));
    assert.equal((second.data.result as { hits: number }).hits, 1);
    assert.equal((second.data.result as { forwarded: number }).forwarded, 1);
    const hits = env.store.listMonitorHits(id, 10);
    assert.equal(hits.length, 2);
    assert.deepEqual(hits.map((hit) => hit.generation).sort(), [1, 2]);
    assert.deepEqual(hits.map((hit) => hit.source?.username).sort(), ["other_channel", "some_channel"]);
  } finally {
    env.dispose();
  }
});

test("监控手动转发：控制会话变化停用后，仍按命中来源快照与当前配置重新校验并返回 409", async () => {
  const env = setup();
  try {
    const created = await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200);
    const id = (created.data.monitor as { id: number }).id;
    const monitor = env.store.getMonitor(id)!;
    const hit = env.store.insertMonitorHit({
      monitorId: id,
      sourceMsgId: 30,
      generation: monitor.generation,
      source: monitor.source,
      matched: JSON.stringify(["优惠"]),
      excerpt: "优惠 待核对",
      at: Date.now(),
    });
    env.store.markMonitorHitUncertain(hit.hit.id);
    const settingsSaved = await callApi(env.agent, "/settings", "POST", { controlChat: "@some_channel" });
    assert.equal(settingsSaved.status, 200);
    assert.equal(env.store.getMonitor(id)?.enabled, false);
    const forwardsBefore = env.fake.forwards.length;
    const blocked = await callApi(env.agent, `/monitors/${id}/hits/${hit.hit.id}/forward`, "POST");
    assert.equal(blocked.status, 409);
    assert.match(String(blocked.data.error), /控制会话/);
    assert.equal(env.fake.forwards.length, forwardsBefore);
    assert.equal(env.store.getMonitorHit(hit.hit.id)?.status, "uncertain");
  } finally {
    env.dispose();
  }
});

test("监控试运行：账号级 FloodWait 冷却期间返回 429 + Retry-After", async () => {
  const env = setup();
  try {
    env.store.setMonitorCooldown(Date.now() + 60_000);
    const response = await callApi(env.agent, "/monitors/test", "POST", {
      source: { kind: "channel", id: "@some_channel", username: "some_channel" },
      include: ["优惠"],
      exclude: [],
      matchMode: "any",
      useRegex: false,
    });
    assert.equal(response.status, 429);
    assert.match(String(response.data.error), /冷却/);
    assert.ok(Number(response.headers.get("retry-after")) > 0);
    env.store.clearMonitorCooldown();
    const allowed = await callApi(env.agent, "/monitors/test", "POST", {
      source: { kind: "channel", id: "@some_channel", username: "some_channel" },
      include: ["优惠"],
      exclude: [],
      matchMode: "any",
      useRegex: false,
    });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.data));
  } finally {
    env.dispose();
  }
});

test("监控账号隔离：自身消息登记与冷却按账号命名空间保存，切换账号不串，登出清理", async () => {
  const env = setup();
  try {
    const created = await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    assert.equal(created.status, 200);
    const id = (created.data.monitor as { id: number }).id;
    await callApi(env.agent, `/monitors/${id}/run`, "POST");
    env.fake.history.push({ id: 1, message: "优惠 自己", out: true });
    await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.ok(env.store.getKv("monitor:own:123456789:some_channel"));
    env.store.setMonitorCooldown(Date.now() + 60_000);
    assert.ok((env.store.getMonitorCooldownUntil() ?? 0) > Date.now());
    assert.ok(env.store.getKv("monitor:cooldownUntil:123456789"));

    // 切换账号：冷却与已登记自身消息都不继承
    env.store.setJson("account:me", { id: "999888777", username: "other_me", firstName: "另一个账号" });
    assert.equal(env.store.getMonitorCooldownUntil(), null);
    env.fake.history[0] = { id: 1, message: "优惠 自己", out: false };
    env.store.updateMonitor(id, { lastMessageId: 0 }, Date.now());
    const switched = await callApi(env.agent, `/monitors/${id}/run`, "POST");
    assert.equal(switched.status, 200, JSON.stringify(switched.data));
    assert.equal((switched.data.result as { hits: number }).hits, 1, "新账号不继承旧账号的自身消息登记");

    // 切回原账号并登出：清理该账号的冷却与自身消息登记
    env.store.setJson("account:me", { id: "123456789", username: "me_user", firstName: "测试账号" });
    env.store.setMonitorCooldown(Date.now() + 60_000);
    assert.ok(env.store.getKv("monitor:cooldownUntil:123456789"));
    assert.ok(env.store.getKv("monitor:own:123456789:some_channel"));
    env.store.deleteKv("account:session");
    const loggedOut = await callApi(env.agent, "/account/logout", "POST");
    assert.equal(loggedOut.status, 200);
    assert.equal(env.store.getKv("monitor:cooldownUntil:123456789"), null);
    assert.equal(env.store.getKv("monitor:own:123456789:some_channel"), null);
  } finally {
    env.dispose();
  }
});

test("监控自身消息登记回收：删除或改走最后一个引用该来源的监控时清理", async () => {
  const env = setup();
  try {
    const first = await callApi(env.agent, "/monitors", "POST", baseMonitorBody);
    const second = await callApi(env.agent, "/monitors", "POST", { ...baseMonitorBody, name: "第二个" });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    const ownKey = "monitor:own:123456789:some_channel";
    env.store.setKv(ownKey, "[[1,1]]");

    const firstId = (first.data.monitor as { id: number }).id;
    const secondId = (second.data.monitor as { id: number }).id;
    const movedOne = await callApi(env.agent, `/monitors/${firstId}`, "PATCH", {
      source: { kind: "channel", id: "@other_channel", username: "other_channel" },
    });
    assert.equal(movedOne.status, 200);
    assert.ok(env.store.getKv(ownKey), "还有另一个监控引用该来源时保留登记");
    const movedTwo = await callApi(env.agent, `/monitors/${secondId}`, "PATCH", {
      source: { kind: "channel", id: "@other_channel", username: "other_channel" },
    });
    assert.equal(movedTwo.status, 200);
    assert.equal(env.store.getKv(ownKey), null, "改走最后一个引用该来源的监控后回收登记");

    const third = await callApi(env.agent, "/monitors", "POST", {
      ...baseMonitorBody,
      name: "第三个",
      source: { kind: "channel", id: "@dest_channel", username: "dest_channel" },
    });
    assert.equal(third.status, 200);
    const destKey = "monitor:own:123456789:dest_channel";
    env.store.setKv(destKey, "[[2,2]]");
    const thirdId = (third.data.monitor as { id: number }).id;
    const deleted = await callApi(env.agent, `/monitors/${thirdId}`, "DELETE");
    assert.equal(deleted.status, 200);
    assert.equal(env.store.getKv(destKey), null, "删除最后一个引用该来源的监控后回收登记");
  } finally {
    env.dispose();
  }
});
