/** 入站 Webhook 网关：token / HMAC 鉴权、模板渲染、限流、幂等去重、退避与脱敏 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "./harness.ts";
import {
  HOOK_CONTENT_DEDUPE_MS,
  HOOK_GLOBAL_RATE_PER_DAY,
  HOOK_TEXT_MAX,
  TICK_BUDGET_MS,
  TICK_OTHER_WORK_RESERVE_MS,
  bumpChannelRate,
  bumpGlobalRate,
  bumpInvalidAuthRate,
  checkChannelRateLimit,
  checkGlobalRateLimit,
  checkInvalidAuthRate,
  chooseAlarmTarget,
  contentDedupeSince,
  decideHookIdempotency,
  evaluateHookRateLimits,
  extractHookToken,
  generateHookChannelId,
  generateHookToken,
  hashHookToken,
  hookContentHash,
  hookQueueDeadline,
  hookQueueText,
  hookRetryDelayMs,
  hookTimestampMs,
  isContentDuplicate,
  isHookRetryableError,
  isHookTimestampFresh,
  mergeHookTargetPatch,
  normalizeChannelRate,
  normalizeHookChannelCreate,
  normalizeHookChannelPatch,
  normalizeHookTarget,
  parseHookPayload,
  parseIdempotencyKey,
  publicHookChannel,
  renderHookTemplate,
  serializeHookQueuePayload,
  shouldBlockWorkersDevHost,
  signHookBody,
  truncateHookText,
  verifyHookSignature,
  verifyHookToken,
  type HookChannelRecord,
} from "../backend/gateway.ts";
import { localDayStart } from "../backend/schedule/time.ts";

const TZ = 8;
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);

test("token：生成随机 token，只存 SHA-256 哈希并常量时间校验", async () => {
  const token = generateHookToken();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(generateHookToken(), token);
  const hash = await hashHookToken(token);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.notEqual(hash, token);
  assert.equal(await hashHookToken(token), hash);
  assert.equal(await verifyHookToken(token, hash), true);
  assert.equal(await verifyHookToken(`${token}x`, hash), false);
  assert.equal(await verifyHookToken("", hash), false);
  assert.equal(await verifyHookToken(token, "0".repeat(64)), false);
});

test("channel id：ch_ 前缀且每次不同", () => {
  const a = generateHookChannelId();
  const b = generateHookChannelId();
  assert.match(a, /^ch_[0-9a-f]{16}$/);
  assert.notEqual(a, b);
});

test("token 提取：兼容 Authorization Bearer 与 X-Hook-Token", () => {
  assert.equal(extractHookToken({ authorization: "Bearer abc.def-123" }), "abc.def-123");
  assert.equal(extractHookToken({ authorization: "bearer abc" }), "abc");
  assert.equal(extractHookToken({ authorization: "Basic abc" }), "");
  assert.equal(extractHookToken({ xHookToken: " xyz " }), "xyz");
  assert.equal(extractHookToken({ authorization: "Bearer from-auth", xHookToken: "other" }), "from-auth");
  assert.equal(extractHookToken({}), "");
});

test("HMAC：时间戳 + 幂等键 + 原始字节参与签名，校验 sha256= 前缀与 ±5 分钟窗口", async () => {
  const secret = "hook-secret-123";
  const timestamp = String(NOW);
  const idem = "idem-abc";
  const body = JSON.stringify({ title: "构建失败", body: "示例" });
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}\n${idem}\n${body}`)
    .digest("hex");
  assert.equal(await signHookBody(secret, body, timestamp, idem), expected);
  assert.equal(await verifyHookSignature(secret, body, `sha256=${expected}`, timestamp, idem), true);
  assert.equal(await verifyHookSignature(secret, body, `SHA256=${expected}`, timestamp, idem), true);
  // 时间戳或幂等键变化都会让签名失效
  assert.equal(await verifyHookSignature(secret, body, `sha256=${expected}`, timestamp, "other-idem"), false);
  assert.equal(await verifyHookSignature(secret, body, `sha256=${expected}`, String(NOW + 1), idem), false);
  assert.equal(await verifyHookSignature(secret, `${body} `, `sha256=${expected}`, timestamp, idem), false);
  assert.equal(await verifyHookSignature("wrong", body, `sha256=${expected}`, timestamp, idem), false);
  assert.equal(await verifyHookSignature(secret, body, expected, timestamp, idem), false);
  assert.equal(await verifyHookSignature(secret, body, null, timestamp, idem), false);

  // 原始字节参与签名（不被 UTF-8 解码重编码）
  const raw = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0xff, 0x00, 0x7d]);
  const rawExpected = createHmac("sha256", secret)
    .update(`${timestamp}\n${idem}\n`)
    .update(raw)
    .digest("hex");
  assert.equal(await signHookBody(secret, raw, timestamp, idem), rawExpected);
  assert.equal(await verifyHookSignature(secret, raw, `sha256=${rawExpected}`, timestamp, idem), true);

  assert.equal(hookTimestampMs(String(NOW)), NOW);
  assert.equal(hookTimestampMs(String(Math.floor(NOW / 1000))), Math.floor(NOW / 1000) * 1000);
  assert.equal(hookTimestampMs("abc"), null);
  assert.equal(isHookTimestampFresh(String(NOW), NOW + 5 * 60_000), true);
  assert.equal(isHookTimestampFresh(String(NOW), NOW + 5 * 60_000 + 1), false);
  assert.equal(isHookTimestampFresh(String(NOW), NOW - 5 * 60_000 - 1), false);
  assert.equal(isHookTimestampFresh(null, NOW), false);
});

test("请求体解析：JSON / text/plain / 非法输入", () => {
  const json = parseHookPayload(
    JSON.stringify({ title: "构建失败", body: "main 分支 CI 红了", url: "https://example.com" }),
    "application/json; charset=utf-8",
  );
  assert.equal(json.ok, true);
  if (json.ok) {
    assert.deepEqual(json.payload, {
      title: "构建失败",
      body: "main 分支 CI 红了",
      url: "https://example.com",
    });
  }

  const plain = parseHookPayload("纯文本通知", "text/plain; charset=utf-8");
  assert.equal(plain.ok, true);
  if (plain.ok) assert.deepEqual(plain.payload, { title: "", body: "纯文本通知", url: "" });

  assert.equal(parseHookPayload("{bad", "application/json").ok, false);
  assert.equal(parseHookPayload("[]", "application/json").ok, false);
  assert.equal(parseHookPayload(JSON.stringify({ title: 1 }), "application/json").ok, false);
  assert.equal(parseHookPayload("<xml/>", "application/xml").ok, false);
  const emptyJson = parseHookPayload("{}", "application/json");
  assert.equal(emptyJson.ok, true);
  if (emptyJson.ok) assert.deepEqual(emptyJson.payload, { title: "", body: "", url: "" });
});

test("模板渲染：占位符替换、缺省正文、纯文本不解析 HTML", () => {
  const payload = { title: "构建失败", body: "<b>main</b> 红了", url: "https://example.com/a?x=$&" };
  assert.equal(renderHookTemplate("🚨 {{title}}\n{{body}}", payload), "🚨 构建失败\n<b>main</b> 红了");
  assert.equal(renderHookTemplate("{{ title }} | {{ url }}", payload), "构建失败 | https://example.com/a?x=$&");
  assert.equal(renderHookTemplate("", payload), "<b>main</b> 红了");
  assert.equal(renderHookTemplate("   ", payload), "<b>main</b> 红了");
  assert.equal(renderHookTemplate("前缀 {{missing}} 后缀", payload), "前缀 {{missing}} 后缀");
  assert.equal(renderHookTemplate("{{url}}", { title: "", body: "", url: "" }), "");
});

test("内容截断：渲染后不超过 4000 字符并标注截断", () => {
  const long = "a".repeat(HOOK_TEXT_MAX + 500);
  const out = renderHookTemplate("{{body}}", { title: "", body: long, url: "" });
  assert.equal(out.length, HOOK_TEXT_MAX);
  assert.match(out, /已截断/);
  assert.equal(truncateHookText("短文本"), "短文本");
  assert.equal(truncateHookText("b".repeat(HOOK_TEXT_MAX)), "b".repeat(HOOK_TEXT_MAX));
});

test("幂等去重：幂等键长度 ≤128、同键不同内容冲突、同内容 60 秒窗口", async () => {
  assert.deepEqual(parseIdempotencyKey("  key-1 "), { ok: true, key: "key-1" });
  assert.deepEqual(parseIdempotencyKey(""), { ok: true, key: null });
  assert.deepEqual(parseIdempotencyKey(null), { ok: true, key: null });
  assert.equal(parseIdempotencyKey("k".repeat(128)).ok, true);
  assert.equal(parseIdempotencyKey("k".repeat(129)).ok, false);

  const payload = { title: "标题", body: "正文", url: "" };
  const hashA = await hookContentHash(payload);
  const hashB = await hookContentHash({ ...payload, body: "另一条" });
  assert.equal(hashA, await hookContentHash({ ...payload }));
  assert.notEqual(hashA, hashB);

  assert.equal(decideHookIdempotency(null, hashA), null);
  assert.equal(decideHookIdempotency({ id: 1, contentHash: hashA }, hashA), "duplicate");
  assert.equal(decideHookIdempotency({ id: 1, contentHash: hashA }, hashB), "conflict");

  assert.equal(isContentDuplicate(NOW - 30_000, NOW), true);
  assert.equal(isContentDuplicate(NOW - 59_999, NOW), true);
  assert.equal(isContentDuplicate(NOW - HOOK_CONTENT_DEDUPE_MS, NOW), false);
  assert.equal(contentDedupeSince(NOW), NOW - HOOK_CONTENT_DEDUPE_MS);
});

test("重试退避：1 / 5 / 15 分钟，最多 3 次，之后标失败", () => {
  assert.equal(hookRetryDelayMs(1), 60_000);
  assert.equal(hookRetryDelayMs(2), 300_000);
  assert.equal(hookRetryDelayMs(3), 900_000);
  assert.equal(hookRetryDelayMs(4), null);
  assert.equal(hookRetryDelayMs(0), null);
  assert.equal(hookRetryDelayMs(-1), null);
});

test("限流：单通道分钟/天窗口与跨窗口归零", () => {
  const start = NOW + 15_000;
  const initial = normalizeChannelRate(null, start, TZ);
  assert.equal(initial.minuteCount, 0);
  assert.equal(initial.dayCount, 0);

  let state: unknown = null;
  state = bumpChannelRate(state, start, TZ);
  assert.equal(checkChannelRateLimit({ state, ratePerMinute: 2, ratePerDay: 10, now: start, timezone: TZ }).allowed, true);
  state = bumpChannelRate(state, start + 1_000, TZ);
  const minuteLimited = checkChannelRateLimit({
    state,
    ratePerMinute: 2,
    ratePerDay: 10,
    now: start + 2_000,
    timezone: TZ,
  });
  assert.equal(minuteLimited.allowed, false);
  if (!minuteLimited.allowed) {
    assert.equal(minuteLimited.retryAfterSeconds, Math.ceil((60_000 - (start % 60_000)) / 1000) - 2);
  }

  // 下一分钟窗口计数归零，但当天计数保留
  const nextMinute = start + 60_000 - (start % 60_000);
  const resetState = normalizeChannelRate(state, nextMinute, TZ);
  assert.equal(resetState.minuteCount, 0);
  assert.equal(resetState.dayCount, 2);
  const afterMinute = checkChannelRateLimit({
    state: resetState,
    ratePerMinute: 2,
    ratePerDay: 10,
    now: nextMinute,
    timezone: TZ,
  });
  assert.equal(afterMinute.allowed, true);

  // 当天额度用完后拒绝，并给出到次日零点的等待秒数
  const dayExhausted = bumpChannelRate({ ...resetState, dayCount: 9 }, nextMinute, TZ);
  const dayLimited = checkChannelRateLimit({
    state: dayExhausted,
    ratePerMinute: 100,
    ratePerDay: 10,
    now: nextMinute,
    timezone: TZ,
  });
  assert.equal(dayLimited.allowed, false);
  if (!dayLimited.allowed) {
    const dayStart = localDayStart(nextMinute, TZ);
    assert.equal(dayLimited.retryAfterSeconds, Math.ceil((dayStart + 86_400_000 - nextMinute) / 1000));
  }

  // 次日归零
  const nextDay = localDayStart(nextMinute, TZ) + 86_400_000 + 1_000;
  assert.equal(normalizeChannelRate(dayExhausted, nextDay, TZ).dayCount, 0);
});

test("限流：全局每天 500 与组合判定取最长等待", () => {
  let global: unknown = null;
  for (let i = 0; i < HOOK_GLOBAL_RATE_PER_DAY; i += 1) {
    global = bumpGlobalRate(global, NOW, TZ);
  }
  const denied = checkGlobalRateLimit({ state: global, limit: HOOK_GLOBAL_RATE_PER_DAY, now: NOW, timezone: TZ });
  assert.equal(denied.allowed, false);

  const channelLimited = {
    minuteBucket: Math.floor(NOW / 60_000),
    minuteCount: 10,
    dayStart: localDayStart(NOW, TZ),
    dayCount: 5,
  };
  const combined = evaluateHookRateLimits({
    channelRate: channelLimited,
    globalRate: global,
    ratePerMinute: 10,
    ratePerDay: 100,
    now: NOW,
    timezone: TZ,
  });
  assert.equal(combined.allowed, false);
  if (!combined.allowed) {
    assert.ok(combined.retryAfterSeconds > 60);
  }

  // 窗口切到次日：通道与全局都恢复
  const tomorrow = localDayStart(NOW, TZ) + 86_400_000 + 5_000;
  const fresh = evaluateHookRateLimits({
    channelRate: channelLimited,
    globalRate: global,
    ratePerMinute: 10,
    ratePerDay: 100,
    now: tomorrow,
    timezone: TZ,
  });
  assert.equal(fresh.allowed, true);
});

test("通道输出脱敏：token 哈希、HMAC 密钥、accessHash 都不回传", () => {
  const record: HookChannelRecord = {
    id: "ch_abc123",
    name: "CI 报警",
    target: {
      kind: "channel",
      id: "-1001234567890",
      title: "运维群",
      username: "example_group",
      accessHash: "secret-access-hash",
    },
    threadId: 12,
    template: "{{title}}",
    enabled: true,
    ratePerMinute: 10,
    ratePerDay: 200,
    tokenHash: "f".repeat(64),
    hmacSecret: "hmac-secret",
    createdAt: 1000,
    lastUsedAt: 2000,
  };
  const publicView = publicHookChannel(record);
  assert.equal(publicView.target.accessHash, undefined);
  assert.equal(publicView.target.title, "运维群");
  assert.equal(publicView.threadId, 12);
  assert.equal(publicView.hmacSecretConfigured, true);
  const serialized = JSON.stringify(publicView);
  assert.equal(serialized.includes("accessHash"), false);
  assert.equal(serialized.includes("secret-access-hash"), false);
  assert.equal(serialized.includes("tokenHash"), false);
  assert.equal(serialized.includes('"hmacSecret"'), false);
  assert.equal(serialized.includes("f".repeat(64)), false);
  assert.equal(serialized.includes("hmac-secret"), false);
});

test("无效鉴权按来源 IP 限速：30 次/分钟，跨分钟归零", () => {
  const ip = "198.51.100.7";
  let state: unknown = null;
  for (let i = 0; i < 30; i += 1) {
    state = bumpInvalidAuthRate(state, ip, NOW);
  }
  const blocked = checkInvalidAuthRate(state, ip, 30, NOW);
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) assert.ok(blocked.retryAfterSeconds >= 1 && blocked.retryAfterSeconds <= 60);
  assert.equal(checkInvalidAuthRate(state, "198.51.100.8", 30, NOW).allowed, true);
  const nextMinute = (Math.floor(NOW / 60_000) + 1) * 60_000;
  assert.equal(checkInvalidAuthRate(state, ip, 30, nextMinute).allowed, true);
  assert.equal(Object.keys(bumpInvalidAuthRate(state, ip, nextMinute)).length, 1);
});

test("tick 预算：有其他工作时队列给任务/轮询预留时间", () => {
  const deadline = NOW + TICK_BUDGET_MS;
  assert.equal(hookQueueDeadline(deadline, false), deadline);
  assert.equal(hookQueueDeadline(deadline, true), deadline - TICK_OTHER_WORK_RESERVE_MS);
  assert.ok(TICK_OTHER_WORK_RESERVE_MS < TICK_BUDGET_MS);
});

test("alarm 调度：任务 1 秒后到期时连续入队，不把已有更早 alarm 后移", () => {
  const now = NOW;
  const taskAlarm = now + 1_000;
  // 连续入队只提前不延后
  for (let i = 0; i < 10; i += 1) {
    const decision = chooseAlarmTarget({
      now: now + i,
      candidates: [now], // 队列到期候选（新候选最小提前量 now + 5s）
      existingAlarm: taskAlarm,
    });
    assert.equal(decision.action, "keep");
    assert.equal(decision.at, taskAlarm);
  }
  // 已有更晚 alarm 时，新候选可以提前
  const earlier = chooseAlarmTarget({ now, candidates: [now], existingAlarm: now + 60_000 });
  assert.deepEqual(earlier, { action: "set", at: now + 5_000 });
  // 已有过期 alarm 时替换为最早候选
  const expired = chooseAlarmTarget({ now, candidates: [now], existingAlarm: now - 10 });
  assert.deepEqual(expired, { action: "set", at: now + 5_000 });
  // 没有候选但已有 future alarm：保留，不删除
  assert.deepEqual(chooseAlarmTarget({ now, candidates: [], existingAlarm: taskAlarm }), {
    action: "keep",
    at: taskAlarm,
  });
  // 没有候选也没有 future alarm：删除
  assert.deepEqual(chooseAlarmTarget({ now, candidates: [], existingAlarm: null }), {
    action: "delete",
    at: null,
  });
  // 没有候选且已有过期 alarm：删除
  assert.deepEqual(chooseAlarmTarget({ now, candidates: [], existingAlarm: now - 10 }), {
    action: "delete",
    at: null,
  });
});

test("PATCH 目标合并：身份不变保留服务端 accessHash，身份变化丢弃旧隐藏字段", () => {
  const current = {
    kind: "channel" as const,
    id: "-1001234567890",
    title: "运维群",
    username: "example_group",
    accessHash: "server-hash",
    peerKind: "group" as const,
  };
  const same = mergeHookTargetPatch(current, { kind: "user", id: "-1001234567890", username: "example_group", title: "新名字" });
  assert.equal(same.accessHash, "server-hash");
  assert.equal(same.peerKind, "group");
  assert.equal(same.kind, "channel");
  assert.equal(same.title, "新名字");
  assert.equal(same.id, "-1001234567890");

  // 客户端不能覆盖服务端隐藏 accessHash
  const spoofed = mergeHookTargetPatch(current, {
    kind: "channel",
    id: "-1001234567890",
    username: "example_group",
    accessHash: "client-hash",
  });
  assert.equal(spoofed.accessHash, "server-hash");

  const changed = mergeHookTargetPatch(current, { kind: "channel", id: "-1009999999999", username: "other_group" });
  assert.equal(changed.accessHash, undefined);
  assert.equal(changed.id, "-1009999999999");
});

test("通道输入规范化：默认值、裁剪与写入白名单", () => {
  const created = normalizeHookChannelCreate({
    name: "  ",
    target: { kind: "chat", id: "-100123", accessHash: "hash", threadId: 9 },
    template: "{{body}}",
    ratePerMinute: 999,
    ratePerDay: 0,
    hmacSecret: " s3cret ",
  });
  assert.equal(created.ok, true);
  if (created.ok) {
    assert.equal(created.value.name, "未命名通道");
    assert.equal(created.value.ratePerMinute, 60);
    assert.equal(created.value.ratePerDay, 1);
    assert.equal(created.value.hmacSecret, "s3cret");
    assert.equal(created.value.threadId, null);
    assert.equal(created.value.target.threadId, 9);
  }
  assert.equal(normalizeHookChannelCreate({ target: { id: "" } }).ok, false);
  assert.equal(normalizeHookChannelCreate(null).ok, false);
  assert.equal(normalizeHookTarget({ username: "@example_bot" })?.username, "example_bot");
  assert.equal(normalizeHookTarget({ id: "", username: "" }), null);

  const patched = normalizeHookChannelPatch({
    enabled: false,
    name: "新名字",
    token_hash: "hacked",
    hmac_secret: "hacked",
    tokenHash: "hacked",
    hmacSecret: "hacked",
  });
  assert.equal(patched.ok, true);
  if (patched.ok) {
    assert.equal(patched.value.enabled, false);
    assert.equal(patched.value.name, "新名字");
    assert.equal("hmacSecret" in patched.value, false);
    assert.equal("tokenHash" in patched.value, false);
    assert.equal("hmacSecret" in patched.value, false);
  }
  assert.equal(normalizeHookChannelPatch({ hmacSecret: "x", hmac_secret: "y", token_hash: "z" }).ok, false);
  assert.equal(normalizeHookChannelPatch({}).ok, false);
});

test("通道输入类型校验：非字符串 / 非布尔 / 非法数字一律拒绝", () => {
  const base = {
    name: "告警",
    target: { kind: "channel", id: "-100123", username: "example_group" },
    template: "{{body}}",
    enabled: true,
    ratePerMinute: 10,
    ratePerDay: 200,
  };
  for (const bad of [
    { ...base, name: {} },
    { ...base, name: 123 },
    { ...base, template: {} },
    { ...base, template: null },
    { ...base, hmacSecret: { secret: true } },
    { ...base, enabled: "false" },
    { ...base, threadId: "12" },
    { ...base, ratePerMinute: "10" },
    { ...base, ratePerDay: {} },
    { ...base, target: { ...base.target, id: {} } },
    { ...base, target: { ...base.target, username: 123 } },
    { ...base, target: { ...base.target, title: [] } },
    { ...base, target: { ...base.target, accessHash: {} } },
    { ...base, target: { ...base.target, threadId: "9" } },
    { ...base, target: { ...base.target, kind: "group" } },
    { ...base, target: { ...base.target, peerKind: "robot" } },
  ]) {
    assert.equal(normalizeHookChannelCreate(bad).ok, false, `应拒绝：${JSON.stringify(bad)}`);
  }
  assert.equal(normalizeHookChannelPatch({ name: {} }).ok, false);
  assert.equal(normalizeHookChannelPatch({ template: 1 }).ok, false);
  assert.equal(normalizeHookChannelPatch({ enabled: "false" }).ok, false);
  assert.equal(normalizeHookChannelPatch({ threadId: "9" }).ok, false);
  assert.equal(normalizeHookChannelPatch({ target: { id: {} } }).ok, false);
  assert.equal(normalizeHookChannelPatch({ ratePerMinute: {} }).ok, false);
  const ok = normalizeHookChannelPatch({ enabled: false, threadId: null });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.value.enabled, false);
    assert.equal(ok.value.threadId, null);
  }
});

test("队列可重试错误分类：连接 / 会话 / 鉴权可重试，业务错误不混入", () => {
  const deps = {
    isConnectionError: (error: unknown) => /disconnect|timed out/i.test(String((error as Error)?.message ?? "")),
    errorMessage: (error: unknown) => String((error as Error)?.message ?? ""),
  };
  for (const message of [
    "Disconnected from dc 2",
    "还没登录 Telegram",
    "还没配置 apiId / apiHash",
    "AUTH_KEY_UNREGISTERED",
    "SESSION_REVOKED",
    "USER_DEACTIVATED",
  ]) {
    assert.equal(isHookRetryableError(new Error(message), deps), true, message);
  }
  for (const message of ["PEER_ID_INVALID", "通道目标不能为空", "FLOOD_WAIT_20"]) {
    assert.equal(isHookRetryableError(new Error(message), deps), false, message);
  }
});

test("队列 payload 往返与 workers.dev 域名限制", () => {
  const payload = serializeHookQueuePayload("消息内容");
  assert.equal(hookQueueText(payload), "消息内容");
  assert.equal(hookQueueText("not-json"), "");

  assert.equal(shouldBlockWorkersDevHost("app.example.workers.dev", "/api/hook/ch_123"), false);
  assert.equal(shouldBlockWorkersDevHost("app.example.workers.dev", "/api/hook/"), true);
  assert.equal(shouldBlockWorkersDevHost("app.example.workers.dev", "/api/hook/a/b"), true);
  assert.equal(shouldBlockWorkersDevHost("app.example.workers.dev", "/api/hook/ch_123/"), true);
  assert.equal(shouldBlockWorkersDevHost("app.example.workers.dev", "/api/hooks"), true);
  assert.equal(shouldBlockWorkersDevHost("app.example.workers.dev", "/api/version"), true);
  assert.equal(shouldBlockWorkersDevHost("app.example.workers.dev", "/api/state"), true);
  assert.equal(shouldBlockWorkersDevHost("app.example.workers.dev", "/"), true);
  assert.equal(shouldBlockWorkersDevHost("example.workers.dev", "/api/hook/ch_x"), false);
  assert.equal(shouldBlockWorkersDevHost("bot.example.com", "/api/state"), false);
  assert.equal(shouldBlockWorkersDevHost("bot.example.com", "/"), false);
});
