/**
 * 回复数据提取：规则模型、正则安全校验、数值解析、时间序列聚合与告警判定。
 *
 * 纯函数集中在这里便于单测；SQL 读写封装在 Store（db.ts），
 * HTTP 路由、指标落库与通知编排在 agent.ts。
 *
 * 安全约束：用户手写的正则会在 DO 内执行，必须拒绝反向引用、嵌套量词等
 * 已知的回溯炸弹结构；输入统一截断到 4000 字符，pattern 上限 200 字符。
 */
import type { ExtractAlert, ExtractKind, ExtractRule, MetricPoint, Task } from "./types";
import { localDayStart } from "./schedule/time";
import type { DigestCard } from "./notify/digest";
import { buildMetricAlertContent } from "./notify/content";

export const MAX_EXTRACT_RULES = 8;
export const MAX_EXTRACT_PATTERN = 200;
export const MAX_EXTRACT_INPUT = 4000;
export const MAX_EXTRACT_NAME = 40;
export const MAX_EXTRACT_UNIT = 10;
/** 指标原始点保留 400 天 */
export const METRIC_RETENTION_DAYS = 400;
export const METRIC_RETENTION_MS = METRIC_RETENTION_DAYS * 86_400_000;
/** 清理单批最多删除行数（接在 tick 里分批清理） */
export const METRIC_PRUNE_BATCH = 200;
/** 同一规则告警最短间隔 1 小时 */
export const METRIC_ALERT_THROTTLE_MS = 3600_000;
/** 清理单轮最多循环批数（防御性上限，正常由预算控制） */
export const METRIC_PRUNE_MAX_BATCHES_PER_RUN = 10_000;
/** 含统计方式/单位/告警等附属配置时，复制指令旁的提示 */
export const EXTRACT_AUXILIARY_HINT = "含统计方式/单位/告警等附属配置，请用导出获取完整配置";

export interface ExtractPreset {
  name: string;
  kind: ExtractKind;
  pattern: string;
  unit: string;
  hint: string;
}

/** 内置预设：名称与 pattern/kind 一致时才能用 DSL 简写 `#extract:积分` */
export const EXTRACT_PRESETS: ExtractPreset[] = [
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

export function findExtractPreset(name: string): ExtractPreset | null {
  const wanted = String(name ?? "").trim();
  return EXTRACT_PRESETS.find((preset) => preset.name === wanted) ?? null;
}

export interface ReplyLike {
  stepIndex?: number;
  text?: string | null;
  at?: number;
}

export interface ExtractedValue {
  raw: string;
  /** 正则整体命中的片段（进执行日志，便于核对提取过程） */
  matchedText: string;
  valueNum: number | null;
  valueText: string | null;
  stepIndex: number | null;
  at: number | null;
}

export type ExtractResult =
  | { ok: true; value: ExtractedValue }
  | { ok: false; reason: string };

export interface MetricValueLike {
  valueNum: number | null;
  valueText: string | null;
}

export interface MetricAlertResult {
  changed: boolean;
  delta: number | null;
  threshold: "above" | "below" | null;
}

interface QuantifierInfo {
  length: number;
  min: number;
  max: number | null;
  unbounded: boolean;
}

function quantifierAt(pattern: string, index: number): QuantifierInfo | null {
  const ch = pattern[index];
  let base: Omit<QuantifierInfo, "length"> & { baseLength: number } | null = null;
  if (ch === "*") base = { baseLength: 1, min: 0, max: null, unbounded: true };
  else if (ch === "+") base = { baseLength: 1, min: 1, max: null, unbounded: true };
  else if (ch === "?") base = { baseLength: 1, min: 0, max: 1, unbounded: false };
  else if (ch === "{") {
    const match = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(index));
    if (!match) return null;
    const min = Number(match[1]);
    const hasComma = match[2] !== undefined;
    const max = !hasComma ? min : match[3] === "" || match[3] === undefined ? null : Number(match[3]);
    base = { baseLength: match[0].length, min, max, unbounded: max === null };
  }
  if (!base) return null;
  // 惰性量词后缀 `?`
  const length = pattern[index + base.baseLength] === "?" ? base.baseLength + 1 : base.baseLength;
  return { length, min: base.min, max: base.max, unbounded: base.unbounded };
}

interface ClassInfo {
  literals: Set<string>;
  digit: boolean;
  word: boolean;
  space: boolean;
  any: boolean;
  unknown: boolean;
}

type AtomKind =
  | "literal"
  | "digit"
  | "word"
  | "space"
  | "notDigit"
  | "notWord"
  | "notSpace"
  | "dot"
  | "class"
  | "group"
  | "boundary"
  | "unknown";

interface AtomDesc {
  kind: AtomKind;
  literal?: string;
  classInfo?: ClassInfo;
  /** 分组可能首先匹配的原子集合（用于相邻重叠量词判定） */
  first?: AtomDesc[];
}

function parseCharClass(pattern: string, start: number): { atom: AtomDesc; end: number } | { error: string } {
  let i = start + 1;
  let negated = false;
  if (pattern[i] === "^") {
    negated = true;
    i += 1;
  }
  const literals = new Set<string>();
  let digit = false;
  let word = false;
  let space = false;
  let unknown = false;
  let closed = false;

  for (; i < pattern.length; i += 1) {
    const ch = pattern[i] as string;
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) return { error: "正则表达式字符类转义不完整" };
      if (next === "d") digit = true;
      else if (next === "w") word = true;
      else if (next === "s") space = true;
      else if (next === "D" || next === "W" || next === "S" || next === "p" || next === "P") unknown = true;
      else literals.add(next);
      if ((next === "p" || next === "P") && pattern[i + 2] === "{") {
        const close = pattern.indexOf("}", i + 3);
        if (close < 0) return { error: "正则表达式字符类未闭合" };
        i = close - 1;
      }
      i += 1;
      continue;
    }
    if (ch === "]") {
      closed = true;
      i += 1;
      break;
    }
    // 范围 a-z（保守展开 ASCII 范围，其余视为未知）
    if (pattern[i + 1] === "-" && pattern[i + 2] !== undefined && pattern[i + 2] !== "]") {
      const rangeEndRaw = pattern[i + 2];
      const isEscapedEnd = rangeEndRaw === "\\";
      const endChar = isEscapedEnd ? pattern[i + 3] : rangeEndRaw;
      if (endChar === undefined) return { error: "正则表达式字符类范围不完整" };
      const startCode = ch.codePointAt(0);
      const endCode = endChar.codePointAt(0);
      if (startCode !== undefined && endCode !== undefined && endCode >= startCode && endCode - startCode <= 128) {
        for (let code = startCode; code <= endCode; code += 1) literals.add(String.fromCodePoint(code));
      } else {
        unknown = true;
      }
      i += isEscapedEnd ? 3 : 2;
      continue;
    }
    literals.add(ch);
  }
  if (!closed) return { error: "正则表达式字符类未闭合（缺少 ]）" };
  return {
    atom: {
      kind: "class",
      classInfo: { literals, digit, word, space, any: negated || unknown, unknown },
    },
    end: i,
  };
}

function atomMatchesChar(atom: AtomDesc, char: string): boolean {
  if (!char) return false;
  switch (atom.kind) {
    case "dot":
      return char !== "\n";
    case "literal":
      return atom.literal === char;
    case "digit":
      return /\d/.test(char);
    case "word":
      return /\w/.test(char);
    case "space":
      return /\s/.test(char);
    case "notDigit":
      return !/\d/.test(char);
    case "notWord":
      return !/\w/.test(char);
    case "notSpace":
      return !/\s/.test(char);
    case "unknown":
      return true;
    case "class": {
      const info = atom.classInfo;
      if (!info) return true;
      if (info.any) return true;
      if (info.literals.has(char)) return true;
      if (info.digit && /\d/.test(char)) return true;
      if (info.word && /\w/.test(char)) return true;
      if (info.space && /\s/.test(char)) return true;
      return false;
    }
    default:
      return false;
  }
}

const OVERLAP_SAMPLE_CHARS = ["0", "a", "A", "_", " ", "!", "\n", "中"];

/** 两个原子是否可能匹配同一个字符（用于拒绝相邻重叠的无限量词） */
function atomsOverlap(a: AtomDesc, b: AtomDesc): boolean {
  if (a.kind === "boundary" || b.kind === "boundary") return false;
  if (a.kind === "group") {
    if (!a.first || a.first.length === 0) return false;
    return a.first.some((item) => atomsOverlap(item, b));
  }
  if (b.kind === "group") return atomsOverlap(b, a);
  if (a.kind === "dot" || b.kind === "dot" || a.kind === "unknown" || b.kind === "unknown") return true;
  const literalA = a.kind === "literal" ? new Set([a.literal ?? ""]) : a.kind === "class" ? a.classInfo?.literals : null;
  const literalB = b.kind === "literal" ? new Set([b.literal ?? ""]) : b.kind === "class" ? b.classInfo?.literals : null;
  if (literalA) {
    for (const char of literalA) if (atomMatchesChar(b, char)) return true;
  }
  if (literalB) {
    for (const char of literalB) if (atomMatchesChar(a, char)) return true;
  }
  return OVERLAP_SAMPLE_CHARS.some((char) => atomMatchesChar(a, char) && atomMatchesChar(b, char));
}

interface SequenceInfo {
  /** 含任意量词、交替或嵌套风险（用于外层量词判定） */
  risky: boolean;
  hasAlternation: boolean;
  firstAtoms: AtomDesc[];
  /** 整个序列是否可能匹配空串（含空分组 / 零宽断言 / 可空选项） */
  nullable: boolean;
  /** 序列里是否存在会消费字符的原子 */
  consumes: boolean;
  /** 序列开头就可能出现的无限量词原子（与父序列前一个量词相邻） */
  leadingAtoms: AtomDesc[];
  /** 序列末尾仍活跃的无限量词原子（可与后续量词相邻） */
  exitAtoms: AtomDesc[];
}

type SequenceParse =
  | { ok: true; info: SequenceInfo; next: number }
  | { ok: false; error: string };

function pushUniqueAtoms(target: AtomDesc[], items: AtomDesc[]): void {
  for (const item of items) {
    if (!target.includes(item)) target.push(item);
  }
}

/**
 * 保守结构分析：逐层解析分组 / 字符类 / 量词，拒绝无法证明安全的复杂量词结构：
 *  - 嵌套分组里的量词 / 交替：外层量词只能是有上界的 0/1 次（如 `?`）
 *  - 相邻且可能匹配同一字符的无限量词（如 `a*a*`、`.*.*`），
 *    零宽结构 / 空分组 / 环视 / 可空分组不会切断相邻关系；
 *    可空分组内部末尾的无限量词也会合并回父序列继续参与相邻判定。
 */
function parseRegexSequence(pattern: string, start: number, inGroup: boolean): SequenceParse {
  let i = start;
  let risky = false;
  let hasAlternation = false;
  let anyBranchNullable = false;
  let branchNullable = true;
  let consumes = false;
  const firstAtoms: AtomDesc[] = [];
  let branchAtStart = true;
  /** 当前分支末尾仍活跃的无限量词原子（可空/零宽结构不会清空它） */
  let activeUnbounded: AtomDesc[] = [];
  /** 当前分支开头就可能出现的无限量词原子 */
  let branchLeading: AtomDesc[] = [];
  let anyBranchLeading: AtomDesc[] = [];
  let anyBranchExit: AtomDesc[] = [];
  let leadingClosed = false;

  const recordFirst = (atom: AtomDesc, zeroWidthOnly: boolean, matchesNothing = false) => {
    // 零宽结构 / 空分组不消耗字符，分组首字符取它后面的真实原子
    if (zeroWidthOnly || matchesNothing) return;
    if (branchAtStart) {
      firstAtoms.push(atom);
      branchAtStart = false;
    }
  };

  const finishBranch = () => {
    anyBranchNullable = anyBranchNullable || branchNullable;
    pushUniqueAtoms(anyBranchLeading, branchLeading);
    pushUniqueAtoms(anyBranchExit, activeUnbounded);
    branchNullable = true;
    branchLeading = [];
    leadingClosed = false;
    activeUnbounded = [];
    branchAtStart = true;
  };

  while (i < pattern.length) {
    const ch = pattern[i] as string;
    if (ch === ")") {
      if (!inGroup) return { ok: false, error: "正则表达式括号不匹配" };
      const leadingAtoms = [...anyBranchLeading];
      pushUniqueAtoms(leadingAtoms, branchLeading);
      const exitAtoms = [...anyBranchExit];
      pushUniqueAtoms(exitAtoms, activeUnbounded);
      return {
        ok: true,
        info: {
          risky,
          hasAlternation,
          firstAtoms,
          nullable: anyBranchNullable || branchNullable,
          consumes,
          leadingAtoms,
          exitAtoms,
        },
        next: i + 1,
      };
    }
    if (ch === "|") {
      hasAlternation = true;
      risky = true;
      finishBranch();
      i += 1;
      continue;
    }

    let atom: AtomDesc;
    let groupInfo: SequenceInfo | null = null;
    if (ch === "(") {
      let j = i + 1;
      let lookaround = false;
      if (pattern[j] === "?") {
        const next = pattern[j + 1];
        if (next === ":") j += 2;
        else if (next === "=" || next === "!") {
          j += 2;
          lookaround = true;
        } else if (next === "<" && (pattern[j + 2] === "=" || pattern[j + 2] === "!")) {
          j += 3;
          lookaround = true;
        } else if (next === "<") {
          const close = pattern.indexOf(">", j + 2);
          if (close < 0) return { ok: false, error: "正则表达式命名分组未闭合" };
          j = close + 1;
        } else {
          j += 2;
        }
      }
      const inner = parseRegexSequence(pattern, j, true);
      if (!inner.ok) return inner;
      groupInfo = inner.info;
      if (groupInfo.risky) risky = true;
      if (groupInfo.hasAlternation) hasAlternation = true;
      atom = lookaround ? { kind: "boundary" } : { kind: "group", first: groupInfo.firstAtoms };
      i = inner.next;
    } else if (ch === "[") {
      const parsed = parseCharClass(pattern, i);
      if ("error" in parsed) return { ok: false, error: parsed.error };
      atom = parsed.atom;
      i = parsed.end;
    } else if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) return { ok: false, error: "正则表达式以反斜杠结尾" };
      if (/[1-9]/.test(next)) {
        return { ok: false, error: "不允许反向引用（如 \\1），可能导致回溯失控" };
      }
      if (next === "k" && pattern[i + 2] === "<") {
        return { ok: false, error: "不允许命名反向引用（\\k<...>），可能导致回溯失控" };
      }
      if (next === "d") atom = { kind: "digit" };
      else if (next === "w") atom = { kind: "word" };
      else if (next === "s") atom = { kind: "space" };
      else if (next === "D") atom = { kind: "notDigit" };
      else if (next === "W") atom = { kind: "notWord" };
      else if (next === "S") atom = { kind: "notSpace" };
      else if (next === "b" || next === "B") atom = { kind: "boundary" };
      else atom = { kind: "literal", literal: next };
      i += 2;
      if ((next === "p" || next === "P") && pattern[i] === "{") {
        const close = pattern.indexOf("}", i);
        if (close < 0) return { ok: false, error: "正则表达式 Unicode 属性未闭合" };
        atom = { kind: "unknown" };
        i = close + 1;
      } else if ((next === "x" || next === "u") && pattern[i] === "{") {
        const close = pattern.indexOf("}", i);
        if (close < 0) return { ok: false, error: "正则表达式转义未闭合" };
        atom = { kind: "unknown" };
        i = close + 1;
      } else if ((next === "x" || next === "u") && /[0-9a-fA-F]/.test(pattern[i] ?? "")) {
        atom = { kind: "unknown" };
        const width = next === "x" ? 2 : 4;
        let consumed = 0;
        while (consumed < width && /[0-9a-fA-F]/.test(pattern[i + consumed] ?? "")) consumed += 1;
        i += consumed;
      }
    } else if (ch === ".") {
      atom = { kind: "dot" };
      i += 1;
    } else if (ch === "^" || ch === "$") {
      atom = { kind: "boundary" };
      i += 1;
    } else if (ch === "*" || ch === "+" || ch === "?" || ch === "{") {
      return { ok: false, error: "正则表达式量词位置不合法" };
    } else {
      atom = { kind: "literal", literal: ch };
      i += 1;
    }

    const atomZeroWidthOnly =
      atom.kind === "boundary" || (atom.kind === "group" && groupInfo !== null && !groupInfo.consumes);
    const atomNullable =
      atom.kind === "boundary" || (atom.kind === "group" && groupInfo !== null ? groupInfo.nullable : false);

    const quant = quantifierAt(pattern, i);
    let effectiveNullable = atomNullable;
    if (quant) {
      if (quant.max !== null && quant.min > quant.max) {
        return { ok: false, error: "正则表达式量词范围不合法" };
      }
      if (atom.kind === "boundary") {
        return { ok: false, error: "零宽断言/边界不能使用量词" };
      }
      i += quant.length;
      risky = true;
      if (atom.kind === "group" && groupInfo && groupInfo.risky) {
        if (!(quant.max !== null && quant.max <= 1)) {
          return {
            ok: false,
            error: "不允许嵌套量词或重复交替分组（如 (a+)+、(a|aa)+、(a+){1,20}），会导致回溯爆炸",
          };
        }
      }
      effectiveNullable = atomNullable || quant.min === 0;
    }

    const matchesNothing = Boolean(quant && quant.max === 0);
    // 本原子可能引入的无限量词：可空/包装分组会把组内开头/结尾的量词状态合并回父序列
    let atomLeading: AtomDesc[] = [];
    let atomExit: AtomDesc[] = [];
    if (!matchesNothing) {
      // 原子自身被无限量词修饰时（字面量或分组），该量词本身要参与相邻重叠判定
      if (quant?.unbounded && !atomZeroWidthOnly) {
        atomLeading = [atom];
        atomExit = [atom];
      }
      // 分组还要把组内开头/结尾可能活跃的无限量词状态合并回父序列
      if (atom.kind === "group" && groupInfo) {
        pushUniqueAtoms(atomLeading, groupInfo.leadingAtoms);
        pushUniqueAtoms(atomExit, groupInfo.exitAtoms);
      }
    }

    // 当前活跃量词与本原子开头可能出现的量词相邻重叠 → 直接拒绝
    for (const previous of activeUnbounded) {
      for (const lead of atomLeading) {
        if (atomsOverlap(previous, lead)) {
          return {
            ok: false,
            error: "不允许相邻重叠的无限量词（含可空分组/零宽结构隔开的情况，如 a*a*、.*.*），会导致回溯爆炸",
          };
        }
      }
    }

    if (!matchesNothing) {
      if (effectiveNullable) {
        // 可空：不切断之前的活跃量词，同时并入本原子末尾仍可能活跃的内部量词
        pushUniqueAtoms(activeUnbounded, atomExit);
      } else {
        // 必选消费字符：切断之前的活跃量词；本原子/分组末尾的内部量词成为新的活跃量词
        activeUnbounded = [...atomExit];
      }
      if (!leadingClosed) {
        pushUniqueAtoms(branchLeading, atomLeading);
      }
      if (!effectiveNullable && !atomZeroWidthOnly) leadingClosed = true;
    }

    branchNullable = branchNullable && effectiveNullable;
    if (!atomZeroWidthOnly && !matchesNothing) consumes = true;
    recordFirst(atom, atomZeroWidthOnly, matchesNothing);
  }

  if (inGroup) return { ok: false, error: "正则表达式括号未闭合" };
  const leadingAtoms = [...anyBranchLeading];
  pushUniqueAtoms(leadingAtoms, branchLeading);
  const exitAtoms = [...anyBranchExit];
  pushUniqueAtoms(exitAtoms, activeUnbounded);
  return {
    ok: true,
    info: {
      risky,
      hasAlternation,
      firstAtoms,
      nullable: anyBranchNullable || branchNullable,
      consumes,
      leadingAtoms,
      exitAtoms,
    },
    next: i,
  };
}

/** 静态确认存在第 1 个捕获组（忽略转义、字符类、非捕获组与环视；命名组按 JS 计数） */
function hasCapturingGroup(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i] as string;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      if (pattern[i + 1] !== "?") return true;
      // (?<name>...) 是命名捕获组；(?<= / ?<! 是环视
      if (pattern[i + 2] === "<" && pattern[i + 3] !== "=" && pattern[i + 3] !== "!") return true;
    }
  }
  return false;
}

/**
 * 校验正则的安全子集：长度、可编译、拒绝反向引用与嵌套量词等高风险结构。
 * 提取规则要求包含捕获组；条件步骤的正则只做匹配，不要求捕获组。
 */
export function validateSafeRegex(
  input: unknown,
  options: { requireCapturingGroup?: boolean } = {},
): { ok: true; pattern: string } | { ok: false; error: string } {
  const pattern = typeof input === "string" ? input : "";
  if (!pattern) return { ok: false, error: "正则表达式不能为空" };
  if (pattern.length > MAX_EXTRACT_PATTERN) {
    return { ok: false, error: `正则表达式不能超过 ${MAX_EXTRACT_PATTERN} 个字符` };
  }
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(pattern)) {
    return { ok: false, error: "正则表达式不能包含换行或控制字符" };
  }
  try {
    new RegExp(pattern);
  } catch (error) {
    return {
      ok: false,
      error: `正则表达式无法编译：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const parsed = parseRegexSequence(pattern, 0, false);
  if (!parsed.ok) return parsed;
  if (options.requireCapturingGroup !== false && !hasCapturingGroup(pattern)) {
    return { ok: false, error: "正则表达式必须包含至少一个捕获组（捕获组 1 为提取值，例如 ([\\d,]+)）" };
  }
  return { ok: true, pattern };
}

/**
 * 校验提取规则的正则：长度、可编译、安全子集。通过时返回原 pattern。
 */
export function validateExtractPattern(
  input: unknown,
): { ok: true; pattern: string } | { ok: false; error: string } {
  return validateSafeRegex(input, { requireCapturingGroup: true });
}

/**
 * 字符串 → 指标数字：去掉千分位逗号与空白，支持小数与正负号。
 * 不能解析时返回 null。
 */
export function parseMetricNumber(raw: unknown): number | null {
  const text = String(raw ?? "")
    .trim()
    .replace(/[,，\s]/g, "");
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function finiteOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeAlert(raw: unknown): ExtractAlert | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const onChange = record.onChange === true;
  const thresholdAbove = finiteOrNull(record.thresholdAbove);
  const thresholdBelow = finiteOrNull(record.thresholdBelow);
  const deltaRaw = finiteOrNull(record.deltaAtLeast);
  const deltaAtLeast = deltaRaw !== null && deltaRaw >= 0 ? deltaRaw : null;
  if (!onChange && thresholdAbove === null && thresholdBelow === null) return undefined;
  return { onChange, thresholdAbove, thresholdBelow, deltaAtLeast };
}

/**
 * 规范化提取规则列表（任务输入、导入、解析共用）：
 * - 数量上限、字段裁剪、kind 校验、正则安全校验
 * - 同一任务内规则名唯一（重复直接报错）
 * - alert 全部为空时省略该字段
 */
export function normalizeExtractRules(value: unknown): ExtractRule[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rules: ExtractRule[] = [];
  const names = new Set<string>();
  const ids = new Set<string>();
  for (const raw of value.slice(0, MAX_EXTRACT_RULES)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    const name = String(record.name ?? "").trim().slice(0, MAX_EXTRACT_NAME);
    if (!name) throw new Error("提取规则名称不能为空");
    if (names.has(name)) throw new Error(`提取规则名称重复：${name}`);
    const kindRaw = String(record.kind ?? "");
    if (kindRaw !== "number" && kindRaw !== "text") {
      throw new Error(`提取规则「${name}」的类型必须是 number 或 text`);
    }
    const validated = validateExtractPattern(record.pattern);
    if (!validated.ok) throw new Error(`提取规则「${name}」：${validated.error}`);
    let id = String(record.id ?? "").trim().slice(0, 40);
    if (!id || ids.has(id)) {
      let candidate = `r_${rules.length + 1}`;
      let suffix = rules.length + 1;
      while (ids.has(candidate)) {
        suffix += 1;
        candidate = `r_${rules.length + 1}_${suffix}`;
      }
      id = candidate;
    }
    const unitRaw = record.unit === null || record.unit === undefined ? "" : String(record.unit).trim();
    const unit = unitRaw ? unitRaw.slice(0, MAX_EXTRACT_UNIT) : undefined;
    // 文本规则忽略 aggregate；数字规则只有显式 sum 才保留（total/非法值按默认 total 省略）
    const aggregate = kindRaw === "number" && record.aggregate === "sum" ? "sum" : undefined;
    // 阈值依据仅累计求和数字规则允许 day；其余情况默认 single（省略）
    const thresholdBasis =
      kindRaw === "number" && aggregate === "sum" && record.thresholdBasis === "day" ? "day" : undefined;
    const alert = normalizeAlert(record.alert);
    if (
      alert &&
      alert.thresholdAbove !== null &&
      alert.thresholdBelow !== null &&
      alert.thresholdBelow >= alert.thresholdAbove
    ) {
      throw new Error(
        `提取规则「${name}」：thresholdBelow（下限）必须小于 thresholdAbove（上限）`,
      );
    }
    ids.add(id);
    names.add(name);
    rules.push({
      id,
      name,
      kind: kindRaw,
      pattern: validated.pattern,
      ...(aggregate ? { aggregate } : {}),
      ...(thresholdBasis ? { thresholdBasis } : {}),
      ...(unit ? { unit } : {}),
      ...(alert ? { alert } : {}),
    });
  }
  return rules.length ? rules : undefined;
}

/** 是否带有不写入 DSL 的附属配置（aggregate / thresholdBasis / unit / alert） */
export function extractRulesHaveAuxiliary(rules: ExtractRule[] | undefined | null): boolean {
  return Boolean(
    rules?.some(
      (rule) =>
        Boolean(rule.aggregate) ||
        Boolean(rule.thresholdBasis) ||
        Boolean(rule.unit) ||
        Boolean(rule.alert && (rule.alert.onChange || rule.alert.thresholdAbove !== null || rule.alert.thresholdBelow !== null)),
    ),
  );
}

/**
 * 在全部回复中从后往前找第一处命中，捕获组 1 为值。
 * 数字规则解析失败视为提取失败（不写指标）。
 */
export function extractRuleFromReplies(
  rule: ExtractRule,
  replies: ReplyLike[],
  fallbackAt = Date.now(),
): ExtractResult {
  let regex: RegExp;
  try {
    regex = new RegExp(rule.pattern);
  } catch (error) {
    return { ok: false, reason: `正则无法编译：${error instanceof Error ? error.message : String(error)}` };
  }
  for (let index = replies.length - 1; index >= 0; index -= 1) {
    const reply = replies[index];
    const text = String(reply?.text ?? "").slice(0, MAX_EXTRACT_INPUT);
    if (!text) continue;
    const match = regex.exec(text);
    if (!match) continue;
    if (match[1] === undefined) {
      return { ok: false, reason: "正则表达式未包含捕获组 1" };
    }
    const raw = match[1];
    const matchedText = String(match[0] ?? raw).slice(0, 200);
    const at = typeof reply?.at === "number" && Number.isFinite(reply.at) ? reply.at : fallbackAt;
    const stepIndex = typeof reply?.stepIndex === "number" ? reply.stepIndex : null;
    if (rule.kind === "number") {
      const valueNum = parseMetricNumber(raw);
      if (valueNum === null) {
        return { ok: false, reason: `捕获值「${raw.slice(0, 40)}」不是有效数字` };
      }
      return { ok: true, value: { raw, matchedText, valueNum, valueText: null, stepIndex, at } };
    }
    return { ok: true, value: { raw, matchedText, valueNum: null, valueText: raw, stepIndex, at } };
  }
  return { ok: false, reason: `回复中未匹配到该规则（检查了 ${replies.length} 条回复）` };
}

export function roundMetric(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** 最新值与更早某个时间点的差值（没有可比较的点时返回 null） */
export function metricChangeAgainst(
  series: Array<{ at: number; valueNum: number | null }>,
  latestAt: number,
  spanMs: number,
): number | null {
  const latest = series.find((point) => point.at === latestAt) ?? null;
  if (!latest || latest.valueNum === null) return null;
  const cutoff = latestAt - spanMs;
  let previous: { valueNum: number | null } | null = null;
  for (const point of series) {
    if (point.at > cutoff) break;
    if (point.valueNum !== null) previous = point;
  }
  if (!previous || previous.valueNum === null) return null;
  return roundMetric(latest.valueNum - previous.valueNum);
}

/**
 * 判定一次新指标是否触发告警：
 * - changed：onChange 开启且与上一次值不同（数字受 deltaAtLeast 限制）
 * - threshold：数字越过高/低阈值
 */
export interface MetricAlertOptions {
  /** 阈值比较使用的数值（当日累计口径时传入）；不传则用本次提取值 */
  thresholdValue?: number | null;
}

export function evaluateMetricAlert(
  rule: ExtractRule,
  previous: MetricValueLike | null,
  current: MetricValueLike,
  options: MetricAlertOptions = {},
): MetricAlertResult {
  const alert = rule.alert;
  const result: MetricAlertResult = { changed: false, delta: null, threshold: null };
  if (!alert) return result;

  if (previous && previous.valueNum !== null && current.valueNum !== null) {
    result.delta = roundMetric(current.valueNum - previous.valueNum);
  }

  if (alert.onChange) {
    if (rule.kind === "number") {
      if (previous && previous.valueNum !== null && current.valueNum !== null && result.delta !== null) {
        const minDelta = alert.deltaAtLeast ?? 0;
        result.changed = result.delta !== 0 && Math.abs(result.delta) >= minDelta;
      }
    } else if (previous && previous.valueText !== null && current.valueText !== null) {
      result.changed = previous.valueText !== current.valueText;
    }
  }

  const thresholdValue = options.thresholdValue !== undefined ? options.thresholdValue : current.valueNum;
  if (rule.kind === "number" && thresholdValue !== null) {
    if (alert.thresholdAbove !== null && thresholdValue > alert.thresholdAbove) {
      result.threshold = "above";
    } else if (alert.thresholdBelow !== null && thresholdValue < alert.thresholdBelow) {
      result.threshold = "below";
    }
  }
  return result;
}

export interface MetricSeriesGroup {
  taskId: number;
  targetKey: string;
  ruleId: string;
  series: MetricPoint[];
  latest: MetricPoint;
  dayChange: number | null;
  weekChange: number | null;
}

/**
 * 按 (任务, 目标 key, 规则) 分组指标点并计算较昨日 / 较上周变化。
 * 多目标任务按 target_key 分别成组，不把不同目标的最后一条混在一起比较。
 */
export function groupMetricsByTarget(points: MetricPoint[]): MetricSeriesGroup[] {
  const sorted = points.slice().sort((a, b) => a.at - b.at || a.id - b.id);
  const grouped = new Map<string, MetricPoint[]>();
  for (const point of sorted) {
    const key = `${point.taskId}\u0000${point.targetKey}\u0000${point.ruleId}`;
    const list = grouped.get(key);
    if (list) list.push(point);
    else grouped.set(key, [point]);
  }
  return [...grouped.values()]
    .map((series) => {
      const latest = series[series.length - 1];
      return {
        taskId: latest.taskId,
        targetKey: latest.targetKey,
        ruleId: latest.ruleId,
        series,
        latest,
        dayChange: metricChangeAgainst(series, latest.at, 86_400_000),
        weekChange: metricChangeAgainst(series, latest.at, 7 * 86_400_000),
      };
    })
    .sort(
      (a, b) =>
        a.taskId - b.taskId ||
        a.ruleId.localeCompare(b.ruleId) ||
        a.targetKey.localeCompare(b.targetKey),
    );
}

/** 指标告警共享节流键：同一任务同一规则的变化/阈值告警共用一个 1 小时窗口 */
export function metricAlertThrottleKey(taskId: number, ruleId: string): string {
  return `notify:metric_alert:task:${taskId}:rule:${ruleId}:at`;
}

/** 单次判定只发一种告警：阈值告警优先于变化告警 */
export function chooseMetricAlert(decision: MetricAlertResult): "threshold" | "changed" | null {
  if (decision.threshold) return "threshold";
  if (decision.changed) return "changed";
  return null;
}

export interface MetricAlertSubscriptions {
  changed: boolean;
  threshold: boolean;
}

/**
 * 按用户通知订阅选择最终告警类型：
 * 阈值已订阅且满足时优先阈值；否则回退到已订阅的变化告警。
 */
export function selectMetricAlert(
  decision: MetricAlertResult,
  subscribed: MetricAlertSubscriptions,
): "threshold" | "changed" | null {
  if (decision.threshold && subscribed.threshold) return "threshold";
  if (decision.changed && subscribed.changed) return "changed";
  return null;
}

/** 有其它待办工作时，指标清理只用 tickDeadline 减去预留时间的那一段 */
export function metricPruneDeadline(
  tickDeadline: number,
  hasOtherWork: boolean,
  reserveMs: number,
): number {
  if (!hasOtherWork) return tickDeadline;
  return tickDeadline - Math.max(0, reserveMs);
}

/** 指标原始点下一次需要维护（最早一条过期）的时间；没有数据时为 null */
export function nextMetricMaintenanceAt(oldestMetricAt: number | null): number | null {
  if (oldestMetricAt === null || !Number.isFinite(oldestMetricAt) || oldestMetricAt <= 0) return null;
  return oldestMetricAt + METRIC_RETENTION_MS;
}

export interface MetricPruneStore {
  pruneMetrics(before: number, limit: number): number;
}

/**
 * 在 tick 剩余预算内循环清理过期指标点，直到清空或预算用完。
 * 单批最多 `batchSize`（默认 200）行；返回本次实际删除总数。
 */
export function pruneMetricsUntilDone(
  store: MetricPruneStore,
  now: number,
  deadline: number,
  options: {
    batchSize?: number;
    retentionMs?: number;
    nowFn?: () => number;
    maxBatches?: number;
  } = {},
): number {
  const batchSize = Math.max(1, Math.min(METRIC_PRUNE_BATCH, Math.floor(options.batchSize ?? METRIC_PRUNE_BATCH)));
  const retentionMs = options.retentionMs ?? METRIC_RETENTION_MS;
  const nowFn = options.nowFn ?? Date.now;
  const maxBatches = Math.max(1, Math.floor(options.maxBatches ?? METRIC_PRUNE_MAX_BATCHES_PER_RUN));
  let total = 0;
  for (let round = 0; round < maxBatches; round += 1) {
    if (nowFn() >= deadline) break;
    const removed = store.pruneMetrics(now - retentionMs, batchSize);
    total += removed;
    if (removed < batchSize) break;
  }
  return total;
}

/** 指标值展示文本（带单位） */
export function formatMetricValue(
  rule: Pick<ExtractRule, "kind" | "unit">,
  value: MetricValueLike,
): string {
  if (rule.kind === "number") {
    if (value.valueNum === null) return "—";
    const text = String(roundMetric(value.valueNum));
    return rule.unit ? `${text} ${rule.unit}` : text;
  }
  if (value.valueText === null) return "—";
  return rule.unit ? `${value.valueText} ${rule.unit}` : value.valueText;
}


export interface MetricOrchestrationOutcome {
  targetKey: string;
  targetLabel: string;
  cancelled?: boolean;
  /** tick 预算不足未执行该目标：不产生提取失败日志 */
  skipped?: boolean;
  replies: ReplyLike[];
}

export interface MetricOrchestrationStore {
  getTask(taskId: number): Task | null;
  lastMetric(taskId: number, targetKey: string, ruleId: string): MetricPoint | null;
  insertMetric(entry: Omit<MetricPoint, "id">): MetricPoint;
  sumMetricValues(taskId: number, targetKey: string, ruleId: string, since: number, until: number): number;
}

export interface MetricOrchestrationDeps {
  store: MetricOrchestrationStore;
  notify: (
    type: "metric_changed" | "metric_threshold",
    payload: { title: string; text: string; card?: DigestCard; task: Task },
    options: { throttleKey: string; deadline?: number },
  ) => Promise<boolean>;
  subscriptions: MetricAlertSubscriptions;
  logId: number | null;
  deadline?: number;
  now?: () => number;
  /** 任务时区偏移（当日累计阈值依据按它划分本地日，默认 8） */
  timezone?: number;
}

export interface MetricOrchestrationSummary {
  stored: MetricPoint[];
  matched: number;
  failed: number;
  alerts: Array<{ type: "metric_changed" | "metric_threshold"; delivered: boolean; throttleKey: string }>;
  /** 提取过程与结果日志行，由调用方并入任务执行日志的 detail */
  logLines: string[];
}

/**
 * 执行结果 → 按目标/规则提取 → 指标落库 → 告警判定与通知 → 记录日志行。
 * 从 Agent 抽出便于测试完整编排链路；提取失败记入 logLines，不抛出、不单独写日志。
 */
export async function processTaskMetrics(
  task: Task,
  outcomes: MetricOrchestrationOutcome[],
  deps: MetricOrchestrationDeps,
): Promise<MetricOrchestrationSummary> {
  const summary: MetricOrchestrationSummary = { stored: [], matched: 0, failed: 0, alerts: [], logLines: [] };
  const rules = task.extractRules ?? [];
  if (!rules.length) return summary;
  const now = deps.now ?? (() => Date.now());
  const multiTarget = outcomes.length > 1;
  const prefixOf = (item: MetricOrchestrationOutcome) =>
    multiTarget ? `[${item.targetLabel}] ` : "";

  for (const item of outcomes) {
    if (item.cancelled || item.skipped) continue;
    for (const rule of rules) {
      if (!deps.store.getTask(task.id)) return summary;
      const atNow = now();
      const extracted = extractRuleFromReplies(rule, item.replies ?? [], atNow);
      const prefix = prefixOf(item);
      if (!extracted.ok) {
        summary.failed += 1;
        summary.logLines.push(`! ${prefix}「${rule.name}」：${extracted.reason}【失败】`);
        continue;
      }
      const value = extracted.value;
      const at = value.at ?? atNow;
      const previous = deps.store.lastMetric(task.id, item.targetKey, rule.id);
      const point = deps.store.insertMetric({
        taskId: task.id,
        targetKey: item.targetKey,
        ruleId: rule.id,
        ruleName: rule.name,
        valueNum: value.valueNum,
        valueText: value.valueText,
        raw: value.raw.slice(0, 200),
        at,
        logId: deps.logId,
      });
      summary.stored.push(point);
      summary.matched += 1;
      const stepSuffix = value.stepIndex !== null ? `，步骤 ${value.stepIndex + 1}` : "";
      const cumulativeTotal =
        rule.kind === "number" && rule.aggregate === "sum" && value.valueNum !== null
          ? roundMetric(
              deps.store.sumMetricValues(
                task.id,
                item.targetKey,
                rule.id,
                0,
                Number.MAX_SAFE_INTEGER,
              ),
            )
          : null;
      if (cumulativeTotal !== null && value.valueNum !== null) {
        const unitSuffix = rule.unit ? ` ${rule.unit}` : "";
        const singleText = `${value.valueNum >= 0 ? "+" : ""}${roundMetric(value.valueNum)}${unitSuffix}`;
        summary.logLines.push(
          `· ${prefix}「${rule.name}」= ${formatMetricValue(rule, { valueNum: cumulativeTotal, valueText: null })}（累计，本次 ${singleText}；匹配「${value.matchedText}」${stepSuffix}）`,
        );
      } else {
        summary.logLines.push(
          `· ${prefix}「${rule.name}」= ${formatMetricValue(rule, point)}（匹配「${value.matchedText}」${stepSuffix}）`,
        );
      }
      if (!rule.alert) continue;

      const thresholdBasis =
        rule.kind === "number" && rule.aggregate === "sum" && rule.thresholdBasis === "day"
          ? ("day" as const)
          : ("single" as const);
      let dayThresholdValue: number | null = null;
      if (thresholdBasis === "day" && value.valueNum !== null) {
        const timezone = deps.timezone ?? 8;
        const currentNow = now();
        const dayStart = localDayStart(currentNow, timezone);
        const dayEnd = dayStart + 86_400_000;
        const summed = deps.store.sumMetricValues(
          task.id,
          item.targetKey,
          rule.id,
          dayStart,
          dayEnd - 1,
        );
        // 本次点按 at 落库；若回复时间戳不在当前本地日，仍显式把本次值计入判定
        dayThresholdValue =
          at >= dayStart && at < dayEnd ? roundMetric(summed) : roundMetric(summed + value.valueNum);
      }
      const decision = evaluateMetricAlert(
        rule,
        previous ? { valueNum: previous.valueNum, valueText: previous.valueText } : null,
        { valueNum: value.valueNum, valueText: value.valueText },
        thresholdBasis === "day" && dayThresholdValue !== null
          ? { thresholdValue: dayThresholdValue }
          : {},
      );
      const kind = selectMetricAlert(decision, deps.subscriptions);
      if (!kind) continue;
      let totalText: string | null = null;
      let todayText: string | null = null;
      if (rule.kind === "number" && rule.aggregate === "sum" && value.valueNum !== null) {
        const timezone = deps.timezone ?? 8;
        let todaySum: number;
        if (thresholdBasis === "day" && dayThresholdValue !== null) {
          todaySum = dayThresholdValue;
        } else {
          const currentNow = now();
          const dayStart = localDayStart(currentNow, timezone);
          const dayEnd = dayStart + 86_400_000;
          const summed = deps.store.sumMetricValues(
            task.id,
            item.targetKey,
            rule.id,
            dayStart,
            dayEnd - 1,
          );
          todaySum =
            at >= dayStart && at < dayEnd ? roundMetric(summed) : roundMetric(summed + value.valueNum);
        }
        const lifetimeSum =
          cumulativeTotal ??
          deps.store.sumMetricValues(
            task.id,
            item.targetKey,
            rule.id,
            0,
            Number.MAX_SAFE_INTEGER,
          );
        totalText = formatMetricValue(rule, { valueNum: roundMetric(lifetimeSum), valueText: null });
        todayText = formatMetricValue(rule, { valueNum: todaySum, valueText: null });
      }
      const throttleKey = metricAlertThrottleKey(task.id, rule.id);
      const options = {
        throttleKey,
        ...(deps.deadline !== undefined ? { deadline: deps.deadline } : {}),
      };
      const currentText = formatMetricValue(rule, point);
      const thresholdActualText =
        thresholdBasis === "day" && dayThresholdValue !== null
          ? formatMetricValue(rule, { valueNum: dayThresholdValue, valueText: null })
          : currentText;
      const unitSuffix = rule.unit ? ` ${rule.unit}` : "";
      const previousText = previous ? formatMetricValue(rule, previous) : "—";
      const deltaText =
        decision.delta !== null
          ? `${decision.delta > 0 ? "+" : ""}${roundMetric(decision.delta)}${unitSuffix}`
          : "";
      const content = (alertKind: typeof kind) => {
        const threshold = alertKind === "threshold" ? decision.threshold : null;
        const limit = threshold === "above" ? rule.alert?.thresholdAbove : rule.alert?.thresholdBelow;
        return buildMetricAlertContent({
          kind: alertKind === "threshold" ? "metric_threshold" : "metric_changed",
          taskName: task.name,
          taskId: task.id,
          ruleName: rule.name,
          targetLabel: item.targetLabel,
          currentText,
          previousText,
          deltaText,
          threshold:
            threshold && limit !== undefined && limit !== null
              ? { side: threshold, limitText: `${limit}${unitSuffix}` }
              : null,
          thresholdBasis: alertKind === "threshold" ? thresholdBasis : undefined,
          thresholdActualText: alertKind === "threshold" ? thresholdActualText : undefined,
          totalText,
          todayText,
        });
      };

      const isThreshold = kind === "threshold";
      const built = content(kind);
      const delivered = await deps.notify(isThreshold ? "metric_threshold" : "metric_changed", { ...built, task }, options);
      summary.alerts.push({ type: isThreshold ? "metric_threshold" : "metric_changed", delivered, throttleKey });
      summary.logLines.push(
        `! ${prefix}「${rule.name}」：${built.card.summary ?? built.title}（${delivered ? "已通知" : "未通知"}）【${isThreshold ? "阈值告警" : "变化告警"}】`,
      );
    }
  }
  return summary;
}
