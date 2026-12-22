import { api } from "../../app/api";
import type { ExtractAlert, ExtractRule } from "../../app/types";

export interface ExtractPresetDef {
  name: string;
  kind: "number" | "text";
  pattern: string;
  unit: string;
  hint: string;
}

/** 与后端 backend/metrics.ts 的 EXTRACT_PRESETS 保持一致 */
export const EXTRACT_PRESETS: ExtractPresetDef[] = [
  {
    name: "积分",
    kind: "number",
    pattern: "当前积分[：:]\\s*([\\d,]+)",
    unit: "分",
    hint: "匹配「当前积分：1,234」",
  },
  {
    name: "余额",
    kind: "number",
    pattern: "(?:当前)?余额[：:]\\s*(-?[\\d,]+(?:\\.\\d+)?)",
    unit: "元",
    hint: "匹配「余额：1,234.50」",
  },
  {
    name: "排名",
    kind: "number",
    pattern: "(?:当前)?排名[：:]\\s*(\\d+)",
    unit: "名",
    hint: "匹配「排名：3」",
  },
  {
    name: "连续天数",
    kind: "number",
    pattern: "连续签到[：:]?\\s*(\\d+)\\s*天",
    unit: "天",
    hint: "匹配「连续签到 7 天」",
  },
  {
    name: "金币",
    kind: "number",
    pattern: "金币[：:]\\s*([\\d,]+)",
    unit: "金币",
    hint: "匹配「金币：520」",
  },
];

export interface ExtractAlertModel {
  onChange: boolean;
  thresholdAbove: string;
  thresholdBelow: string;
  deltaAtLeast: string;
}

export interface ExtractRuleModel {
  id: string;
  name: string;
  kind: "number" | "text";
  pattern: string;
  /** 数字规则的聚合语义：total=当前总量；sum=本次新增量 */
  aggregate: "total" | "sum";
  /** 阈值告警依据：single=本次提取值；day=当日累计（仅累计求和规则可用） */
  thresholdBasis: "single" | "day";
  unit: string;
  alert: ExtractAlertModel;
  /** 试算样本：粘贴回复原文，或由任务最近一次回复预填 */
  sample: string;
  /** 系统预填的仅供参考样本：未修改、未显式试算前不参与保存校验 */
  sampleAuto?: boolean;
}

export function createExtractRuleId(): string {
  return `r_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function defaultExtractRule(sample = "", sampleAuto = Boolean(sample)): ExtractRuleModel {
  return {
    id: createExtractRuleId(),
    name: "",
    kind: "number",
    pattern: "",
    aggregate: "total",
    thresholdBasis: "single",
    unit: "",
    alert: { onChange: false, thresholdAbove: "", thresholdBelow: "", deltaAtLeast: "" },
    sample,
    sampleAuto,
  };
}

export function ruleFromPreset(preset: ExtractPresetDef, sample = ""): ExtractRuleModel {
  return {
    ...defaultExtractRule(sample),
    name: preset.name,
    kind: preset.kind,
    pattern: preset.pattern,
    unit: preset.unit,
  };
}

export function fromExtractRule(rule: ExtractRule, sample = ""): ExtractRuleModel {
  const alert = rule.alert || {};
  return {
    id: String(rule.id || createExtractRuleId()),
    name: String(rule.name || ""),
    kind: rule.kind === "text" ? "text" : "number",
    pattern: String(rule.pattern || ""),
    aggregate: rule.kind !== "text" && rule.aggregate === "sum" ? "sum" : "total",
    thresholdBasis:
      rule.kind !== "text" && rule.aggregate === "sum" && rule.thresholdBasis === "day"
        ? "day"
        : "single",
    unit: String(rule.unit || ""),
    alert: {
      onChange: alert.onChange === true,
      thresholdAbove: alert.thresholdAbove === null || alert.thresholdAbove === undefined ? "" : String(alert.thresholdAbove),
      thresholdBelow: alert.thresholdBelow === null || alert.thresholdBelow === undefined ? "" : String(alert.thresholdBelow),
      deltaAtLeast: alert.deltaAtLeast === null || alert.deltaAtLeast === undefined ? "" : String(alert.deltaAtLeast),
    },
    sample,
    sampleAuto: Boolean(sample),
  };
}

function parseDraftNumber(value: string, label: string): number | null {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) throw new Error(`${label}不是有效数字`);
  return parsed;
}

function buildAlert(rule: ExtractRuleModel, label: string): ExtractAlert | undefined {
  if (rule.kind !== "number") {
    return rule.alert.onChange ? { onChange: true, thresholdAbove: null, thresholdBelow: null, deltaAtLeast: null } : undefined;
  }
  const thresholdAbove = parseDraftNumber(rule.alert.thresholdAbove, `${label}的上限`);
  const thresholdBelow = parseDraftNumber(rule.alert.thresholdBelow, `${label}的下限`);
  const deltaAtLeast = parseDraftNumber(rule.alert.deltaAtLeast, `${label}的最小变化幅度`);
  if (deltaAtLeast !== null && deltaAtLeast < 0) {
    throw new Error(`${label}的最小变化幅度不能为负数`);
  }
  if (thresholdAbove !== null && thresholdBelow !== null && thresholdBelow >= thresholdAbove) {
    throw new Error(`${label}：thresholdBelow（下限）必须小于 thresholdAbove（上限）`);
  }
  if (!rule.alert.onChange && thresholdAbove === null && thresholdBelow === null) return undefined;
  return { onChange: rule.alert.onChange, thresholdAbove, thresholdBelow, deltaAtLeast };
}

/** 编辑器草稿 → 规则数据（不跑试算，供「等价指令」实时预览） */
export function extractRuleDrafts(rules: ExtractRuleModel[]): ExtractRule[] {
  return rules
    .filter((rule) => rule.name.trim() && rule.pattern.trim())
    .map((rule) => {
      let alert: ExtractAlert | undefined;
      try {
        alert = buildAlert(rule, `规则「${rule.name.trim()}」`);
      } catch {
        alert = undefined;
      }
      return {
        id: rule.id,
        name: rule.name.trim().slice(0, 40),
        kind: rule.kind,
        pattern: rule.pattern,
        ...(rule.kind === "number" && rule.aggregate === "sum" ? { aggregate: "sum" as const } : {}),
        ...(rule.kind === "number" && rule.aggregate === "sum" && rule.thresholdBasis === "day"
          ? { thresholdBasis: "day" as const }
          : {}),
        ...(rule.unit.trim() ? { unit: rule.unit.trim().slice(0, 10) } : {}),
        ...(alert ? { alert } : {}),
      };
    });
}

export async function testExtractRule(
  rule: Pick<ExtractRuleModel, "kind" | "pattern" | "unit"> & { aggregate?: ExtractRuleModel["aggregate"] },
  input: string,
): Promise<{ matched: boolean; message: string }> {
  if (!rule.pattern.trim()) return { matched: false, message: "请填写正则表达式" };
  try {
    const res = await api<{
      matched?: boolean;
      raw?: string | null;
      valueNum?: number | null;
      valueText?: string | null;
      error?: string | null;
      elapsedMs?: number;
    }>("/api/extract/test", {
      method: "POST",
      body: { pattern: rule.pattern, kind: rule.kind, input: input.slice(0, 4000) },
    });
    if (res.matched) {
      const unit = rule.unit.trim() ? ` ${rule.unit.trim()}` : "";
      const value = rule.kind === "number" ? String(res.valueNum ?? "") : String(res.valueText ?? "");
      const aggregateHint =
        rule.kind === "number"
          ? rule.aggregate === "sum"
            ? "；统计方式：累计求和，本次新增将计入累计，日报/周报按区间求和"
            : "；统计方式：取最新值，按最新值比较"
          : "";
      return {
        matched: true,
        message: `匹配成功：${res.raw ?? ""} → ${value}${unit}（${res.elapsedMs ?? 0}ms）${aggregateHint}`,
      };
    }
    return { matched: false, message: res.error || "未匹配到结果" };
  } catch (error) {
    return { matched: false, message: (error as Error).message || "试算失败" };
  }
}

/**
 * 保存前校验并生成规则数据：名称非空/不重复、正则长度，
 * 用户编辑或显式试算过的样本必须试算通过；系统预填样本不阻断保存。数量上限 8 条。
 */
export async function buildExtractRulesPayload(rules: ExtractRuleModel[]): Promise<ExtractRule[]> {
  if (rules.length > 8) throw new Error("最多添加 8 条提取规则");
  const names = new Set<string>();
  const payload: ExtractRule[] = [];
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index];
    const label = `第 ${index + 1} 条规则`;
    const name = rule.name.trim();
    if (!name) throw new Error(`${label}：请填写规则名称`);
    if (name.length > 40) throw new Error(`${label}：规则名称不能超过 40 个字符`);
    if (names.has(name)) throw new Error(`${label}：规则名称「${name}」重复`);
    names.add(name);
    if (!rule.pattern) throw new Error(`${label}：请填写正则表达式`);
    if (rule.pattern.length > 200) throw new Error(`${label}：正则表达式不能超过 200 个字符`);
    const alert = buildAlert(rule, `规则「${name}」`);
    if (rule.sample.trim() && !rule.sampleAuto) {
      const tested = await testExtractRule(rule, rule.sample);
      if (!tested.matched) throw new Error(`${label}「${name}」试算未通过：${tested.message}`);
    }
    payload.push({
      id: rule.id,
      name,
      kind: rule.kind,
      pattern: rule.pattern,
      ...(rule.kind === "number" && rule.aggregate === "sum" ? { aggregate: "sum" as const } : {}),
      ...(rule.kind === "number" && rule.aggregate === "sum" && rule.thresholdBasis === "day"
        ? { thresholdBasis: "day" as const }
        : {}),
      ...(rule.unit.trim() ? { unit: rule.unit.trim().slice(0, 10) } : {}),
      ...(alert ? { alert } : {}),
    });
  }
  return payload;
}
