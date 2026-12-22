/** 任务编辑器：提取规则样本自动预填与保存校验 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  EXTRACT_PRESETS,
  buildExtractRulesPayload,
  defaultExtractRule,
  extractRuleDrafts,
  fromExtractRule,
  ruleFromPreset,
  testExtractRule,
} from "../frontend/src/features/tasks/extract.ts";

const RULE = {
  id: "r_score",
  name: "积分",
  kind: "number" as const,
  pattern: "当前积分[：:]\\s*([\\d,]+)",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("提取规则：编辑已有任务时自动预填样本不阻断保存", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return jsonResponse({ matched: false, error: "未匹配到结果" });
  }) as typeof fetch;
  try {
    const rule = fromExtractRule(RULE, "最近一次回复里没有积分数字");
    assert.equal(rule.sample, "最近一次回复里没有积分数字");
    assert.equal(rule.sampleAuto, true);
    const payload = await buildExtractRulesPayload([rule]);
    assert.equal(payload.length, 1);
    assert.equal(payload[0].pattern, RULE.pattern);
    assert.equal(calls, 0, "自动预填样本不应触发试算请求");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("提取规则：新增预设不写入会阻断保存的样本", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return jsonResponse({ matched: false, error: "未匹配到结果" });
  }) as typeof fetch;
  try {
    const presetRule = ruleFromPreset(EXTRACT_PRESETS[0]);
    const customRule = defaultExtractRule();
    assert.equal(presetRule.sample, "");
    assert.equal(customRule.sample, "");
    const payload = await buildExtractRulesPayload([presetRule, { ...customRule, name: "自定义", pattern: "等级[：:]\\s*(\\S+)" }]);
    assert.equal(payload.length, 2);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("提取规则：用户修改样本后保存前必须试算通过", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string };
    const matched = String(body.input ?? "").includes("当前积分：123");
    return jsonResponse(
      matched
        ? { matched: true, raw: "123", valueNum: 123, valueText: null, elapsedMs: 1 }
        : { matched: false, error: "未匹配到结果" },
    );
  }) as typeof fetch;
  try {
    const rule = fromExtractRule(RULE, "旧回复没有积分");
    const edited = { ...rule, sample: "当前积分：123", sampleAuto: false };
    const payload = await buildExtractRulesPayload([edited]);
    assert.equal(payload.length, 1);
    assert.equal(calls, 1);

    await assert.rejects(
      () => buildExtractRulesPayload([{ ...edited, sample: "还是匹配不到" }]),
      /试算未通过/,
    );
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("提取规则：统计方式 aggregate 默认总数，加数保存/回显/草稿往返一致", async () => {
  const base = defaultExtractRule();
  assert.equal(base.aggregate, "total");
  assert.equal(fromExtractRule(RULE).aggregate, "total", "老数据无 aggregate 等同 total");
  assert.equal(fromExtractRule({ ...RULE, aggregate: "sum" }).aggregate, "sum");
  assert.equal(
    fromExtractRule({ ...RULE, kind: "text", aggregate: "sum" }).aggregate,
    "total",
    "文本规则忽略 aggregate",
  );

  const sumRule = { ...fromExtractRule({ ...RULE, aggregate: "sum", unit: "分" }) };
  const totalRule = { ...fromExtractRule({ ...RULE, id: "r_total", name: "总积分" }) };
  const textRule = {
    ...fromExtractRule({ id: "r_level", name: "等级", kind: "text", pattern: "等级[：:]\\s*(\\S+)", aggregate: "sum" }),
  };
  const payload = await buildExtractRulesPayload([sumRule, totalRule, textRule]);
  assert.equal(payload[0].aggregate, "sum");
  assert.equal(payload[1].aggregate, undefined);
  assert.equal(payload[2].aggregate, undefined);

  const drafts = extractRuleDrafts([sumRule, totalRule, textRule]);
  assert.equal(drafts[0].aggregate, "sum");
  assert.equal(drafts[1].aggregate, undefined);
  assert.equal(drafts[2].aggregate, undefined);
});


test("提取规则：试算结果附带统计方式口径提示", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    jsonResponse({
      matched: true,
      raw: "+1",
      valueNum: 1,
      valueText: null,
      elapsedMs: 1,
    })) as typeof fetch;
  try {
    const sumMessage = await testExtractRule(
      { kind: "number", pattern: "(\\+\\d+)", unit: "分", aggregate: "sum" },
      "签到成功 +1 分",
    );
    assert.match(sumMessage.message, /匹配成功/);
    assert.match(sumMessage.message, /统计方式：累计求和，本次新增将计入累计，日报\/周报按区间求和/);

    const totalMessage = await testExtractRule(
      { kind: "number", pattern: "(\\d+)", unit: "次", aggregate: "total" },
      "剩余 1 次",
    );
    assert.match(totalMessage.message, /统计方式：取最新值，按最新值比较/);

    const textMessage = await testExtractRule(
      { kind: "text", pattern: "(\\S+)", unit: "", aggregate: "sum" },
      "等级：Lv.5",
    );
    assert.doesNotMatch(textMessage.message, /统计方式/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("提取规则：阈值依据 thresholdBasis 默认 single，累计求和可保存 day 并往返", async () => {
  const base = defaultExtractRule();
  assert.equal(base.thresholdBasis, "single");
  assert.equal(fromExtractRule(RULE).thresholdBasis, "single", "老数据默认 single");
  assert.equal(
    fromExtractRule({ ...RULE, aggregate: "total", thresholdBasis: "day" }).thresholdBasis,
    "single",
    "取最新值规则不允许当日累计",
  );
  assert.equal(
    fromExtractRule({ ...RULE, aggregate: "sum", thresholdBasis: "day" }).thresholdBasis,
    "day",
  );
  assert.equal(
    fromExtractRule({ ...RULE, aggregate: "sum" }).thresholdBasis,
    "single",
  );

  const dayRule = fromExtractRule({ ...RULE, id: "r_day", aggregate: "sum", thresholdBasis: "day" });
  const totalRule = fromExtractRule({ ...RULE, id: "r_total", name: "总积分" });
  const payload = await buildExtractRulesPayload([dayRule, totalRule]);
  assert.equal(payload[0].thresholdBasis, "day");
  assert.equal(payload[1].thresholdBasis, undefined);

  const drafts = extractRuleDrafts([dayRule, totalRule]);
  assert.equal(drafts[0].thresholdBasis, "day");
  assert.equal(drafts[1].thresholdBasis, undefined);
});
