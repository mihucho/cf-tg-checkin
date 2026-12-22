/**
 * 任务模板库：schema 校验、变量替换、脱敏导出、旧版迁移、导入预览/确认、上限与版本比较。
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "./harness.ts";
import { Store } from "../backend/db.ts";
import { TgAgent } from "../backend/agent.ts";
import { BUILD } from "../backend/version.ts";
import { normalizeTaskInput } from "../backend/task.ts";
import { executeTask } from "../backend/telegram/executor.ts";
import {
  MAX_TEMPLATE_IMPORT_BYTES,
  compactJsonByteSize,
} from "../frontend/src/features/templates/importSize.ts";
import {
  MAX_USER_TEMPLATES,
  RESERVED_TEMPLATE_IDS,
  TEMPLATE_SCHEMA,
  TEMPLATES_MIGRATED_KEY,
  applyTemplate,
  commitTemplateImport,
  findBuiltinTemplate,
  legacySettingsTemplates,
  listBuiltinTemplates,
  migrateLegacyTemplates,
  packageOf,
  previewTemplateImport,
  saveTemplatePackage,
  scrubTemplateText,
  syncLegacySettingsTemplates,
  templateFromTask,
  validateTemplatePackage,
  type TaskTemplatePackage,
} from "../backend/templates.ts";
import type { Task, TaskInput } from "../backend/types.ts";

const CURRENT = "0.27.0";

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

function makeStore(): { storage: MemorySqlStorage; store: Store } {
  const storage = new MemorySqlStorage();
  return { storage, store: new Store(storage as never) };
}

function basePackage(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: TEMPLATE_SCHEMA,
    id: "test-template",
    name: "测试模板",
    description: "测试用模板",
    author: "example",
    version: "1.0.0",
    minAppVersion: "0.24.0",
    category: "签到",
    tags: ["测试"],
    variables: [{ key: "time", label: "签到时间", default: "09:30" }],
    task: {
      name: "测试任务",
      targetHint: "@example_bot",
      schedule: { kind: "daily", time: "{{time}}" },
      steps: [{ type: "text", text: "签到" }],
      successKeywords: ["签到成功"],
    },
    ...over,
  };
}

function validateRaw(raw: unknown, currentVersion = CURRENT) {
  return validateTemplatePackage(raw, { currentVersion });
}

function assertInvalid(raw: unknown, pattern: RegExp, currentVersion = CURRENT) {
  const result = validateRaw(raw, currentVersion);
  assert.equal(result.ok, false, `应当被拒绝：${JSON.stringify(raw).slice(0, 120)}`);
  if (!result.ok) assert.match(result.error, pattern, `错误原因不符：${result.error}`);
}

/* ------------------------------ 内置目录 ------------------------------ */

test("内置模板目录：10–20 个、唯一 ID、全部通过 schema/变量/正则/DSL 往返校验", () => {
  const templates = listBuiltinTemplates({ currentVersion: CURRENT });
  assert.ok(templates.length >= 10 && templates.length <= 20, `数量 ${templates.length}`);
  assert.equal(new Set(templates.map((item) => item.id)).size, templates.length, "内置模板 ID 有重复");
  const expectedMinVersions: Record<string, string> = {
    "generic-daily-checkin": "0.24.0",
    "two-level-menu-checkin": "0.24.0",
    "random-greeting": "0.24.0",
    "group-checkin": "0.24.0",
    "number-keypad-checkin": "0.24.0",
    "start-only-checkin": "0.24.0",
    "interval-reminder": "0.24.0",
    "once-event-checkin": "0.24.0",
    "score-record": "0.25.0",
    "balance-record": "0.25.0",
    "level-record": "0.25.0",
    "ladder-menu-checkin": "0.26.0",
    "branch-already-checked": "0.26.0",
    "multi-button-reward": "0.26.0",
    "retry-smart-checkin": "0.26.0",
    "branch-follow-checkin": "0.26.0",
    "button-branch-reward": "0.26.0",
  };
  for (const template of templates) {
    assert.equal(template.source, "builtin");
    assert.equal(template.author, "example");
    const usesBranchOrRetry =
      template.task.steps.some((step) => step.type === "branch") || Boolean(template.task.retryPolicy);
    const usesExtract = Boolean(template.task.extractRules?.length);
    const capabilityFloor = usesBranchOrRetry ? "0.26.0" : usesExtract ? "0.25.0" : "0.24.0";
    assert.equal(
      template.minAppVersion,
      expectedMinVersions[template.id] ?? capabilityFloor,
      `${template.id} 的 minAppVersion 与能力/发布版本不一致`,
    );
    assert.ok(template.minAppVersion >= capabilityFloor, `${template.id} minAppVersion 低于实际能力所需 ${capabilityFloor}`);
    const result = validateRaw(packageOf(template));
    assert.equal(result.ok, true, `${template.id} 校验失败：${result.ok ? "" : result.error}`);
    assert.ok(!/accessHash|13800138000|"phone"|apiHash|token/i.test(JSON.stringify(template)), `${template.id} 含敏感信息`);
    const applied = applyTemplate(template, { currentVersion: CURRENT });
    assert.equal(applied.ok, true, `${template.id} 套用失败：${applied.ok ? "" : applied.error}`);
  }
  const categories = new Set(templates.map((item) => item.category));
  assert.ok(categories.size >= 3, "分类过少");
  assert.equal(expectedMinVersions["generic-daily-checkin"], "0.24.0");
});

test("模板 ID：拒绝静态路由保留名，生成/迁移时自动避开", () => {
  for (const id of RESERVED_TEMPLATE_IDS) {
    assertInvalid(basePackage({ id }), /保留名称/);
  }
  const used = new Set<string>();
  assertInvalid(basePackage({ id: "catalog" }), /保留名称/);
  const { store } = makeStore();
  store.saveSettings({
    triggerPrefix: "tg",
    templates: [{ id: "catalog", name: "旧保留名", command: "tg 09:30 @a_bot 签到" }],
  });
  assert.equal(migrateLegacyTemplates(store, { currentVersion: CURRENT, now: 1 }), 1);
  const migrated = store.listTemplates()[0];
  assert.ok(migrated);
  assert.notEqual(migrated?.id, "catalog");
  assert.ok(!used.has(migrated!.id));
  assert.equal(validateRaw(packageOf(migrated!)).ok, true);
  const task = makeTask();
  const generated = templateFromTask(task, { id: "from-task", currentVersion: CURRENT, now: 1234 });
  assert.equal(generated.ok, true, generated.ok ? "" : generated.error);
  if (generated.ok) assert.notEqual(generated.template.id, "from-task");
});

test("模板校验：占位符保留在模板里，不被默认值固化", () => {
  const result = validateRaw(basePackage());
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.template.task.schedule.time, "{{time}}");
  }
});

/* ------------------------------ 变量替换 / 套用 ------------------------------ */

test("套用模板：使用默认值、覆盖变量、缺少变量报错、变量类型校验", () => {
  const builtin = findBuiltinTemplate("generic-daily-checkin", { currentVersion: CURRENT });
  assert.ok(builtin);
  const fromDefaults = applyTemplate(builtin!, { currentVersion: CURRENT });
  assert.equal(fromDefaults.ok, true);
  if (fromDefaults.ok) {
    assert.equal(fromDefaults.variables.time, "09:30");
    assert.equal(fromDefaults.task.schedule.time, "09:30");
    assert.equal(fromDefaults.task.steps[0].text, "签到");
    assert.equal(fromDefaults.task.target.username, "example_bot");
    assert.equal(fromDefaults.targetHint, "@example_bot");
  }
  const overridden = applyTemplate(builtin!, {
    currentVersion: CURRENT,
    variables: { time: "10:15", message: "打卡" },
  });
  assert.equal(overridden.ok, true);
  if (overridden.ok) {
    assert.equal(overridden.task.schedule.time, "10:15");
    assert.equal(overridden.task.steps[0].text, "打卡");
  }
  const wrongType = applyTemplate(builtin!, { currentVersion: CURRENT, variables: { time: 930 } });
  assert.equal(wrongType.ok, false);
  if (!wrongType.ok) assert.match(wrongType.error, /必须是文本/);
});

test("套用模板：没有默认值的变量必须填写；变量值里嵌套占位符被拒", () => {
  const result = validateRaw(
    basePackage({
      variables: [
        { key: "time", label: "签到时间" },
        { key: "message", label: "发送内容", default: "签到" },
      ],
    }),
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const missing = applyTemplate(result.template, { currentVersion: CURRENT });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.error, /缺少模板变量：time/);
  const ok = applyTemplate(result.template, { currentVersion: CURRENT, variables: { time: "08:00" } });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.task.schedule.time, "08:00");
  const blank = applyTemplate(result.template, { currentVersion: CURRENT, variables: { time: "   " } });
  assert.equal(blank.ok, false);
  if (!blank.ok) assert.match(blank.error, /缺少模板变量：time/);
  const blankEmpty = applyTemplate(result.template, { currentVersion: CURRENT, variables: { time: "" } });
  assert.equal(blankEmpty.ok, false);
  if (!blankEmpty.ok) assert.match(blankEmpty.error, /缺少模板变量：time/);
  // 有默认值的变量留空时回落默认值
  const defaultBlank = applyTemplate(result.template, {
    currentVersion: CURRENT,
    variables: { time: "08:00", message: "  " },
  });
  assert.equal(defaultBlank.ok, true);
  if (defaultBlank.ok) assert.equal(defaultBlank.task.steps[0].text, "签到");
  const nested = applyTemplate(result.template, {
    currentVersion: CURRENT,
    variables: { time: "{{message}}" },
  });
  assert.equal(nested.ok, false);
  if (!nested.ok) assert.match(nested.error, /未替换/);
});

test("模板校验：缺省变量样例按字段上下文（目标 @example_bot / 时间 09:30），不按标签猜", () => {
  const plainTask = { ...(basePackage().task as Record<string, unknown>), schedule: { kind: "daily", time: "09:30" } };
  const chat = validateRaw(
    basePackage({
      variables: [{ key: "chat", label: "群组" }],
      task: { ...plainTask, targetHint: "{{chat}}" },
    }),
  );
  assert.equal(chat.ok, true, chat.ok ? "" : chat.error);
  if (chat.ok) {
    assert.equal(chat.template.task.targetHint, "{{chat}}");
    const applied = applyTemplate(chat.template, { currentVersion: CURRENT, variables: { chat: "@my_bot" } });
    assert.equal(applied.ok, true);
    if (applied.ok) assert.equal(applied.task.target.username, "my_bot");
  }
  const when = validateRaw(
    basePackage({
      variables: [{ key: "when", label: "执行" }],
      task: { ...plainTask, schedule: { kind: "daily", time: "{{when}}" } },
    }),
  );
  assert.equal(when.ok, true, when.ok ? "" : when.error);
  if (when.ok) {
    assert.equal(when.template.task.schedule.time, "{{when}}");
    const applied = applyTemplate(when.template, { currentVersion: CURRENT, variables: { when: "08:00" } });
    assert.equal(applied.ok, true);
    if (applied.ok) assert.equal(applied.task.schedule.time, "08:00");
  }
  const prefixed = validateRaw(
    basePackage({
      variables: [{ key: "chat", label: "群组" }],
      task: { ...plainTask, targetHint: "@{{chat}}" },
    }),
  );
  assert.equal(prefixed.ok, true, prefixed.ok ? "" : prefixed.error);
  if (prefixed.ok) {
    const applied = applyTemplate(prefixed.template, { currentVersion: CURRENT, variables: { chat: "my_bot" } });
    assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
    if (applied.ok) assert.equal(applied.task.target.username, "my_bot");
  }
  // @{{chat}} + 裸用户名默认值：校验与套用都得到 @my_bot
  const prefixedDefault = validateRaw(
    basePackage({
      variables: [{ key: "chat", label: "群组", default: "my_bot" }],
      task: { ...plainTask, targetHint: "@{{chat}}" },
    }),
  );
  assert.equal(prefixedDefault.ok, true, prefixedDefault.ok ? "" : prefixedDefault.error);
  if (prefixedDefault.ok) {
    const applied = applyTemplate(prefixedDefault.template, { currentVersion: CURRENT });
    assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
    if (applied.ok) assert.equal(applied.task.target.username, "my_bot");
  }
  // 默认值自带 @ 与模板 @ 叠加会变成 @@：校验阶段就拒绝，与套用一致
  assertInvalid(
    basePackage({
      variables: [{ key: "chat", label: "群组", default: "@my_bot" }],
      task: { ...plainTask, targetHint: "@{{chat}}" },
    }),
    /只允许 @username/,
  );
  // 静态 @@literal 不再被特判通过
  assertInvalid(
    basePackage({
      variables: [],
      task: { ...plainTask, targetHint: "@@literal" },
    }),
    /只允许 @username/,
  );
  // 不带 @ 前缀时默认值可以自带 @
  const barePlaceholderWithAtDefault = validateRaw(
    basePackage({
      variables: [{ key: "chat", label: "群组", default: "@my_bot" }],
      task: { ...plainTask, targetHint: "{{chat}}" },
    }),
  );
  assert.equal(barePlaceholderWithAtDefault.ok, true, barePlaceholderWithAtDefault.ok ? "" : barePlaceholderWithAtDefault.error);
  if (barePlaceholderWithAtDefault.ok) {
    const applied = applyTemplate(barePlaceholderWithAtDefault.template, { currentVersion: CURRENT });
    assert.equal(applied.ok, true);
    if (applied.ok) assert.equal(applied.task.target.username, "my_bot");
  }
});

test("模板目标提示：只允许 @username 或留空，拒绝数字目标 ID", () => {
  const numericTask = (basePackage().task as Record<string, unknown>) || {};
  const plainTask = { ...numericTask, schedule: { kind: "daily", time: "09:30" } };
  assertInvalid(
    basePackage({ task: { ...plainTask, targetHint: "123456789" } }),
    /只允许 @username/,
  );
  assertInvalid(
    basePackage({ task: { ...plainTask, targetHint: "-1001234567890" } }),
    /只允许 @username/,
  );
  assertInvalid(
    basePackage({ task: { ...plainTask, targetHint: "@123456789" } }),
    /只允许 @username/,
  );
  assertInvalid(
    basePackage({ variables: [{ key: "target", label: "目标", default: "123456789" }], task: { ...plainTask, targetHint: "{{target}}" } }),
    /只允许 @username/,
  );
  const withVariable = validateRaw(
    basePackage({
      variables: [{ key: "target", label: "目标" }],
      task: { ...plainTask, targetHint: "{{target}}" },
    }),
  );
  assert.equal(withVariable.ok, true, withVariable.ok ? "" : withVariable.error);
  if (withVariable.ok) {
    const bad = applyTemplate(withVariable.template, { currentVersion: CURRENT, variables: { target: "123456789" } });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.match(bad.error, /只允许 @username/);
    const okApply = applyTemplate(withVariable.template, { currentVersion: CURRENT, variables: { target: "@example_bot" } });
    assert.equal(okApply.ok, true);
  }
});

test("模板校验：哨兵不冲突，任务里字面的固定哨兵文本不会被误还原", () => {
  const task = basePackage().task as Record<string, unknown>;
  const result = validateRaw(
    basePackage({
      task: {
        ...task,
        steps: [{ type: "text", text: "__TPLVAR_time__ {{time}}" }],
      },
    }),
  );
  assert.equal(result.ok, true, result.ok ? "" : result.error);
  if (!result.ok) return;
  assert.equal(result.template.task.steps[0].text, "__TPLVAR_time__ {{time}}");
  const applied = applyTemplate(result.template, { currentVersion: CURRENT, variables: { time: "08:15" } });
  assert.equal(applied.ok, true);
  if (applied.ok) assert.equal(applied.task.steps[0].text, "__TPLVAR_time__ 08:15");
});

test("模板校验：哨兵不截断字段上限（500 字符步骤 / 80 字符任务名边界）", () => {
  const plainTask = { ...(basePackage().task as Record<string, unknown>), schedule: { kind: "daily", time: "09:30" } };
  const stepText = "a".repeat(495) + "{{x}}";
  const taskName = "n".repeat(75) + "{{x}}";
  assert.equal(stepText.length, 500);
  assert.equal(taskName.length, 80);
  const result = validateRaw(
    basePackage({
      variables: [{ key: "x", label: "值", default: "甲" }],
      task: {
        ...plainTask,
        name: taskName,
        steps: [{ type: "text", text: stepText }],
      },
    }),
  );
  assert.equal(result.ok, true, result.ok ? "" : result.error);
  if (!result.ok) return;
  assert.equal(result.template.task.steps[0].text, stepText);
  assert.equal(result.template.task.name, taskName);
  const applied = applyTemplate(result.template, { currentVersion: CURRENT });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  if (applied.ok) {
    assert.equal(applied.task.steps[0].text, "a".repeat(495) + "甲");
    // 任务名套用后可能被长度上限裁剪（原始 80 字符 + 值长度），但模板里完整保留占位符
    assert.ok(applied.task.name.startsWith("n".repeat(75)));
  }
});

test("模板校验：普通字段原样保留 ({{x}}) 括号，仅 pattern 字段去掉临时捕获组括号", () => {
  const plainTask = { ...(basePackage().task as Record<string, unknown>), schedule: { kind: "daily", time: "09:30" } };
  const result = validateRaw(
    basePackage({
      variables: [{ key: "x", label: "值", default: "甲" }],
      task: {
        ...plainTask,
        name: "({{x}})",
        steps: [{ type: "text", text: "发送 ({{x}})" }],
      },
    }),
  );
  assert.equal(result.ok, true, result.ok ? "" : result.error);
  if (!result.ok) return;
  assert.equal(result.template.task.name, "({{x}})");
  assert.equal(result.template.task.steps[0].text, "发送 ({{x}})");
  const applied = applyTemplate(result.template, { currentVersion: CURRENT });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  if (applied.ok) {
    assert.equal(applied.task.name, "(甲)");
    assert.equal(applied.task.steps[0].text, "发送 (甲)");
  }

  // pattern 字段：占位符自带括号时保留原有括号，不重复删；捕获组临时括号被还原
  const patternResult = validateRaw(
    basePackage({
      variables: [{ key: "pat", label: "正则", default: "([\\d,]+)" }],
      task: {
        ...plainTask,
        extractRules: [
          { name: "积分", kind: "number", pattern: "积分[：:]\\s*({{pat}})" },
          { name: "数字", kind: "number", pattern: "{{pat}}" },
        ],
      },
    }),
  );
  assert.equal(patternResult.ok, true, patternResult.ok ? "" : patternResult.error);
  if (!patternResult.ok) return;
  assert.equal(patternResult.template.task.extractRules?.[0]?.pattern, "积分[：:]\\s*({{pat}})");
  assert.equal(patternResult.template.task.extractRules?.[1]?.pattern, "{{pat}}");
  const patternApplied = applyTemplate(patternResult.template, { currentVersion: CURRENT });
  assert.equal(patternApplied.ok, true, patternApplied.ok ? "" : patternApplied.error);
  if (patternApplied.ok) {
    assert.equal(patternApplied.task.extractRules?.[0]?.pattern, "积分[：:]\\s*(([\\d,]+))");
    assert.equal(patternApplied.task.extractRules?.[1]?.pattern, "([\\d,]+)");
  }
});

test("模板校验：占位符数量在规范化/裁剪后必须保持一致（步骤/任务名/关键词/目标/schedule.kind）", () => {
  const plainTask = { ...(basePackage().task as Record<string, unknown>), schedule: { kind: "daily", time: "09:30" } };
  const withX = [{ key: "x", label: "值", default: "甲" }];
  assertInvalid(
    basePackage({
      variables: withX,
      task: { ...plainTask, steps: [{ type: "text", text: "a".repeat(500) + "{{x}}" }] },
    }),
    /占位符无法完整保留/,
  );
  assertInvalid(
    basePackage({
      variables: withX,
      task: { ...plainTask, name: "n".repeat(80) + "{{x}}" },
    }),
    /占位符无法完整保留/,
  );
  assertInvalid(
    basePackage({
      variables: withX,
      task: { ...plainTask, successKeywords: ["k".repeat(60) + "{{x}}"] },
    }),
    /占位符无法完整保留/,
  );
  // 目标提示替换后超过用户名上限应被拒绝，不能截断后静默通过
  assertInvalid(
    basePackage({
      variables: [{ key: "x", label: "后缀", default: "b" }],
      task: { ...plainTask, targetHint: "@" + "a".repeat(64) + "{{x}}" },
    }),
    /只允许 @username/,
  );
  // schedule.kind 是枚举字段，占位符必须在字段校验阶段被拒绝
  assertInvalid(
    basePackage({
      variables: [{ key: "kind", label: "类型", default: "daily" }],
      task: { ...plainTask, schedule: { kind: "{{kind}}", time: "09:00" } },
    }),
    /schedule\.kind/,
  );
});

test("模板校验：哨兵使用长度编码，前缀变量名 x / x__ 不互相吞并", () => {
  const plainTask = { ...(basePackage().task as Record<string, unknown>), schedule: { kind: "daily", time: "09:30" } };
  const result = validateRaw(
    basePackage({
      variables: [
        { key: "x", label: "变量 X", default: "甲" },
        { key: "x__", label: "变量 X2", default: "乙" },
      ],
      task: { ...plainTask, steps: [{ type: "text", text: "{{x}} {{x__}}" }] },
    }),
  );
  assert.equal(result.ok, true, result.ok ? "" : result.error);
  if (!result.ok) return;
  assert.equal(result.template.task.steps[0].text, "{{x}} {{x__}}");
  const applied = applyTemplate(result.template, { currentVersion: CURRENT });
  assert.equal(applied.ok, true);
  if (applied.ok) assert.equal(applied.task.steps[0].text, "甲 乙");
});

test("模板校验：任务引用未定义变量被拒", () => {
  const pkg = basePackage();
  (pkg.task as Record<string, unknown>).schedule = { kind: "daily", time: "{{missing}}" };
  assertInvalid(pkg, /未定义的变量：missing/);
});

/* ------------------------------ minAppVersion ------------------------------ */

test("minAppVersion：高于当前版本拒绝导入/套用，等于当前版本可用", () => {
  assertInvalid(basePackage({ minAppVersion: "9.0.0" }), /模板需要应用版本 9\.0\.0/);
  const equal = validateRaw(basePackage({ minAppVersion: CURRENT }));
  assert.equal(equal.ok, true);
  if (equal.ok) {
    const tooOld = applyTemplate(equal.template, { currentVersion: "0.26.0" });
    assert.equal(tooOld.ok, false);
    if (!tooOld.ok) assert.match(tooOld.error, /需要应用版本/);
  }
});

/* ------------------------------ 恶意模板 ------------------------------ */

test("恶意模板：非法字段 / 脚本字段 / 类型错误 / 病态正则 / 超大体积均被拒并说明原因", () => {
  assertInvalid(basePackage({ schema: "cf-tg-checkin/template@2" }), /schema 必须是/);
  assertInvalid(basePackage({ script: "alert(1)" }), /不允许的字段：script/);
  assertInvalid(basePackage({ task: { ...(basePackage().task as object), code: "evil" } }), /不允许的字段：code/);
  assertInvalid(basePackage({ id: "Bad ID!" }), /模板 id 不合法/);
  assertInvalid(basePackage({ tags: "not-array" }), /tags 必须是文本数组/);
  assertInvalid(basePackage({ variables: [{ key: "time", label: "时间", default: 30 }] }), /default/);
  assertInvalid(basePackage({ variables: "nope" }), /variables 必须是数组/);
  assertInvalid(
    basePackage({
      task: {
        name: "x",
        schedule: { kind: "daily", time: "09:00" },
        steps: [{ type: "text", text: "签到", script: "evil" }],
      },
    }),
    /不允许的字段：script/,
  );
  assertInvalid(
    basePackage({
      task: {
        name: "x",
        schedule: { kind: "daily", time: "09:00" },
        steps: "not-array",
      },
    }),
    /steps 必须是数组/,
  );
  assertInvalid(
    basePackage({
      task: {
        name: "x",
        schedule: { kind: "daily", time: "09:00" },
        steps: [{ type: "shell", text: "rm -rf" }],
      },
    }),
    /类型不合法/,
  );
  assertInvalid(
    basePackage({
      task: {
        name: "x",
        schedule: { kind: "daily", time: "09:00" },
        steps: [{ type: "branch", when: { contains: "ok" }, then: { action: "exec" } }],
      },
    }),
    /then\.action/,
  );
  assertInvalid(
    basePackage({
      task: {
        name: "x",
        schedule: { kind: "daily", time: "09:00" },
        steps: [{ type: "text", text: "签到" }],
        retryPolicy: { maxAttempts: 2, backoffMinutes: [5], retryOn: ["timeout"], allowSideEffectRetry: "yes" },
      },
    }),
    /allowSideEffectRetry 必须是布尔值/,
  );
  // 病态提取正则：嵌套量词
  assertInvalid(
    basePackage({
      task: {
        name: "x",
        schedule: { kind: "daily", time: "09:00" },
        steps: [{ type: "text", text: "签到" }],
        extractRules: [{ name: "积分", kind: "number", pattern: "(a+)+" }],
      },
    }),
    /正则|嵌套|不安全|捕获组/,
  );
  // 病态条件正则
  assertInvalid(
    basePackage({
      task: {
        name: "x",
        schedule: { kind: "daily", time: "09:00" },
        steps: [
          {
            type: "branch",
            when: { regex: "(a+)+" },
            then: { action: "stop-ok" },
          },
          { type: "text", text: "签到" },
        ],
      },
    }),
    /正则/,
  );
  // 超大模板（超过 64 KB）
  assertInvalid(
    basePackage({
      task: {
        name: "x",
        schedule: { kind: "daily", time: "09:00" },
        steps: [{ type: "text", text: "a".repeat(70 * 1024) }],
      },
    }),
    /64 KB/,
  );
  assertInvalid(
    basePackage({ task: { name: "x", schedule: { kind: "daily", time: "09:00" }, steps: [{ type: "text", text: "" }] } }),
    /缺少文本内容/,
  );
  assertInvalid(
    basePackage({ task: { name: "x", schedule: { kind: "daily", time: "09:00" }, steps: [{ type: "text", text: "ok" }], group: 3 } }),
    /group 必须是文本/,
  );
});

test("DSL 往返：含危险文本、正则、条件、重试策略的模板可往返", () => {
  const result = validateRaw(
    basePackage({
      task: {
        name: '往返 "测试"',
        targetHint: "@example_bot",
        schedule: { kind: "daily", time: "09:30" },
        steps: [
          { type: "text", text: "9点半" },
          { type: "click", text: "立即签到" },
          {
            type: "branch",
            when: { regex: "^已签到" },
            then: { action: "stop-ok" },
          },
          { type: "random", options: ["早上 好", "午安"] },
        ],
        successKeywords: ["签到 成功", "已签到"],
        retryPolicy: {
          maxAttempts: 3,
          backoffMinutes: [5, 15, 45],
          retryOn: ["timeout", "no-reply", "busy"],
          allowSideEffectRetry: true,
        },
        extractRules: [
          { name: "积分", kind: "number", pattern: "当前积分[：:]\\s*([\\d,]+)", unit: "分" },
          { name: "我的 等级", kind: "text", pattern: "等级[：:]\\s*(\\S+)" },
        ],
      },
    }),
  );
  assert.equal(result.ok, true, result.ok ? "" : result.error);
});

/* ------------------------------ 脱敏导出 ------------------------------ */

function makeTask(): Task {
  const input = normalizeTaskInput({
    name: "示例任务 13800138000",
    enabled: true,
    target: {
      kind: "user",
      id: "123456789",
      username: "example_bot",
      title: "示例机器人",
      accessHash: "secret-access-hash",
      peerKind: "bot",
    },
    threadId: null,
    schedule: { kind: "daily", time: "09:30" },
    steps: [
      {
        type: "text",
        text:
          "签到 联系 13800138000 +86 139-0013-9000 https://example.com/x?token=secret123 token=abc123 " +
          "Authorization: Bearer bearer-secret-123 password: hunter2 api_key=keysecret {\"token\":\"json-secret\"}",
      },
      { type: "click", text: "签到" },
    ],
    successKeywords: ["签到成功"],
    timeoutSeconds: 30,
    stepDelaySeconds: 3,
    deleteAfterSeconds: 0,
    cleanupPrevious: true,
    retryPolicy: { maxAttempts: 3, backoffMinutes: [5, 15, 45], retryOn: ["timeout"], allowSideEffectRetry: false },
    extractRules: [{ id: "r1", name: "积分", kind: "number", pattern: "当前积分[：:]\\s*([\\d,]+)" }],
    group: "日常",
    source: "ui",
  } as TaskInput);
  return {
    ...input,
    id: 7,
    nextRunAt: 1_700_000_000_000,
    lastRunAt: 1_700_000_000_000,
    lastResult: "ok",
    lastMessage: "签到成功",
    lastDetail: "· 步骤1 …",
    createdAt: 1,
    updatedAt: 2,
    // 这些字段模拟旧数据/未知字段，生成模板时绝不能带出
    phone: "+8613800000000",
    token: "secret-token",
    apiHash: "secret-api-hash",
    metrics: [{ value: 123 }],
  } as unknown as Task;
}

test("从任务生成模板：剥离 accessHash、数字 ID、手机号、密钥、日志与运行态字段", () => {
  const task = makeTask();
  const generated = templateFromTask(task, {
    id: "from-example-task",
    name: "示例模板 13800138000",
    now: 1_700_000_000_000,
    currentVersion: CURRENT,
  });
  assert.equal(generated.ok, true, generated.ok ? "" : generated.error);
  if (!generated.ok) return;
  const json = JSON.stringify(generated.template);
  for (const forbidden of [
    "secret-access-hash",
    "accessHash",
    "123456789",
    "13800138000",
    "8613800000000",
    "139-0013-9000",
    "secret123",
    "abc123",
    "bearer-secret-123",
    "hunter2",
    "keysecret",
    "json-secret",
    "secret-token",
    "secret-api-hash",
    "lastDetail",
    "lastMessage",
    "nextRunAt",
    "lastRunAt",
    "metrics",
    "phone",
    "apiHash",
    "createdAt",
    "updatedAt",
  ]) {
    assert.equal(json.includes(forbidden), false, `导出内容不应包含 ${forbidden}`);
  }
  assert.equal(generated.template.task.targetHint, "@example_bot");
  assert.equal(generated.template.task.name, "示例任务 ***");
  assert.ok(generated.template.task.steps?.[0]?.text?.includes("***"));
  assert.equal(generated.template.schema, TEMPLATE_SCHEMA);
  assert.equal(generated.template.minAppVersion, CURRENT);
  // 生成的模板能通过校验并套用
  const applied = applyTemplate(generated.template, { currentVersion: CURRENT });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  if (applied.ok) {
    assert.equal(applied.task.target.username, "example_bot");
    assert.equal(applied.task.steps.length, 2);
    assert.equal(applied.task.extractRules?.length, 1);
    assert.equal(applied.task.retryPolicy?.maxAttempts, 3);
  }
});

test("从任务生成模板：目标只有数字 ID 时省略 ID 并提示手填", () => {
  const task = makeTask();
  const noUsername: Task = {
    ...task,
    target: { kind: "user", id: "-1001234567890", accessHash: "hash-only" },
    targets: undefined,
  };
  const generated = templateFromTask(noUsername, { id: "numeric-target", currentVersion: CURRENT });
  assert.equal(generated.ok, true, generated.ok ? "" : generated.error);
  if (!generated.ok) return;
  assert.equal(generated.template.task.targetHint, undefined);
  assert.equal(JSON.stringify(generated.template).includes("-1001234567890"), false);
  assert.equal(JSON.stringify(generated.template).includes("hash-only"), false);
  assert.ok(generated.warnings.some((item) => item.includes("手动填写目标")));
  assert.ok(generated.warnings.some((item) => item.includes("数字目标 ID")));
});

test("从任务生成模板：话题优先取 target.threadId，套用草稿写入 target.threadId", () => {
  const task = makeTask();
  const withTargetTopic: Task = {
    ...task,
    threadId: 77,
    target: { ...task.target, threadId: 5 },
  };
  const generated = templateFromTask(withTargetTopic, { id: "topic-target", currentVersion: CURRENT });
  assert.equal(generated.ok, true, generated.ok ? "" : generated.error);
  if (!generated.ok) return;
  assert.equal(generated.template.task.threadId, 5);
  const applied = applyTemplate(generated.template, { currentVersion: CURRENT });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  if (applied.ok) {
    assert.equal(applied.task.target.threadId, 5);
    assert.equal(applied.task.threadId ?? null, null);
  }
  // 目标没有话题时退回任务级 threadId
  const taskTopicOnly: Task = { ...task, threadId: 9, target: { ...task.target } };
  const fallbackGenerated = templateFromTask(taskTopicOnly, { id: "topic-task", currentVersion: CURRENT });
  assert.equal(fallbackGenerated.ok, true, fallbackGenerated.ok ? "" : fallbackGenerated.error);
  if (!fallbackGenerated.ok) return;
  assert.equal(fallbackGenerated.template.task.threadId, 9);
  const appliedFallback = applyTemplate(fallbackGenerated.template, { currentVersion: CURRENT });
  assert.equal(appliedFallback.ok, true);
  if (appliedFallback.ok) assert.equal(appliedFallback.task.target.threadId, 9);
});

test("从任务生成模板：正则里含敏感内容拒绝导出；变量元数据与标签同样脱敏", () => {
  const task = makeTask();
  const phoneRegexTask: Task = {
    ...task,
    extractRules: [{ id: "r1", name: "手机", kind: "text", pattern: "联系 (13800138000)" }],
  };
  const rejectedExtract = templateFromTask(phoneRegexTask, { id: "regex-phone", currentVersion: CURRENT });
  assert.equal(rejectedExtract.ok, false);
  if (!rejectedExtract.ok) assert.match(rejectedExtract.error, /无法安全脱敏|敏感/);

  const branchRegexTask: Task = {
    ...task,
    steps: [
      { type: "branch", when: { regex: "token=abc123" }, then: { action: "stop-ok" } },
      { type: "text", text: "签到" },
    ],
  };
  const rejectedBranch = templateFromTask(branchRegexTask, { id: "regex-secret", currentVersion: CURRENT });
  assert.equal(rejectedBranch.ok, false);
  if (!rejectedBranch.ok) assert.match(rejectedBranch.error, /无法安全脱敏|敏感/);

  const metaResult = templateFromTask(task, {
    id: "scrub-meta",
    currentVersion: CURRENT,
    tags: ["13800138000", "token=abc123"],
    variables: [
      {
        key: "msg",
        label: "内容 13800138000",
        default: "password=hunter2",
        description: "Bearer bearer-secret-123",
      },
    ],
  });
  assert.equal(metaResult.ok, true, metaResult.ok ? "" : metaResult.error);
  if (!metaResult.ok) return;
  const json = JSON.stringify(metaResult.template);
  for (const forbidden of ["13800138000", "abc123", "hunter2", "bearer-secret-123"]) {
    assert.equal(json.includes(forbidden), false, `元数据不应包含 ${forbidden}`);
  }
  assert.ok(metaResult.template.tags?.every((tag) => tag.includes("***")));
  assert.ok(metaResult.template.variables?.[0]?.label.includes("***"));
  assert.ok(metaResult.template.variables?.[0]?.default?.includes("***"));
  assert.ok(metaResult.template.variables?.[0]?.description?.includes("***"));
});

test("从任务生成模板：占位符先保护再脱敏（token={{token}} 不被吞）；apiHash / api_hash 全覆盖", () => {
  assert.equal(scrubTemplateText("apiHash=secretHASH123").includes("secretHASH123"), false);
  assert.ok(scrubTemplateText("apiHash=secretHASH123").includes("***"));
  assert.equal(scrubTemplateText("api_hash: secret_under_456").includes("secret_under_456"), false);

  const task = makeTask();
  const protectedTask: Task = {
    ...task,
    steps: [{ type: "text", text: "token={{token}} 电话 13800138000 apiHash=stepSecret789" }],
  };
  const protectedResult = templateFromTask(protectedTask, {
    id: "protect-token-var",
    currentVersion: CURRENT,
    variables: [{ key: "token", label: "令牌 api_hash=labelSecret1", default: "apiHash=defaultSecret2" }],
    tags: ["api_hash=tagSecret3"],
  });
  assert.equal(protectedResult.ok, true, protectedResult.ok ? "" : protectedResult.error);
  if (!protectedResult.ok) return;
  const protectedJson = JSON.stringify(protectedResult.template);
  for (const forbidden of ["stepSecret789", "labelSecret1", "defaultSecret2", "tagSecret3", "13800138000"]) {
    assert.equal(protectedJson.includes(forbidden), false, `不应包含 ${forbidden}`);
  }
  assert.ok(
    protectedResult.template.task.steps[0].text?.startsWith("token={{token}}"),
    `占位符应完整保留：${protectedResult.template.task.steps[0].text}`,
  );
  assert.ok(protectedResult.template.variables?.some((item) => item.key === "token"));
  assert.ok(protectedResult.template.variables?.[0]?.label.includes("api_hash=***"));
  assert.ok(protectedResult.template.variables?.[0]?.default?.includes("apiHash=***"));
  const applied = applyTemplate(protectedResult.template, {
    currentVersion: CURRENT,
    variables: { token: "my-value" },
  });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  if (applied.ok) assert.ok(applied.task.steps[0].text?.includes("token=my-value"));

  const regexTask: Task = {
    ...task,
    extractRules: [{ id: "r1", name: "哈希", kind: "text", pattern: "apiHash=([A-Za-z0-9]+)" }],
  };
  const rejected = templateFromTask(regexTask, { id: "regex-api-hash", currentVersion: CURRENT });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.match(rejected.error, /无法安全脱敏|敏感/);
});

test("脱敏：只豁免已声明变量占位符，字面花括号内敏感内容同样擦除", () => {
  // 未声明变量：花括号内上下文/内容仍被脱敏
  assert.equal(scrubTemplateText("token={{123}} apiHash=\\{{token}}"), "token=*** apiHash=***");
  assert.equal(scrubTemplateText("token={{token}}", new Set(["token"])), "token={{token}}");
  assert.equal(
    scrubTemplateText("token={{token}} apiHash={{api_hash}}", new Set(["token"])),
    "token={{token}} apiHash=***",
  );
  const hash = "0123456789abcdef0123456789abcdef";
  const hashOut = scrubTemplateText(`apiHash={{${hash}}}`);
  assert.equal(hashOut.includes(hash), false);
  assert.ok(hashOut.includes("***"));
  assert.equal(scrubTemplateText("联系 {{13800138000}}"), "联系 {{***}}");
  assert.equal(scrubTemplateText("联系 \\{{13800138000}}"), "联系 \\{{***}}");
  assert.equal(scrubTemplateText("密码={{hunter2}}").includes("hunter2"), false);

  const task = makeTask();
  const hashTask: Task = {
    ...task,
    steps: [{ type: "text", text: `apiHash={{${hash}}}` }],
  };
  const generatedHash = templateFromTask(hashTask, { id: "literal-api-hash", currentVersion: CURRENT });
  assert.equal(generatedHash.ok, true, generatedHash.ok ? "" : generatedHash.error);
  if (!generatedHash.ok) return;
  assert.equal(JSON.stringify(generatedHash.template).includes(hash), false);
  assert.equal(generatedHash.template.task.steps[0].text, "apiHash=***");

  const phoneTask: Task = {
    ...task,
    steps: [{ type: "text", text: "联系 {{13800138000}}" }],
  };
  const generatedPhone = templateFromTask(phoneTask, { id: "literal-phone", currentVersion: CURRENT });
  assert.equal(generatedPhone.ok, true, generatedPhone.ok ? "" : generatedPhone.error);
  if (!generatedPhone.ok) return;
  assert.equal(JSON.stringify(generatedPhone.template).includes("13800138000"), false);
  const appliedPhone = applyTemplate(generatedPhone.template, { currentVersion: CURRENT });
  assert.equal(appliedPhone.ok, true, appliedPhone.ok ? "" : appliedPhone.error);
  if (appliedPhone.ok) assert.equal(appliedPhone.task.steps[0].text, "联系 {{***}}");

  const secretTask: Task = {
    ...task,
    steps: [{ type: "text", text: "password={{hunter2}}" }],
  };
  const generatedSecret = templateFromTask(secretTask, { id: "literal-secret", currentVersion: CURRENT });
  assert.equal(generatedSecret.ok, true, generatedSecret.ok ? "" : generatedSecret.error);
  if (!generatedSecret.ok) return;
  assert.equal(JSON.stringify(generatedSecret.template).includes("hunter2"), false);
});

test("脱敏：已声明变量占位符整体豁免，保留字面花括号导出", () => {
  const task = makeTask();
  const bracesTask: Task = {
    ...task,
    steps: [{ type: "text", text: "token={{token}} 非变量 {{123}} 转义 \\{{token}}" }],
  };
  const generated = templateFromTask(bracesTask, {
    id: "brace-protect",
    currentVersion: CURRENT,
    variables: [{ key: "token", label: "令牌", default: "值" }],
  });
  assert.equal(generated.ok, true, generated.ok ? "" : generated.error);
  if (!generated.ok) return;
  const stored = generated.template.task.steps[0].text ?? "";
  assert.ok(stored.includes("token={{token}}"), stored);
  assert.ok(stored.includes("\\{{123}}"), stored);
  assert.ok(stored.includes("\\\\{{token}}"), stored);
  const applied = applyTemplate(generated.template, {
    currentVersion: CURRENT,
    variables: { token: "值" },
  });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  if (applied.ok) {
    assert.equal(applied.task.steps[0].text, "token=值 非变量 {{123}} 转义 \\{{token}}");
  }
});

test("从任务生成模板：任务文本里的字面 {{...}} 导出后套用保持字面量", () => {
  const task = makeTask();
  const literalTask: Task = {
    ...task,
    steps: [{ type: "text", text: "发送 {{name}} 到群里" }],
  };
  const generated = templateFromTask(literalTask, { id: "literal-braces", currentVersion: CURRENT });
  assert.equal(generated.ok, true, generated.ok ? "" : generated.error);
  if (!generated.ok) return;
  const applied = applyTemplate(generated.template, { currentVersion: CURRENT });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  if (applied.ok) assert.equal(applied.task.steps[0].text, "发送 {{name}} 到群里");
});

/* ------------------------------ 存储 / 上限 ------------------------------ */

test("Store：templates 表 CRUD 与上限 50 / 内置 ID 冲突 / 重复 ID", () => {
  const { storage, store } = makeStore();
  const columns = storage.db.prepare("PRAGMA table_info(templates)").all() as Array<{ name: string }>;
  assert.ok(columns.some((item) => item.name === "min_app_version"));
  const template = validateRaw(basePackage({ id: "mine-1" }));
  assert.equal(template.ok, true);
  if (!template.ok) return;
  const saved = saveTemplatePackage(store, template.template, { source: "mine", now: 100 });
  assert.equal(saved.ok, true);
  assert.equal(store.listTemplates().length, 1);
  assert.equal(store.getTemplate("mine-1")?.source, "mine");

  const duplicate = saveTemplatePackage(store, template.template, { source: "import" });
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.status, 409);

  const builtinConflict = validateRaw(basePackage({ id: "generic-daily-checkin" }));
  assert.equal(builtinConflict.ok, true);
  if (builtinConflict.ok) {
    const conflict = saveTemplatePackage(store, builtinConflict.template, { source: "mine" });
    assert.equal(conflict.ok, false);
    if (!conflict.ok) assert.match(conflict.error, /内置模板冲突/);
  }

  // 填满 50 个后第 51 个被拒
  for (let index = 1; index < MAX_USER_TEMPLATES; index += 1) {
    const next = validateRaw(basePackage({ id: `mine-${index + 1}` }));
    assert.equal(next.ok, true);
    if (next.ok) assert.equal(saveTemplatePackage(store, next.template, { source: "mine" }).ok, true);
  }
  assert.equal(store.countTemplates(), MAX_USER_TEMPLATES);
  const overflow = validateRaw(basePackage({ id: "mine-overflow" }));
  assert.equal(overflow.ok, true);
  if (overflow.ok) {
    const result = saveTemplatePackage(store, overflow.template, { source: "mine" });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /上限/);
  }

  // 更新保留 source / createdAt；删除生效
  const updatedPackage = validateRaw(basePackage({ id: "mine-1", name: "改过的模板" }));
  assert.equal(updatedPackage.ok, true);
  if (updatedPackage.ok) {
    const updated = store.updateTemplate("mine-1", updatedPackage.template, 200);
    assert.equal(updated?.name, "改过的模板");
    assert.equal(updated?.source, "mine");
    assert.equal(updated?.createdAt, 100);
    assert.equal(updated?.updatedAt, 200);
  }
  store.deleteTemplate("mine-1");
  assert.equal(store.getTemplate("mine-1"), null);
  store.deleteTemplatesBySource("mine");
  assert.equal(store.countTemplates(), 0);
});

test("旧版 /api/settings templates 写入：按 ID 增量合并、保留现代模板完整包与导入来源", () => {
  const { store } = makeStore();
  const modernRaw = basePackage({
    id: "modern-full",
    name: "现代完整模板",
    variables: [
      { key: "time", label: "时间", default: "09:30" },
      { key: "msg", label: "内容", default: "签到" },
    ],
    task: {
      name: "现代任务",
      targetHint: "@example_bot",
      schedule: { kind: "daily", time: "{{time}}" },
      steps: [{ type: "text", text: "{{msg}}" }],
      successKeywords: ["签到成功"],
      extractRules: [
        {
          id: "keep-rule-id",
          name: "积分",
          kind: "number",
          pattern: "积分[：:]\\s*(\\d+)",
          unit: "分",
          alert: { onChange: true, thresholdAbove: null, thresholdBelow: 5, deltaAtLeast: 1 },
        },
      ],
      retryPolicy: { maxAttempts: 2, backoffMinutes: [5], retryOn: ["timeout"], allowSideEffectRetry: false },
    },
  });
  const modern = validateRaw(modernRaw);
  assert.equal(modern.ok, true, modern.ok ? "" : modern.error);
  if (!modern.ok) return;
  const imported = validateRaw(basePackage({ id: "import-full", name: "导入模板" }));
  assert.equal(imported.ok, true, imported.ok ? "" : imported.error);
  if (!imported.ok) return;
  assert.equal(saveTemplatePackage(store, modern.template, { source: "mine", now: 100 }).ok, true);
  assert.equal(saveTemplatePackage(store, imported.template, { source: "import", now: 200 }).ok, true);
  store.saveSettings({
    triggerPrefix: "tg",
    templates: [
      { id: "old-keep", name: "保留旧模板", command: "tg 08:00 @a_bot 签到" },
      { id: "old-drop", name: "缺失旧模板", command: "tg 09:00 @a_bot 打卡" },
    ],
  });
  assert.equal(migrateLegacyTemplates(store, { currentVersion: CURRENT, now: 300 }), 2);

  // 模拟旧客户端把兼容输出（截断/改坏）写回，同时新增一个旧式模板并省略 old-drop
  const synced = syncLegacySettingsTemplates(
    store,
    [
      { id: "modern-full", name: "现代", command: "tg 09:00 @a_bot 改坏" },
      { id: "import-full", name: "导入", command: "tg 09:00 @a_bot 改坏导入" },
      { id: "old-keep", name: "保留旧模板", command: "tg 08:00 @a_bot 签到" },
      { id: "old-added", name: "新增旧模板", command: "tg 11:00 @b_bot 新签到" },
    ],
    { currentVersion: CURRENT, prefix: "tg", now: 400 },
  );
  assert.deepEqual(synced, { created: 1, deleted: 1, preserved: 3 });

  const modernAfter = store.getTemplate("modern-full");
  assert.ok(modernAfter);
  assert.deepEqual(packageOf(modernAfter!), modern.template);
  assert.equal(modernAfter?.source, "mine");
  assert.equal(modernAfter?.createdAt, 100);
  assert.equal(modernAfter?.updatedAt, 100);
  assert.equal(modernAfter?.task.extractRules?.[0]?.id, "keep-rule-id");
  assert.equal(modernAfter?.task.extractRules?.[0]?.unit, "分");
  assert.deepEqual(modernAfter?.task.extractRules?.[0]?.alert, modern.template.task.extractRules?.[0]?.alert);

  const importedAfter = store.getTemplate("import-full");
  assert.ok(importedAfter);
  assert.deepEqual(packageOf(importedAfter!), imported.template);
  assert.equal(importedAfter?.source, "import");
  assert.equal(importedAfter?.updatedAt, 200);
  assert.ok(store.getTemplate("old-keep"));
  assert.equal(store.getTemplate("old-drop"), null);
  assert.ok(store.getTemplate("old-added"));

  // 兼容输出不包含导入模板，且不截断名称/指令
  const compat = legacySettingsTemplates(store.listTemplates());
  assert.equal(compat.some((item) => item.id === "import-full"), false);

  // 再次传空数组：只清理旧式来源条目，现代模板与导入模板保留
  const cleared = syncLegacySettingsTemplates(store, [], { currentVersion: CURRENT, prefix: "tg", now: 500 });
  assert.equal(cleared.deleted, 2);
  assert.ok(store.getTemplate("modern-full"));
  assert.equal(store.getTemplate("modern-full")?.source, "mine");
  assert.ok(store.getTemplate("import-full"));
  assert.equal(store.getTemplate("old-keep"), null);
  assert.equal(store.getTemplate("old-added"), null);

  // 现代接口修改/删除后不再按旧式条目清理；旧式兼容输出完整保留长名称与占位符
  const longName = "长".repeat(40);
  const longRaw = validateRaw(
    basePackage({
      id: "long-legacy-out",
      name: longName,
      variables: [{ key: "x", label: "值", default: "甲" }],
      task: {
        name: "长指令",
        targetHint: "@example_bot",
        schedule: { kind: "daily", time: "09:30" },
        steps: [{ type: "text", text: "a".repeat(495) + "{{x}}" }],
      },
    }),
  );
  assert.equal(longRaw.ok, true, longRaw.ok ? "" : longRaw.error);
  if (!longRaw.ok) return;
  const longSaved = saveTemplatePackage(store, longRaw.template, { source: "mine", now: 600 });
  assert.equal(longSaved.ok, true);
  if (longSaved.ok) {
    const [entry] = legacySettingsTemplates([longSaved.template]);
    assert.equal(entry?.name, longName);
    assert.ok((entry?.command.length ?? 0) > 500);
    assert.ok(entry?.command.includes("{{x}}"));
  }
});

test("/api/state stats：模板总数 = 内置 + 我的（旧 settings 模板先迁移计入）", async () => {
  const storage = new MemorySqlStorage();
  let alarm: number | null = null;
  const agent = new TgAgent(
    {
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
    } as never,
    {} as never,
  );
  const store = new Store(storage as never);
  try {
    const builtin = listBuiltinTemplates({ currentVersion: BUILD.version }).length;
    store.saveSettings({
      templates: [{ id: "legacy-state", name: "旧模板", command: "tg 09:30 @a_bot 签到" }],
    });
    const readStats = async () => {
      const response = await agent.fetch(new Request("http://do/state"));
      return (
        (await response.json()) as {
          stats: {
            totalTemplates: number;
            builtinTemplates: number;
            myTemplates: number;
            totalMonitors: number;
            enabledMonitors: number;
            monitorLimit: number;
          };
        }
      ).stats;
    };
    const afterMigration = await readStats();
    assert.equal(afterMigration.totalTemplates, builtin + 1, "旧 settings 模板应先迁移再计入总数");
    assert.equal(afterMigration.builtinTemplates, builtin);
    assert.equal(afterMigration.myTemplates, 1);
    assert.equal(afterMigration.totalMonitors, 0);
    assert.equal(afterMigration.enabledMonitors, 0);
    assert.equal(afterMigration.monitorLimit, 10);

    const raw = validateRaw(basePackage({ id: "state-extra" }));
    assert.equal(raw.ok, true, raw.ok ? "" : raw.error);
    if (!raw.ok) return;
    assert.equal(saveTemplatePackage(store, raw.template, { source: "mine", now: 10 }).ok, true);
    const afterCreate = await readStats();
    assert.equal(afterCreate.totalTemplates, builtin + 2);
    assert.equal(afterCreate.myTemplates, 2);
  } finally {
    const holder = agent as unknown as { idleTimer: ReturnType<typeof setTimeout> | null };
    if (holder.idleTimer) clearTimeout(holder.idleTimer);
    holder.idleTimer = null;
  }
});

/* ------------------------------ 旧版迁移 ------------------------------ */

test("旧 Settings.templates 首次读取迁移到 templates 表（指令解析 + 坏指令退化 + 幂等）", () => {
  const { store } = makeStore();
  store.saveSettings({
    triggerPrefix: "tg",
    templates: [
      { id: "t1", name: "旧模板", command: "tg 09:30 @a_bot 签到 #kw:签到成功" },
      { id: "t2", name: "坏指令", command: "????" },
      { id: "t1", name: "重名 ID", command: "tg 08:00 打卡" },
      { id: "empty", name: "空指令", command: "   " },
    ],
  });
  const migrated = migrateLegacyTemplates(store, { currentVersion: CURRENT, now: 1000 });
  assert.equal(migrated, 3);
  const list = store.listTemplates();
  assert.equal(list.length, 3);
  assert.ok(list.every((item) => item.source === "mine"));
  assert.equal(new Set(list.map((item) => item.id)).size, 3);
  const first = list.find((item) => item.name === "旧模板");
  assert.ok(first);
  assert.equal(first?.task.targetHint, "@a_bot");
  assert.equal(first?.task.schedule.time, "09:30");
  assert.equal(first?.task.steps[0].text, "签到");
  assert.deepEqual(first?.task.successKeywords, ["签到成功"]);
  const second = list.find((item) => item.name === "重名 ID");
  assert.ok(second);
  assert.notEqual(second?.id, first?.id);
  const fallback = list.find((item) => item.name === "坏指令");
  assert.ok(fallback);
  assert.equal(fallback?.task.steps[0].text, "????");
  // 旧字段已清空且打标记，第二次不再迁移
  assert.deepEqual(store.getSettings().templates, []);
  assert.equal(store.getKv(TEMPLATES_MIGRATED_KEY), "1");
  assert.equal(migrateLegacyTemplates(store, { currentVersion: CURRENT }), 0);
  // 旧字段兼容输出仍可得到可执行指令
  const legacyOut = legacySettingsTemplates(list);
  assert.equal(legacyOut.length, 3);
  assert.ok(legacyOut.some((item) => item.name === "旧模板" && item.command.includes("@a_bot")));
});

test("旧模板迁移：字面 {{...}} 保留为文本、ID 冲突自动改名、上限失败时保留原条目", () => {
  // 字面花括号
  const braces = makeStore();
  braces.store.saveSettings({
    triggerPrefix: "tg",
    templates: [{ id: "brace", name: "花括号", command: "tg 09:30 @a_bot 发送 {{name}}" }],
  });
  assert.equal(migrateLegacyTemplates(braces.store, { currentVersion: CURRENT, now: 1 }), 1);
  const braceSaved = braces.store.getTemplate("brace");
  assert.ok(braceSaved);
  assert.ok(braceSaved!.task.steps[0].text?.includes("\\{{name}}"));
  const braceApplied = applyTemplate(packageOf(braceSaved!), { currentVersion: CURRENT });
  assert.equal(braceApplied.ok, true, braceApplied.ok ? "" : braceApplied.error);
  if (braceApplied.ok) assert.equal(braceApplied.task.steps[0].text, "发送 {{name}}");

  // 冲突：已有同 ID 模板不覆盖，迁移条目改用新 ID
  const conflict = makeStore();
  const existing = validateRaw(basePackage({ id: "t1", name: "已存在" }));
  assert.equal(existing.ok, true);
  if (!existing.ok) return;
  assert.equal(saveTemplatePackage(conflict.store, existing.template, { source: "mine" }).ok, true);
  conflict.store.saveSettings({
    triggerPrefix: "tg",
    templates: [{ id: "t1", name: "旧冲突", command: "tg 08:00 @b_bot 打卡" }],
  });
  assert.equal(migrateLegacyTemplates(conflict.store, { currentVersion: CURRENT }), 1);
  assert.equal(conflict.store.getTemplate("t1")?.name, "已存在");
  const list = conflict.store.listTemplates();
  assert.equal(list.length, 2);
  const migratedOne = list.find((item) => item.id !== "t1");
  assert.ok(migratedOne);
  assert.equal(migratedOne?.name, "旧冲突");
  assert.deepEqual(conflict.store.getSettings().templates, []);
  assert.equal(migrateLegacyTemplates(conflict.store, { currentVersion: CURRENT }), 0);
  assert.equal(conflict.store.listTemplates().length, 2);

  // 上限 + 部分成功：第一条写入并记入映射，第二条保留；腾出空间后重试不重复第一条
  const full = makeStore();
  for (let index = 1; index <= MAX_USER_TEMPLATES - 1; index += 1) {
    const next = validateRaw(basePackage({ id: `mine-${index}` }));
    assert.equal(next.ok, true);
    if (next.ok) assert.equal(saveTemplatePackage(full.store, next.template, { source: "mine" }).ok, true);
  }
  full.store.saveSettings({
    triggerPrefix: "tg",
    templates: [
      { id: "overflow-a", name: "溢出模板甲", command: "tg 07:00 @a_bot 签到" },
      { id: "overflow-b", name: "溢出模板乙", command: "tg 07:05 @b_bot 打卡" },
    ],
  });
  assert.equal(migrateLegacyTemplates(full.store, { currentVersion: CURRENT }), 1);
  const remaining = full.store.getSettings().templates ?? [];
  assert.equal(remaining.length, 1, "成功条目已从旧列表移除，只保留失败条目");
  assert.equal(remaining[0]?.name, "溢出模板乙");
  assert.ok(full.store.getTemplate("overflow-a"));
  assert.equal(full.store.getTemplate("overflow-b"), null);
  assert.equal(full.store.getKv(TEMPLATES_MIGRATED_KEY), null);
  // 模拟旧列表在移除前崩溃残留：已迁移模板删除后，KV 映射命中必须无条件跳过，不重建
  full.store.deleteTemplate("overflow-a");
  full.store.saveSettings({
    templates: [
      { id: "overflow-a", name: "溢出模板甲", command: "tg 07:00 @a_bot 签到" },
      { id: "overflow-b", name: "溢出模板乙", command: "tg 07:05 @b_bot 打卡" },
    ],
  });
  assert.equal(migrateLegacyTemplates(full.store, { currentVersion: CURRENT }), 1);
  assert.deepEqual(full.store.getSettings().templates, []);
  assert.equal(full.store.getKv(TEMPLATES_MIGRATED_KEY), "1");
  assert.equal(full.store.getTemplate("overflow-a"), null, "已迁移并删除的模板不应被重建");
  assert.ok(full.store.getTemplate("overflow-b"));
  assert.equal(full.store.countTemplates(), MAX_USER_TEMPLATES);
  assert.equal(migrateLegacyTemplates(full.store, { currentVersion: CURRENT }), 0);
});

/* ------------------------------ 导入预览 / 确认 ------------------------------ */

test("导入预览：合法/非法条目逐条报告，不落库；文件大小 / 条目数上限", () => {
  const valid = basePackage({ id: "import-ok-1" });
  const invalid = basePackage({ id: "import-bad", script: "evil" });
  const preview = previewTemplateImport(JSON.stringify([valid, invalid]), {
    currentVersion: CURRENT,
    existingIds: ["import-ok-1"],
  });
  assert.equal(preview.ok, true);
  if (!preview.ok) return;
  assert.equal(preview.validCount, 1);
  assert.equal(preview.invalidCount, 1);
  assert.equal(preview.items[0].ok, true);
  if (preview.items[0].ok) {
    assert.equal(preview.items[0].exists, true);
    assert.ok(preview.items[0].warnings.some((item) => item.includes("已有同 ID")));
  }
  assert.equal(preview.items[1].ok, false);
  if (!preview.items[1].ok) assert.match(preview.items[1].error, /不允许的字段：script/);

  // 单个对象与 { templates } 包装
  const single = previewTemplateImport(JSON.stringify(valid), { currentVersion: CURRENT });
  assert.equal(single.ok, true);
  if (single.ok) assert.equal(single.validCount, 1);
  const wrapped = previewTemplateImport(JSON.stringify({ templates: [valid] }), { currentVersion: CURRENT });
  assert.equal(wrapped.ok, true);
  if (wrapped.ok) assert.equal(wrapped.validCount, 1);

  const badJson = previewTemplateImport("{bad", { currentVersion: CURRENT });
  assert.equal(badJson.ok, false);
  if (!badJson.ok) assert.equal(badJson.status, 400);

  const tooBig = previewTemplateImport(JSON.stringify(basePackage({ description: "x".repeat(70 * 1024) })), {
    currentVersion: CURRENT,
  });
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.equal(tooBig.status, 413);

  const tooMany = previewTemplateImport(JSON.stringify(Array.from({ length: 51 }, () => valid)), {
    currentVersion: CURRENT,
  });
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.match(tooMany.error, /最多导入 50 个/);
});

test("确认导入：重新校验并落库，跳过重复 / 超限 / 非法条目", () => {
  const { store } = makeStore();
  const valid = basePackage({ id: "import-ok-2", name: "导入模板" });
  const invalid = basePackage({ id: "import-bad-2", schema: "wrong" });
  const result = commitTemplateImport(store, [valid, invalid, valid], {
    currentVersion: CURRENT,
    source: "import",
    now: 500,
  });
  assert.equal(result.created.length, 1);
  assert.equal(result.skipped.length, 2);
  assert.match(result.skipped[0].reason, /schema/);
  assert.match(result.skipped[1].reason, /已存在/);
  const stored = store.getTemplate("import-ok-2");
  assert.equal(stored?.source, "import");
  assert.equal(stored?.name, "导入模板");
});

test("导入确认后模板可套用（source = import）", () => {
  const { store } = makeStore();
  const valid = basePackage({ id: "import-apply-1" });
  const result = commitTemplateImport(store, [valid], { currentVersion: CURRENT, source: "import" });
  assert.equal(result.created.length, 1);
  const stored = store.getTemplate("import-apply-1");
  assert.ok(stored);
  const applied = applyTemplate(packageOf(stored!), { currentVersion: CURRENT });
  assert.equal(applied.ok, true);
});

test("导入预览与确认：50 个模板合计约 61 KB 可预览并落库（规范化后体积不阻塞）", () => {
  const templateTask = basePackage().task as Record<string, unknown>;
  const bulk = Array.from({ length: 50 }, (_, index) =>
    basePackage({
      id: `bulk-${index}`,
      name: `批量模板 ${index}`,
      description: `批量导入测试 ${index} ` + "x".repeat(230),
      task: {
        ...templateTask,
        name: `批量任务 ${index}`,
        steps: [{ type: "text", text: `签到 ${index} ` + "y".repeat(440) }],
        successKeywords: [`成功${index}` + "a".repeat(52), `完成${index}` + "b".repeat(52)],
      },
    }),
  );
  const text = JSON.stringify(bulk);
  const size = new TextEncoder().encode(text).byteLength;
  assert.ok(size > 60 * 1024, `构造文本太小：${size}`);
  assert.ok(size <= 64 * 1024, `构造文本超过 64 KB：${size}`);
  const preview = previewTemplateImport(text, { currentVersion: CURRENT });
  assert.equal(preview.ok, true);
  if (!preview.ok) return;
  assert.equal(preview.validCount, 50);
  assert.equal(preview.invalidCount, 0);
  const { store } = makeStore();
  const validPackages = preview.items.flatMap((item) => (item.ok && item.template ? [item.template] : []));
  const normalizedSize = new TextEncoder().encode(JSON.stringify(validPackages)).byteLength;
  assert.ok(normalizedSize > 64 * 1024, `规范化后应超过 64 KB：${normalizedSize}`);
  const result = commitTemplateImport(store, validPackages, { currentVersion: CURRENT, source: "import" });
  assert.equal(result.created.length, 50);
  assert.equal(store.countTemplates(), 50);
});

test("导出→再导入边界：pretty JSON 超过 64 KB 但紧凑内容 ≤64 KB 可正常导入", () => {
  const templateTask = basePackage().task as Record<string, unknown>;
  const list = Array.from({ length: 50 }, (_, index) =>
    basePackage({
      id: `boundary-${index}`,
      name: "边界模板",
      description: "边界测试",
      task: {
        ...templateTask,
        name: "边界任务",
        steps: Array.from({ length: 20 }, () => ({ type: "text", text: "#x" })),
        successKeywords: ["成功"],
      },
    }),
  );
  const compact = JSON.stringify(list);
  const pretty = JSON.stringify(list, null, 2);
  const compactBytes = new TextEncoder().encode(compact).byteLength;
  const prettyBytes = new TextEncoder().encode(pretty).byteLength;
  assert.ok(compactBytes <= 64 * 1024, `compact=${compactBytes}`);
  assert.ok(prettyBytes > 64 * 1024, `pretty=${prettyBytes}`);
  const preview = previewTemplateImport(pretty, { currentVersion: CURRENT });
  assert.equal(preview.ok, true, preview.ok ? "" : preview.error);
  if (!preview.ok) return;
  assert.equal(preview.validCount, 50, `items=${JSON.stringify(preview.items.slice(0, 1))}`);
  const { store } = makeStore();
  const templates = preview.items.flatMap((item) => (item.ok && item.template ? [item.template] : []));
  assert.equal(templates.length, 50, `templates=${templates.length}`);
  const imported = commitTemplateImport(store, templates, { currentVersion: CURRENT, source: "import" });
  assert.equal(imported.created.length, 50, `created=${imported.created.length} skipped=${JSON.stringify(imported.skipped.slice(0, 1))}`);
  assert.equal(store.countTemplates(), 50, `count=${store.countTemplates()}`);
});

test("模板文件导入体积校验：按紧凑 JSON 字节数，pretty 导出文件不误拒；无效 JSON 交给预览", () => {
  const templateTask = basePackage().task as Record<string, unknown>;
  const list = Array.from({ length: 50 }, (_, index) =>
    basePackage({
      id: `file-boundary-${index}`,
      name: "文件边界模板",
      description: "文件导入边界测试",
      task: {
        ...templateTask,
        name: "文件边界任务",
        steps: Array.from({ length: 20 }, () => ({ type: "text", text: "#x" })),
        successKeywords: ["成功"],
      },
    }),
  );
  const compact = JSON.stringify(list);
  const pretty = JSON.stringify(list, null, 2);
  const prettyBytes = new TextEncoder().encode(pretty).byteLength;
  const compactBytes = new TextEncoder().encode(compact).byteLength;
  assert.ok(prettyBytes > MAX_TEMPLATE_IMPORT_BYTES, `pretty=${prettyBytes}`);
  assert.ok(compactBytes <= MAX_TEMPLATE_IMPORT_BYTES, `compact=${compactBytes}`);
  assert.equal(compactJsonByteSize(pretty), compactBytes);
  assert.ok((compactJsonByteSize(pretty) ?? Infinity) <= MAX_TEMPLATE_IMPORT_BYTES);
  assert.ok((compactJsonByteSize(JSON.stringify("x".repeat(MAX_TEMPLATE_IMPORT_BYTES))) ?? 0) > MAX_TEMPLATE_IMPORT_BYTES);
  assert.equal(compactJsonByteSize("{bad"), null);
});

function executorClient(replyBy: Record<string, string>) {
  const history: Array<{ id: number; out: boolean; message: string }> = [
    { id: 100, out: false, message: "旧消息" },
  ];
  let nextId = 150;
  const sent: string[] = [];
  return {
    sent,
    async getMessages(_entity: unknown, params: { ids?: number[] } = {}) {
      if (Array.isArray(params.ids)) return history.filter((item) => params.ids!.includes(item.id));
      return history.slice().sort((a, b) => a.id - b.id);
    },
    async sendMessage(_entity: unknown, params: { message: string }) {
      sent.push(params.message);
      const id = nextId++;
      history.push({ id, out: true, message: params.message });
      const reply = replyBy[params.message];
      if (reply) history.push({ id: nextId++, out: false, message: reply });
      return { id };
    },
    async deleteMessages() {
      return undefined;
    },
    async getInputEntity() {
      return {};
    },
    async invoke() {
      return {};
    },
    get connected() {
      return true;
    },
  };
}

test("内置模板 branch-already-checked：先发 /start，命中「已签到」直接判成功，否则继续签到", async () => {
  const builtin = findBuiltinTemplate("branch-already-checked", { currentVersion: CURRENT });
  assert.ok(builtin);
  assert.ok(builtin?.task.successKeywords?.includes("已签到"));
  const applied = applyTemplate(builtin!, { currentVersion: CURRENT });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.error);
  if (!applied.ok) return;
  const task = {
    ...applied.task,
    id: 1,
    enabled: true,
    threadId: null,
    createdAt: 0,
    updatedAt: 0,
    nextRunAt: null,
    lastRunAt: null,
    lastResult: null,
    lastMessage: null,
  } as Task;
  const options = {
    entity: { id: 1, username: "example_bot", className: "User", bot: true } as never,
    hooks: { log: () => undefined },
    pollIntervalMs: 500,
    stepWaitMs: 300,
  };
  const already = executorClient({ "/start": "✅ 已签到，明天再来" });
  const first = await executeTask(already as never, task, options);
  assert.equal(first.ok, true, first.detail);
  assert.deepEqual(already.sent, ["/start"]);

  const notYet = executorClient({ "/start": "还没有签到", 签到: "签到成功" });
  const second = await executeTask(notYet as never, task, options);
  assert.equal(second.ok, true, second.detail);
  assert.deepEqual(notYet.sent, ["/start", "签到"]);
});


test("模板校验：提取规则支持 thresholdBasis（single / day），非法值拒绝", () => {
  const make = (thresholdBasis: string) =>
    basePackage({
      id: "threshold-basis-template",
      name: "阈值依据模板",
      task: {
        name: "阈值依据任务",
        targetHint: "@example_bot",
        schedule: { kind: "daily", time: "09:30" },
        steps: [{ type: "text", text: "签到" }],
        successKeywords: ["签到成功"],
        extractRules: [
          {
            id: "r_sum",
            name: "积分",
            kind: "number",
            pattern: "积分[：:]\\s*(\\d+)",
            aggregate: "sum",
            thresholdBasis,
            unit: "分",
          },
        ],
      },
    });
  const valid = validateRaw(make("day"));
  assert.equal(valid.ok, true, valid.ok ? "" : valid.error);
  if (valid.ok) {
    assert.equal(valid.template.task.extractRules?.[0]?.thresholdBasis, "day");
  }
  const single = validateRaw(make("single"));
  assert.equal(single.ok, true, single.ok ? "" : single.error);
  assertInvalid(make("week"), /thresholdBasis/);
});
