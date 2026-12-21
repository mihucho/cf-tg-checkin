/**
 * 指令往返：`taskToCommand` 生成的指令必须能被 `parseTrigger` 解析回等价任务。
 *
 * 覆盖：文本以 `#` / `btn:` / 时间 / 链接开头、随机项与关键词含空格、名称含引号等
 * 容易被指令语法拆开的内容，往返后必须保持等价。
 */
import { test } from "./harness.ts";
import { taskToCommand } from "../backend/schedule/command.ts";
import { parseTrigger } from "../backend/schedule/dsl.ts";
import { normalizeTaskInput } from "../backend/task.ts";
import { EXTRACT_PRESETS } from "../backend/metrics.ts";
import type { ExtractRule, RetryPolicy, Step, TaskInput } from "../backend/types.ts";
import { stripTriggerPrefix } from "../backend/schedule/dsl.ts";
const base = {
  enabled: true, threadId: null,
  schedule: { kind: "daily" as const, time: "09:30", jitterSeconds: 0 },
  successKeywords: [], timeoutSeconds: 30, stepDelaySeconds: 3,
  deleteAfterSeconds: 0, cleanupPrevious: true, source: "ui" as const,
};

const targetKeys = (list: Array<{ username?: string; id: string; threadId?: number }>) =>
  JSON.stringify(list.map((item) => `${(item.username || item.id).toLowerCase()}#${item.threadId ?? ""}`));

test("危险文本的指令往返", () => {
  const cases: Array<[string, TaskInput]> = [...extraCases,
    ["文本像时间", mk({ steps: [{ type: "text", text: "9点半" }] })],
    ["文本像时间2", mk({ steps: [{ type: "text", text: "09:30" }] })],
    ["文本像修饰符", mk({ steps: [{ type: "text", text: "#kw:签到成功" }] })],
    ["文本像按钮", mk({ steps: [{ type: "text", text: "btn:签到" }] })],
    ["文本像提取语法", mk({ steps: [{ type: "text", text: "extract:积分" }] })],
    ["文本像提取修饰符", mk({ steps: [{ type: "text", text: "#extract:积分" }] })],
    ["文本像提取中文语法", mk({ steps: [{ type: "text", text: "提取:积分" }] })],
    ["文本像条件语法", mk({ steps: [{ type: "text", text: "if:contains=已签到" }] })],
    ["文本像条件引号", mk({ steps: [{ type: "text", text: 'if:not="x"' }] })],
    ["文本像正则条件", mk({ steps: [{ type: "text", text: "if:regex=^a$" }] })],
    ["文本像按钮条件", mk({ steps: [{ type: "text", text: 'if:button="签到"' }] })],
    ["文本是条件动作 stop-ok", mk({ steps: [{ type: "text", text: "stop-ok" }] })],
    ["文本是条件动作 stop-fail", mk({ steps: [{ type: "text", text: "stop-fail" }] })],
    ["文本是条件动作 retry", mk({ steps: [{ type: "text", text: "retry" }] })],
    ["文本是条件动作 skip", mk({ steps: [{ type: "text", text: "skip" }] })],
    ["文本像重试修饰符", mk({ steps: [{ type: "text", text: "#retry:2@0:any" }] })],
    ["文本像重试键", mk({ steps: [{ type: "text", text: "retry:3@5" }] })],
    ["文本像中文重试键", mk({ steps: [{ type: "text", text: "重试:3@5" }] })],
    ["文本像目标", mk({ steps: [{ type: "text", text: "到:@someone" }] })],
    ["文本是命令词", mk({ steps: [{ type: "text", text: "列表" }] })],
    ["文本是链接", mk({ steps: [{ type: "text", text: "https://t.me/x" }] })],
    ["关键词含空格", mk({ steps: [{ type: "text", text: "签到" }], successKeywords: ["签到 成功", "已签到"] })],
    ["名称含引号", mk({ name: 'a"b', steps: [{ type: "text", text: "签到" }] })],
    ["文本含引号", mk({ steps: [{ type: "text", text: '他说"你好"' }] })],
    ["文本含反斜杠", mk({ steps: [{ type: "text", text: "C:\\path" }] })],
    ["随机项含空格", mk({ steps: [{ type: "random", options: ["早上 好", "午安"] }] })],
    ["文本含竖线", mk({ steps: [{ type: "text", text: "a|b" }] })],
    ["多目标+话题", mk({
      target: { kind: "channel", id: "-1001234567890", username: "group_a", threadId: 12 },
      targets: [
        { kind: "channel", id: "-1001234567890", username: "group_a", threadId: 12 },
        { kind: "user", id: "b_bot", username: "b_bot" },
      ],
      steps: [{ type: "text", text: "签到" }],
    })],
  ];
  const broken: string[] = [];
  for (const [label, input] of cases) {
    const normalized = normalizeTaskInput(input);
    const cmd = taskToCommand(normalized, "tg");
    const parsed = parseTrigger(cmd.replace(/^tg\s+/, ""), { allowMissingTarget: true });
    const rt = parsed.ok && parsed.result.task ? normalizeTaskInput(parsed.result.task) : null;
    const ok =
      rt &&
      JSON.stringify(rt.steps) === JSON.stringify(normalized.steps) &&
      JSON.stringify(rt.successKeywords) === JSON.stringify(normalized.successKeywords) &&
      JSON.stringify(rt.retryPolicy ?? null) === JSON.stringify(normalized.retryPolicy ?? null) &&
      rt.name === normalized.name &&
      // 指令只带 @username / 数字 id，不保留 accessHash 与 kind，比较时按「句柄 + 话题」比较
      targetKeys(rt.targets ?? []) === targetKeys(normalized.targets ?? []);
    if (!ok) broken.push(`${label} :: ${JSON.stringify(cmd)} → ${JSON.stringify(rt && { steps: rt.steps, kw: rt.successKeywords, name: rt.name })}`);
  }
  if (broken.length) throw new Error(`往返失败 ${broken.length} 项：\n${broken.join("\n")}`);
});

const mk = (over: Partial<TaskInput>): TaskInput => ({
  ...base,
  name: "t",
  target: { kind: "user", id: "a_bot", username: "a_bot" },
  steps: [{ type: "text", text: "签到" }],
  ...over,
});

const extraCases: Array<[string, TaskInput]> = [
  ["名字带井号", { ...base, name: "任务 #kw:x", target: { kind: "user", id: "a_bot", username: "a_bot" }, steps: [{ type: "text", text: "签到" }] }],
  ["文本含换行", { ...base, name: "多行", target: { kind: "user", id: "a_bot", username: "a_bot" }, steps: [{ type: "text", text: "第一行\n第二行" }] }],
  ["文本含修饰符", { ...base, name: "hash", target: { kind: "user", id: "a_bot", username: "a_bot" }, steps: [{ type: "text", text: "签到 #keep" }] }],
  ["随机项含空格", { ...base, name: "rand", target: { kind: "user", id: "a_bot", username: "a_bot" }, steps: [{ type: "random", options: ["早上 好", "午安"] }] }],
  ["按钮含空格", { ...base, name: "btn", target: { kind: "user", id: "a_bot", username: "a_bot" }, steps: [{ type: "text", text: "到" }, { type: "click", text: "个人 资料" }] }],
  ["文本含中文引号", { ...base, name: "quotes", target: { kind: "user", id: "a_bot", username: "a_bot" }, steps: [{ type: "text", text: "他说「你好」“世界”" }] }],
];

/* ---------- 提取规则 DSL 往返 ---------- */

const presetScore = EXTRACT_PRESETS.find((item) => item.name === "积分")!;

function ruleShape(rules: ExtractRule[] | undefined) {
  return (rules ?? []).map((item) => ({ name: item.name, kind: item.kind, pattern: item.pattern }));
}

test("提取规则 DSL：预设 / 自定义 number / text / 含空格与引号正则往返", () => {
  const cases: Array<[string, ExtractRule[], string | null]> = [
    ["预设简写", [{ id: "r1", name: "积分", kind: "number", pattern: presetScore.pattern }], "#extract:积分"],
    [
      "自定义 number（中文名）",
      [{ id: "r1", name: "余额", kind: "number", pattern: "(?:当前)?余额[：:]\\s*(-?[\\d,]+(?:\\.\\d+)?)" }],
      null,
    ],
    ["自定义 text", [{ id: "r1", name: "等级", kind: "text", pattern: "等级[：:]\\s*(\\S+)" }], null],
    [
      "名称含空格",
      [{ id: "r1", name: "我的 积分", kind: "number", pattern: "积分[：:]\\s*(\\d+)" }],
      null,
    ],
    [
      "正则含字面空格与引号",
      [{ id: "r1", name: "标签", kind: "text", pattern: '标签 "([^"]+)" 值' }],
      null,
    ],
    [
      "正则含全角冒号与反斜杠",
      [{ id: "r1", name: "时间", kind: "text", pattern: "(\\d{2}：\\d{2})\\s*开始" }],
      null,
    ],
    [
      "名称含中文引号",
      [{ id: "r1", name: "「积分」", kind: "number", pattern: "积分[：:]\\s*(\\d+)" }],
      null,
    ],
    [
      "名称含弯引号",
      [{ id: "r1", name: "“积分”", kind: "number", pattern: "积分[：:]\\s*(\\d+)" }],
      null,
    ],
    [
      "名称含 :number= 分隔符",
      [{ id: "r1", name: "foo:number=bar", kind: "number", pattern: "积分[：:]\\s*(\\d+)" }],
      null,
    ],
    [
      "名称含 :text= 分隔符",
      [{ id: "r1", name: "foo:text=bar", kind: "text", pattern: "(\\S+)" }],
      null,
    ],
    [
      "名称含直引号与反斜杠",
      [{ id: "r1", name: 'a"b\\c', kind: "text", pattern: "(\\S+)" }],
      null,
    ],
    [
      "正则含冒号等号文本",
      [{ id: "r1", name: "规则", kind: "text", pattern: "a:number=/b(\\d+)" }],
      null,
    ],
  ];
  const broken: string[] = [];
  for (const [label, rules, expectToken] of cases) {
    const normalized = normalizeTaskInput(mk({ extractRules: rules }));
    const command = taskToCommand(normalized, "tg");
    const parsed = parseTrigger(stripTriggerPrefix(command, "tg").rest, { allowMissingTarget: true });
    if (!parsed.ok || !parsed.result.task) {
      broken.push(`${label}：解析失败 ${command} → ${parsed.ok ? "" : parsed.error}`);
      continue;
    }
    const roundTrip = normalizeTaskInput(parsed.result.task);
    if (JSON.stringify(ruleShape(roundTrip.extractRules)) !== JSON.stringify(ruleShape(normalized.extractRules))) {
      broken.push(`${label}：${command} → ${JSON.stringify(ruleShape(roundTrip.extractRules))}`);
    }
    if (expectToken && !command.includes(expectToken)) broken.push(`${label}：未使用预设简写 ${command}`);
    if (!expectToken && command.includes("#extract:积分")) broken.push(`${label}：误用预设简写 ${command}`);
  }
  if (broken.length) throw new Error(`提取规则往返失败：\n${broken.join("\n")}`);
});

test("提取规则 DSL：预设名相同但 pattern/kind 不同时输出完整写法", () => {
  const custom = [{ id: "r1", name: "积分", kind: "number" as const, pattern: "积分[：:]\\s*(\\d+)" }];
  const normalized = normalizeTaskInput(mk({ extractRules: custom }));
  const command = taskToCommand(normalized, "tg");
  if (command.split(/\s+/).includes("#extract:积分")) throw new Error(`不应使用预设简写：${command}`);
  const parsed = parseTrigger(stripTriggerPrefix(command, "tg").rest, { allowMissingTarget: true });
  if (!parsed.ok || !parsed.result.task) throw new Error(`解析失败：${command}`);
  const roundTrip = normalizeTaskInput(parsed.result.task);
  if (roundTrip.extractRules?.[0].pattern !== custom[0].pattern) {
    throw new Error(`pattern 被预设覆盖：${JSON.stringify(roundTrip.extractRules)}`);
  }
});

test("提取规则 DSL：unit / alert 不写入指令，JSON 导出保留", () => {
  const rules: ExtractRule[] = [
    {
      id: "r1",
      name: "积分",
      kind: "number",
      pattern: presetScore.pattern,
      unit: "分",
      alert: { onChange: true, thresholdAbove: 1000, thresholdBelow: null, deltaAtLeast: 100 },
    },
  ];
  const normalized = normalizeTaskInput(mk({ extractRules: rules }));
  const command = taskToCommand(normalized, "tg");
  if (command.includes("alert") || command.includes("threshold")) throw new Error(`附属配置不应进入指令：${command}`);
  const parsed = parseTrigger(stripTriggerPrefix(command, "tg").rest, { allowMissingTarget: true });
  if (!parsed.ok || !parsed.result.task) throw new Error(`解析失败：${command}`);
  const roundTripRules = parsed.result.task.extractRules ?? [];
  if (roundTripRules.length !== 1) throw new Error("解析后规则丢失");
  if (roundTripRules[0].unit !== undefined || roundTripRules[0].alert !== undefined) {
    throw new Error(`解析结果不应带附属配置：${JSON.stringify(roundTripRules)}`);
  }
  const exported = normalizeTaskInput({ ...normalized, extractRules: rules }).extractRules;
  if (exported?.[0].unit !== "分" || exported?.[0].alert?.thresholdAbove !== 1000) {
    throw new Error("任务 JSON 内应保留附属配置");
  }
});

test("提取规则 DSL：重复名称 / 未知预设 / 病态正则报错", () => {
  const duplicated = parseTrigger('9.30 签到 @a_bot #extract:积分 #extract:"积分":number="/x(\\d+)/"', {});
  if (duplicated.ok) throw new Error("重复名称应报错");
  if (!/重复/.test(duplicated.error)) throw new Error(`错误信息不明确：${duplicated.error}`);

  const unknown = parseTrigger("9.30 签到 @a_bot #extract:不存在", {});
  if (unknown.ok) throw new Error("未知预设应报错");
  if (!/预设/.test(unknown.error)) throw new Error(`错误信息不明确：${unknown.error}`);

  const unsafe = parseTrigger('9.30 签到 @a_bot #extract:"坏":number="/(a+)+/"', {});
  if (unsafe.ok) throw new Error("病态正则应报错");
  if (!/嵌套量词/.test(unsafe.error)) throw new Error(`错误信息不明确：${unsafe.error}`);
});

/* ---------- 条件步骤 DSL 往返 ---------- */

test("条件步骤 DSL：四种条件 × 六种动作往返一致", () => {
  const conditions: Array<[string, NonNullable<Step["when"]>, string]> = [
    ["contains", { contains: "已签到" }, "if:contains="],
    ["notContains", { notContains: "请先 关注" }, "if:not="],
    ["regex", { regex: "^已签到\\s*(\\d+)?" }, "if:regex="],
    ["buttonExists", { buttonExists: "每日签到" }, "if:button="],
  ];
  const actions: Array<[string, NonNullable<Step["then"]>, string]> = [
    ["stop-ok", { action: "stop-ok" }, "stop-ok"],
    ["stop-fail", { action: "stop-fail" }, "stop-fail"],
    ["click", { action: "click", text: "关注 频道" }, "btn:"],
    ["send", { action: "send", text: '发送"口令"\\确认' }, "say:"],
    ["retry-task", { action: "retry-task" }, "retry"],
    ["skip-next", { action: "skip-next" }, "skip"],
  ];
  const broken: string[] = [];
  for (const [conditionLabel, when, conditionToken] of conditions) {
    for (const [actionLabel, then, actionToken] of actions) {
      const input = mk({
        steps: [{ type: "text", text: "签到" }, { type: "branch", when, then }],
      });
      const normalized = normalizeTaskInput(input);
      const command = taskToCommand(normalized, "tg");
      const parsed = parseTrigger(stripTriggerPrefix(command, "tg").rest, { allowMissingTarget: true });
      if (!parsed.ok || !parsed.result.task) {
        broken.push(`${conditionLabel}×${actionLabel}：解析失败 ${command} → ${parsed.ok ? "" : parsed.error}`);
        continue;
      }
      if (!command.includes(conditionToken)) broken.push(`${conditionLabel}×${actionLabel}：缺少条件前缀 ${command}`);
      if (!command.includes(actionToken)) broken.push(`${conditionLabel}×${actionLabel}：缺少动作 ${command}`);
      const roundTrip = normalizeTaskInput(parsed.result.task);
      if (JSON.stringify(roundTrip.steps) !== JSON.stringify(normalized.steps)) {
        broken.push(
          `${conditionLabel}×${actionLabel}：${command} → ${JSON.stringify(roundTrip.steps)} ≠ ${JSON.stringify(normalized.steps)}`,
        );
      }
    }
  }
  if (broken.length) throw new Error(`条件步骤往返失败 ${broken.length} 项：\n${broken.join("\n")}`);
});

test("条件步骤 DSL：regex 首尾空格原样保留并往返一致", () => {
  const regex = "  ^已签到\\s+$  ";
  const normalized = normalizeTaskInput(
    mk({
      steps: [{ type: "text", text: "签到" }, { type: "branch", when: { regex }, then: { action: "stop-ok" } }],
    }),
  );
  const branchStep = normalized.steps[1];
  if (!branchStep || branchStep.type !== "branch" || branchStep.when?.regex !== regex) {
    throw new Error(`normalizeTaskInput 不应 trim regex：${JSON.stringify(branchStep)}`);
  }
  const command = taskToCommand(normalized, "tg");
  const parsed = parseTrigger(stripTriggerPrefix(command, "tg").rest, { allowMissingTarget: true });
  if (!parsed.ok || !parsed.result.task) throw new Error(`解析失败：${command} → ${parsed.ok ? "" : parsed.error}`);
  const roundTrip = normalizeTaskInput(parsed.result.task);
  const rtBranch = roundTrip.steps[1];
  if (!rtBranch || rtBranch.type !== "branch" || rtBranch.when?.regex !== regex) {
    throw new Error(`regex 首尾空格往返丢失：${command} → ${JSON.stringify(rtBranch)}`);
  }
});

test("条件步骤 DSL：普通文本长得像新语法时加 say: 前缀仍往返一致", () => {
  const texts = [
    "if:contains=已签到",
    'if:not="x"',
    "if:regex=^a$",
    'if:button="签到"',
    "stop-ok",
    "stop-fail",
    "retry",
    "skip",
    "#retry:2@0:any",
    "retry:3@5",
    "重试:3@5",
  ];
  for (const text of texts) {
    const normalized = normalizeTaskInput(mk({ steps: [{ type: "text", text }] }));
    const command = taskToCommand(normalized, "tg");
    if (!command.includes("say:")) throw new Error(`应加 say: 前缀：${text} → ${command}`);
    const parsed = parseTrigger(stripTriggerPrefix(command, "tg").rest, { allowMissingTarget: true });
    if (!parsed.ok || !parsed.result.task) throw new Error(`解析失败：${text} → ${command}`);
    const roundTrip = normalizeTaskInput(parsed.result.task);
    if (roundTrip.steps[0]?.type !== "text" || roundTrip.steps[0]?.text !== text) {
      throw new Error(`文本往返不一致：${text} → ${JSON.stringify(roundTrip.steps)}`);
    }
  }
});

test("条件步骤 DSL：分支点击文本像坐标时加引号往返，坐标点击保持未加引号", () => {
  const textTask = normalizeTaskInput(
    mk({
      steps: [
        { type: "text", text: "签到" },
        { type: "branch", when: { contains: "请点" }, then: { action: "click", text: "0,1" } },
      ],
    }),
  );
  const textCommand = taskToCommand(textTask, "tg");
  if (!textCommand.includes('btn:"0,1"')) throw new Error(`数字逗号按钮文本应加引号：${textCommand}`);
  const textParsed = parseTrigger(stripTriggerPrefix(textCommand, "tg").rest, { allowMissingTarget: true });
  if (!textParsed.ok || !textParsed.result.task) throw new Error(`解析失败：${textCommand}`);
  const textRt = normalizeTaskInput(textParsed.result.task);
  if (JSON.stringify(textRt.steps) !== JSON.stringify(textTask.steps)) {
    throw new Error(`按钮文本往返不一致：${JSON.stringify(textRt.steps)}`);
  }

  const posTask = normalizeTaskInput(
    mk({
      steps: [
        { type: "text", text: "签到" },
        { type: "branch", when: { contains: "请点" }, then: { action: "click", row: 0, column: 1 } },
      ],
    }),
  );
  const posCommand = taskToCommand(posTask, "tg");
  if (!posCommand.includes("btn:0,1") || posCommand.includes('btn:"0,1"')) {
    throw new Error(`坐标点击不应加引号：${posCommand}`);
  }
  const posParsed = parseTrigger(stripTriggerPrefix(posCommand, "tg").rest, { allowMissingTarget: true });
  if (!posParsed.ok || !posParsed.result.task) throw new Error(`解析失败：${posCommand}`);
  const posRt = normalizeTaskInput(posParsed.result.task);
  if (JSON.stringify(posRt.steps) !== JSON.stringify(posTask.steps)) {
    throw new Error(`坐标往返不一致：${JSON.stringify(posRt.steps)}`);
  }
});

test("条件步骤 DSL：缺少动作 / 超过 5 个 / 病态正则报错", () => {
  const missingAction = parseTrigger('9.30 签到 @a_bot if:contains="已签到"', {});
  if (missingAction.ok) throw new Error("缺少动作应报错");
  if (!/缺少动作/.test(missingAction.error)) throw new Error(`错误信息不明确：${missingAction.error}`);

  const branches = Array.from({ length: 6 }, () => 'if:contains="a" stop-ok').join(" ");
  const tooMany = parseTrigger(`9.30 签到 @a_bot ${branches}`, {});
  if (tooMany.ok) throw new Error("超过 5 个条件应报错");
  if (!/最多 5 个/.test(tooMany.error)) throw new Error(`错误信息不明确：${tooMany.error}`);

  const unsafe = parseTrigger('9.30 签到 @a_bot if:regex="(a+)+" stop-ok', {});
  if (unsafe.ok) throw new Error("病态条件正则应报错");
  if (!/嵌套量词/.test(unsafe.error)) throw new Error(`错误信息不明确：${unsafe.error}`);
});

/* ---------- 重试策略 DSL 往返 ---------- */

test("重试策略 DSL：默认集合省略 / 各失败分类 / any / 退避短于次数 / 旧 autoRetry", () => {
  const defaultOn = ["timeout", "no-reply", "button-missing", "busy"];
  const allKinds = ["timeout", "no-reply", "button-missing", "busy", "rejected", "auth", "config"];
  const cases: Array<[string, RetryPolicy, string | null, string[]]> = [
    ["默认集合省略 retryOn", { maxAttempts: 3, backoffMinutes: [5, 15, 45], retryOn: defaultOn }, "#retry:3@5,15,45", ["#retry:3@5,15,45:"]],
    ["显式分类", { maxAttempts: 3, backoffMinutes: [5, 15, 45], retryOn: ["timeout", "busy"] }, "#retry:3@5,15,45:timeout,busy", []],
    ["全部失败分类", { maxAttempts: 4, backoffMinutes: [1, 2, 3, 4], retryOn: allKinds }, `#retry:4@1,2,3,4:${allKinds.join(",")}`, []],
    ["any", { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"] }, "#retry:2@0:any", []],
    ["退避列表短于次数", { maxAttempts: 5, backoffMinutes: [5], retryOn: ["no-reply"] }, "#retry:5@5:no-reply", []],
    ["单个失败分类", { maxAttempts: 2, backoffMinutes: [0, 10], retryOn: ["auth"] }, "#retry:2@0,10:auth", []],
    [
      "允许副作用重试（显式分类）",
      { maxAttempts: 3, backoffMinutes: [5, 15], retryOn: ["timeout"], allowSideEffectRetry: true },
      "#retry:3@5,15:timeout:allow-side-effect",
      [],
    ],
    [
      "允许副作用重试（默认集合也显式写出）",
      { maxAttempts: 3, backoffMinutes: [5, 15, 45], retryOn: defaultOn, allowSideEffectRetry: true },
      `#retry:3@5,15,45:${defaultOn.join(",")}:allow-side-effect`,
      [],
    ],
    [
      "允许副作用重试（any）",
      { maxAttempts: 2, backoffMinutes: [0], retryOn: ["any"], allowSideEffectRetry: true },
      "#retry:2@0:any:allow-side-effect",
      [],
    ],
  ];
  const broken: string[] = [];
  for (const [label, policy, expectToken, forbid] of cases) {
    const normalized = normalizeTaskInput(mk({ retryPolicy: policy }));
    const command = taskToCommand(normalized, "tg");
    if (expectToken && !command.includes(expectToken)) broken.push(`${label}：指令缺少 ${expectToken} → ${command}`);
    for (const token of forbid) {
      if (command.includes(token)) broken.push(`${label}：不应包含 ${token} → ${command}`);
    }
    const parsed = parseTrigger(stripTriggerPrefix(command, "tg").rest, { allowMissingTarget: true });
    if (!parsed.ok || !parsed.result.task) {
      broken.push(`${label}：解析失败 ${command} → ${parsed.ok ? "" : parsed.error}`);
      continue;
    }
    const roundTrip = normalizeTaskInput(parsed.result.task);
    if (JSON.stringify(roundTrip.retryPolicy) !== JSON.stringify(normalized.retryPolicy)) {
      broken.push(
        `${label}：${command} → ${JSON.stringify(roundTrip.retryPolicy)} ≠ ${JSON.stringify(normalized.retryPolicy)}`,
      );
    }
  }
  if (broken.length) throw new Error(`重试策略往返失败：\n${broken.join("\n")}`);

  const legacy = normalizeTaskInput(mk({ autoRetry: true }));
  const legacyCommand = taskToCommand(legacy, "tg");
  if (!legacyCommand.includes("#retry:2@0:any:allow-side-effect")) {
    throw new Error(`旧 autoRetry 应输出 #retry:2@0:any:allow-side-effect：${legacyCommand}`);
  }
  const parsedLegacy = parseTrigger(stripTriggerPrefix(legacyCommand, "tg").rest, { allowMissingTarget: true });
  if (!parsedLegacy.ok || !parsedLegacy.result.task) throw new Error("旧 autoRetry 指令解析失败");
  const legacyRt = normalizeTaskInput(parsedLegacy.result.task);
  if (JSON.stringify(legacyRt.retryPolicy) !== JSON.stringify(legacy.retryPolicy)) {
    throw new Error(`旧 autoRetry 往返不一致：${JSON.stringify(legacyRt.retryPolicy)}`);
  }
  if (legacyRt.retryPolicy?.allowSideEffectRetry !== true) {
    throw new Error("复制指令不应静默丢掉 allowSideEffectRetry");
  }
});

test("重试策略 DSL：非法格式 / 越界 / 未知分类 / 未知选项报错", () => {
  const bad = [
    ["次数为 0", "9.30 签到 @a_bot #retry:0@5", /次数/],
    ["次数越界", "9.30 签到 @a_bot #retry:99@5", /次数/],
    ["退避非数字", "9.30 签到 @a_bot #retry:3@abc", /退避/],
    ["退避为空", "9.30 签到 @a_bot #retry:3@", /退避/],
    ["未知重试条件", "9.30 签到 @a_bot #retry:3@5:nope", /未知的重试条件/],
    ["未知重试选项", "9.30 签到 @a_bot #retry:3@5:timeout:whatever", /重试条件用逗号分隔/],
    ["缺少 @", "9.30 签到 @a_bot #retry:3", /重试格式/],
  ] as const;
  for (const [label, text, pattern] of bad) {
    const parsed = parseTrigger(text, {});
    if (parsed.ok) throw new Error(`${label} 应报错`);
    if (!pattern.test(parsed.error)) throw new Error(`${label} 错误信息不明确：${parsed.error}`);
  }
});
