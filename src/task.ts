/**
 * 任务输入规范化 + 去重指纹（纯函数，方便单测）。
 *
 * 这里集中做「边界收敛」：所有来自 HTTP / 触发消息的字段都在这里被裁剪，
 * 避免超长字符串、非法类型、越界数字进数据库或进调度。
 */
import type { Schedule, Step, Target, Task, TaskInput } from "./types";
import { defaultName, targetIdentityKey } from "./schedule/dsl";

const MAX_NAME = 80;
const MAX_HANDLE = 80;
const MAX_STEP_TEXT = 500;
const MAX_KEYWORDS = 20;
const MAX_GROUP = 20;
/** interval 上限：7 天（与 time.ts 的 MAX_INTERVAL_MINUTES 保持一致） */
const MAX_INTERVAL_MINUTES = 7 * 24 * 60;
/** 执行超时上限：与执行器 taskBudgetMs/executeTask 的 90 秒保持一致 */
const MAX_TIMEOUT_SECONDS = 90;
/** 执行后延迟删除的上限：1 小时（与界面一致） */
const MAX_DELETE_AFTER_SECONDS = 3600;

function clampText(value: unknown, max: number): string {
  return String(value ?? "").slice(0, max);
}

/**
 * 数字字段统一收敛：非有限值（"abc"、NaN、Infinity）回落到默认值。
 */
function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

/** 目标去重（username / id + 生效话题）并限制数量 */
function dedupeTargets(targets: Target[], inheritedThreadId?: number | null): Target[] {
  const seen = new Set<string>();
  const result: Target[] = [];
  for (const target of targets) {
    if (!target || (!target.id && !target.username)) continue;
    const key = targetIdentityKey(target, inheritedThreadId);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(target);
    if (result.length >= 8) break;
  }
  return result;
}

function normalizeTarget(input: TaskInput | Task): Target {
  const kind = input.target?.kind;
  const safeKind = kind === "channel" || kind === "chat" || kind === "user" ? kind : "user";
  return {
    kind: safeKind,
    id: clampText(input.target?.id, MAX_HANDLE).trim(),
    title: input.target?.title ? clampText(input.target.title, MAX_HANDLE) : undefined,
    username: input.target?.username ? clampText(input.target.username, MAX_HANDLE) : undefined,
    accessHash: input.target?.accessHash ? clampText(input.target.accessHash, 32) : undefined,
    threadId:
      Number.isFinite(Number(input.target?.threadId)) && Number(input.target?.threadId) > 0
        ? Math.floor(Number(input.target?.threadId))
        : undefined,
    peerKind: ["bot", "user", "group", "channel"].includes(String(input.target?.peerKind))
      ? (input.target?.peerKind as Target["peerKind"])
      : undefined,
  };
}

export function normalizeTaskInput(input: TaskInput | Task): TaskInput {
  const schedule = { ...input.schedule };
  // 未知 kind（导入/旧数据）先收敛成 daily，后面才能拿到默认时间
  if (!["daily", "window", "interval", "once"].includes(String(schedule.kind))) schedule.kind = "daily";
  if (schedule.kind === "daily" || schedule.kind === "window" || schedule.kind === "once") {
    schedule.time = schedule.time || "09:00";
  }
  if (schedule.kind === "window" && !schedule.windowEnd) schedule.windowEnd = schedule.time ?? "10:00";
  if (schedule.kind === "interval") {
    // 取整：指令往返（每N分 / 每N小时）只接受整数分钟
    schedule.intervalMinutes = Math.round(clampNumber(schedule.intervalMinutes, 1, MAX_INTERVAL_MINUTES, 60));
  }
  // window 的随机时刻已经在窗口内铺开，jitter 不叠加（归一化层清掉，避免指令往返/展示带出无效值）
  schedule.jitterSeconds = schedule.kind === "window" ? 0 : clampNumber(schedule.jitterSeconds, 0, 3600, 0);

  const steps = (Array.isArray(input.steps) ? input.steps : [])
    .slice(0, 20)
    .map((step) => {
      if (step.type === "wait") {
        return { type: "wait" as const, seconds: clampNumber(step.seconds, 0, 600, 3) };
      }
      if (step.type === "random") {
        return {
          type: "random" as const,
          options: (Array.isArray(step.options) ? step.options : []).slice(0, 10).map((item) => clampText(item, MAX_STEP_TEXT)).filter(Boolean),
        };
      }
      if (step.type === "click") {
        return {
          type: "click" as const,
          text: clampText(step.text, MAX_STEP_TEXT),
          row: Number.isFinite(Number(step.row)) ? Math.max(0, Math.min(50, Number(step.row))) : undefined,
          column: Number.isFinite(Number(step.column)) ? Math.max(0, Math.min(50, Number(step.column))) : undefined,
        };
      }
      if (step.type === "number") return { type: "number" as const, value: clampText(step.value, 20) };
      return { type: "text" as const, text: clampText(step.text, MAX_STEP_TEXT) };
    })
    .filter((step) => {
      if (step.type === "text") return Boolean(step.text && step.text.trim());
      if (step.type === "random") return (step.options ?? []).length > 0;
      if (step.type === "number") return !!step.value;
      return true;
    });

  const threadId = Number(input.threadId);
  const effectiveThreadId = Number.isFinite(threadId) && threadId > 0 ? threadId : null;

  const targets = dedupeTargets(
    [
      normalizeTarget(input),
      ...((Array.isArray(input.targets) ? input.targets : []).map((target) =>
        normalizeTarget({ ...input, target } as TaskInput),
      )),
    ],
    effectiveThreadId,
  );

  return {
    name: clampText(input.name, MAX_NAME).trim() || "未命名任务",
    nameAuto: input.nameAuto === true,
    enabled: input.enabled !== false,
    target: targets[0] ?? normalizeTarget(input),
    targets: targets.length > 1 ? targets : undefined,
    threadId: effectiveThreadId,
    schedule,
    steps,
    successKeywords: (Array.isArray(input.successKeywords) ? input.successKeywords : [])
      .slice(0, MAX_KEYWORDS)
      .map((keyword) => clampText(keyword, 60).trim())
      .filter(Boolean),
    timeoutSeconds: clampNumber(input.timeoutSeconds, 5, MAX_TIMEOUT_SECONDS, 30),
    stepDelaySeconds: clampNumber(input.stepDelaySeconds, 0, 60, 3),
    deleteAfterSeconds: clampNumber(input.deleteAfterSeconds, 0, MAX_DELETE_AFTER_SECONDS, 0),
    cleanupPrevious: input.cleanupPrevious !== false,
    autoRetry: input.autoRetry === true,
    group: clampText(input.group, MAX_GROUP).trim() || undefined,
    source: input.source ?? "ui",
    nextRunAt: input.nextRunAt ?? null,
    lastRunAt: input.lastRunAt ?? null,
    lastResult: input.lastResult ?? null,
    lastMessage: input.lastMessage ?? null,
  };
}

/**
 * 把「补全后的目标」写回任务的正确位置（纯函数）。
 *
 * 多目标任务里每个目标都会在运行时补 username / title / accessHash，
 * 但**只有主目标能写 target 字段**，其余必须写回 targets[i]，
 * 否则第 2 个目标会被当成主目标覆盖掉（还会按它改任务名）。
 */
export function applyTargetPatch(
  task: Task,
  index: number,
  patch: Target,
  options: { renameTo?: string | null } = {},
): Partial<TaskInput> {
  const targets = task.targets && task.targets.length > 1 ? task.targets : null;
  const isPrimary = !targets || index <= 0;

  if (isPrimary) {
    return {
      target: patch,
      ...(targets ? { targets: [patch, ...targets.slice(1)] } : {}),
      ...(options.renameTo ? { name: options.renameTo } : {}),
    };
  }

  const nextTargets = targets.slice();
  nextTargets[index] = patch;
  return { targets: nextTargets };
}

/**
 * 目标补全出显示名后，要不要把任务名一起改？
 *
 * - `nameAuto === true`：名字本来就是系统按目标生成的 → 可以改
 * - `nameAuto === false`：用户自己起的 → **永远不动**（哪怕名字恰好以旧目标开头）
 * - 老数据没有标记：只有名字仍等于「当前目标 + 动作」算出来的默认名时才改，
 *   这样手动改过名字的老任务也不会被覆盖
 */
export function shouldAutoRename(task: Pick<Task, "name" | "nameAuto" | "target" | "steps">): boolean {
  if (typeof task.nameAuto === "boolean") return task.nameAuto;
  return task.name === defaultName(task.target, task.steps ?? []);
}

/**
 * 把解析结果合并回原目标：解析结果负责补全 id / username / title / accessHash / peerKind，
 * 原目标上的目标级话题（threadId）必须保留，否则 `@group#12` 这类目标会在补全后丢掉话题。
 */
export function mergeResolvedTarget(current: Target, resolved: Target): Target {
  const accessHash = resolved.accessHash ?? current.accessHash;
  const peerKind = resolved.peerKind ?? current.peerKind;
  return {
    ...resolved,
    id: resolved.id || current.id,
    username: resolved.username ?? current.username,
    title: resolved.title ?? current.title,
    ...(accessHash ? { accessHash } : {}),
    ...(peerKind ? { peerKind } : {}),
    ...(current.threadId ? { threadId: current.threadId } : {}),
  };
}

/**
 * 主目标补全后同步写回 `target` 与 `targets[0]`：多目标任务第一项必须与主目标保持同一身份，
 * 否则规范化时会因新旧 username/id 不同把同一账号当成两个目标重复执行；附加目标保持原样。
 */
export function syncPrimaryTarget(input: TaskInput, primary: Target): TaskInput {
  if (!Array.isArray(input.targets) || !input.targets.length) {
    return { ...input, target: primary };
  }
  return { ...input, target: primary, targets: [primary, ...input.targets.slice(1)] };
}

/**
 * 按 `(username || id) + threadId` 合并现有目标的元信息，只补缺、不覆盖新值。
 */
export function preserveTargetMeta(next: Target, known: Target[]): Target {
  const baseKey = (target: Target) => (target?.username || target?.id || "").toLowerCase();
  const keyOf = (target: Target) => `${baseKey(target)}#${target?.threadId ?? ""}`;
  // 先按「句柄 + 话题」精确匹配；只改话题时退回到句柄匹配（私有目标仍能找回 accessHash）
  const match = known.find((item) => item && keyOf(item) === keyOf(next)) ?? known.find((item) => item && baseKey(item) === baseKey(next));
  if (!match) return next;
  return {
    ...next,
    kind: next.kind === "user" && match.kind !== "user" ? match.kind : next.kind,
    title: next.title ?? match.title,
    accessHash: next.accessHash ?? match.accessHash,
    peerKind: next.peerKind ?? match.peerKind,
  };
}

/** 导出的任务：去掉运行态字段，只保留可重建的配置 */
export function taskToExport(task: Task): TaskInput {
  return {
    name: task.name,
    nameAuto: task.nameAuto,
    enabled: task.enabled,
    target: task.target,
    targets: task.targets,
    threadId: task.threadId,
    schedule: task.schedule,
    steps: task.steps,
    successKeywords: task.successKeywords,
    timeoutSeconds: task.timeoutSeconds,
    stepDelaySeconds: task.stepDelaySeconds,
    deleteAfterSeconds: task.deleteAfterSeconds,
    cleanupPrevious: task.cleanupPrevious,
    autoRetry: task.autoRetry === true,
    group: task.group,
    source: task.source,
  };
}

/** 执行前是否清理上一次的消息：全局总开关与任务开关任一关闭就不清理 */
export function shouldCleanupPrevious(
  globalEnabled: boolean | undefined,
  taskEnabled: boolean | undefined,
): boolean {
  return globalEnabled !== false && taskEnabled !== false;
}

/**
 * 是否需要把旧版不含话题的 sent key 迁到新 key。
 *
 * 旧 key 无法判断消息属于哪个话题；只要当前有效话题非空，就不能消费它，
 * 否则第一次在新话题执行时可能清理到另一个话题里的历史消息。
 */
export function shouldMigrateLegacySentKey(input: {
  hasNewKey: boolean;
  effectiveThreadId?: number | null;
  targetKey: string;
  legacyKey: string;
}): boolean {
  return !input.hasNewKey && !input.effectiveThreadId && input.legacyKey !== input.targetKey;
}

/**
 * 判定"是不是同一个任务"用的指纹（不含 name，name 单独比较）。
 * 故意不含 autoRetry：触发配置重发、导入等场景必须稳定命中已有任务防连发，
 * 开关被去重吞掉时 createTask 会记 warn 日志并返回 existing，用户可见可纠正。
 */
export function taskFingerprint(input: {
  target?: Target | null;
  targets?: Target[] | null;
  schedule?: Schedule | null;
  steps?: Step[] | null;
  threadId?: number | null;
}): string {
  // 多目标任务要连附加目标一起算，否则「主目标相同、附加目标不同」会被误判成重复
  const targetsKey = (input.targets ?? [])
    .map((target) => targetIdentityKey(target, input.threadId))
    .join(",");
  return [
    targetIdentityKey(input.target, input.threadId),
    targetsKey,
    JSON.stringify(input.schedule ?? {}),
    JSON.stringify(input.steps ?? []),
  ].join("|");
}
