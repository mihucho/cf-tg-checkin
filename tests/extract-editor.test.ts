/** 任务编辑器：提取规则样本自动预填与保存校验 */
import assert from "node:assert/strict";
import { test } from "./harness.ts";
import {
  EXTRACT_PRESETS,
  buildExtractRulesPayload,
  defaultExtractRule,
  fromExtractRule,
  ruleFromPreset,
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
