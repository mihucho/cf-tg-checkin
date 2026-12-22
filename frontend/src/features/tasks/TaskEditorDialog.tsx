import { Children, createElement, useEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from "react";
import { refreshState } from "@/app/actions";
import { api } from "@/app/api";
import { closeModal, copyText, openModal, toast, withLoading } from "@/app/feedback";
import { peerKindLabel, targetLabel } from "@/app/format";
import { Icon } from "@/app/icons";
import type { Task, TaskSchedule, TaskStep, Target, TemplatePackage } from "@/app/types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { buildRetryPolicyPayload } from "./retry";
import { taskGroupNames } from "./group";
import {
  buildExtractRulesPayload,
  defaultExtractRule,
  EXTRACT_PRESETS,
  extractRuleDrafts,
  fromExtractRule,
  ruleFromPreset,
  testExtractRule,
  type ExtractRuleModel,
} from "./extract";
import {
  deleteTemplate,
  refreshTemplateLibrary,
  useTemplateLibrary,
} from "./templates";

const STEP_TYPES = [
  { value: "text", label: "发送文本" },
  { value: "random", label: "随机文本" },
  { value: "click", label: "点击按钮" },
  { value: "number", label: "发送数字" },
  { value: "wait", label: "等待" },
  { value: "branch", label: "条件" },
];

const MAX_BRANCH_STEPS = 5;

const BRANCH_CONDITIONS = [
  { value: "contains", label: "回复包含" },
  { value: "notContains", label: "回复不包含" },
  { value: "regex", label: "回复匹配正则" },
  { value: "buttonExists", label: "当前按钮包含" },
];

const BRANCH_ACTIONS = [
  { value: "stop-ok", label: "判成功并停止" },
  { value: "stop-fail", label: "判失败并停止" },
  { value: "click", label: "点指定按钮后继续" },
  { value: "send", label: "发指定文本后继续" },
  { value: "retry-task", label: "稍后重试整任务" },
  { value: "skip-next", label: "跳过下一步" },
];

const DEFAULT_RETRY_ON = ["timeout", "no-reply", "button-missing", "busy"];
const RETRY_ON_OPTIONS = [
  { value: "timeout", label: "超时" },
  { value: "no-reply", label: "无回复" },
  { value: "button-missing", label: "按钮缺失" },
  { value: "busy", label: "繁忙 / FloodWait" },
  { value: "rejected", label: "被拒绝" },
  { value: "auth", label: "会话失效" },
  { value: "config", label: "配置错误" },
  { value: "any", label: "任意失败（any）" },
];

const SCHEDULE_KINDS = [
  { value: "daily", label: "每天定时" },
  { value: "window", label: "时间窗口" },
  { value: "interval", label: "周期循环" },
  { value: "once", label: "仅一次" },
];

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function timeValue(value: unknown): string {
  const text = String(value || "").trim();
  if (/^\d{1,2}:\d{2}/.test(text)) {
    const [h, m] = text.split(":");
    return `${String(h).padStart(2, "0")}:${m.slice(0, 2)}`;
  }
  return "";
}

function splitLines(value: unknown): string[] {
  return String(value || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

interface StepModel {
  type: string;
  text?: string;
  _raw?: string;
  options?: string[];
  _mode?: string;
  row?: number;
  column?: number;
  value?: string;
  seconds?: number;
  when?: { kind: string; value: string };
  then?: { action: string; text?: string; row?: number; column?: number; _mode?: string };
}

function defaultStep(type: string): StepModel {
  switch (type) {
    case "random":
      return { type, _raw: "", options: [] };
    case "click":
      return { type, _mode: "text", text: "", row: 0, column: 0 };
    case "number":
      return { type, value: "" };
    case "wait":
      return { type, seconds: 3 };
    case "branch":
      return { type, when: { kind: "contains", value: "" }, then: { action: "stop-ok", text: "" } };
    default:
      return { type: "text", text: "" };
  }
}

function fromStep(step: TaskStep | null | undefined): StepModel {
  if (!step || typeof step !== "object") return defaultStep("text");
  switch (step.type) {
    case "random":
      return { type: "random", _raw: (step.options || []).join("\n"), options: [...(step.options || [])] };
    case "click":
      return {
        type: "click",
        _mode:
          step.row !== undefined && step.row !== null && step.column !== undefined && step.column !== null
            ? "pos"
            : "text",
        text: step.text || "",
        row: Number.isFinite(Number(step.row)) ? Number(step.row) : 0,
        column: Number.isFinite(Number(step.column)) ? Number(step.column) : 0,
      };
    case "number":
      return { type: "number", value: String(step.value ?? "") };
    case "wait":
      return { type: "wait", seconds: Number(step.seconds) || 0 };
    case "branch": {
      const when = step.when || {};
      const kind =
        typeof when.contains === "string"
          ? "contains"
          : typeof when.notContains === "string"
            ? "notContains"
            : typeof when.regex === "string"
              ? "regex"
              : typeof when.buttonExists === "string"
                ? "buttonExists"
                : "contains";
      const value = String((when as Record<string, unknown>)[kind] ?? "");
      const then = step.then || {};
      return {
        type: "branch",
        when: { kind, value },
        then: {
          action: String(then.action || "stop-ok"),
          _mode: then.row !== undefined && then.column !== undefined ? "pos" : "text",
          text: String(then.text ?? step.text ?? ""),
          ...((then.row ?? step.row) !== undefined ? { row: Number(then.row ?? step.row) } : {}),
          ...((then.column ?? step.column) !== undefined ? { column: Number(then.column ?? step.column) } : {}),
        },
      };
    }
    default:
      return { type: "text", text: step.text || "" };
  }
}

function targetQueryOf(target: Target | null | undefined): string {
  if (!target) return "";
  const base = target.username ? `@${target.username}` : String(target.id ?? "");
  // 话题跟目标一起编辑，回填时带上，避免保存后丢失
  return target.threadId ? `${base}#${target.threadId}` : base;
}

function targetQueryCleanOf(query: string): string {
  return query.trim().replace(/#\d{1,12}$/, "").trim();
}

/** 目标显示名：群名 / 机器人名 → @username → id */
function targetDisplayName(target: Target | null | undefined): string {
  if (!target) return "";
  return target.title || (target.username ? `@${target.username}` : "") || String(target.id || "");
}

interface ScheduleModel {
  kind: string;
  time: string;
  windowEnd: string;
  intervalMinutes: number | "";
  jitterSeconds: number | "";
}

interface EditorModel {
  name: string;
  enabled: boolean;
  targetQuery: string;
  resolved: Target | null;
  resolvedFor: string;
  schedule: ScheduleModel;
  steps: StepModel[];
  successKeywords: string;
  timeoutSeconds: number;
  stepDelaySeconds: number;
  deleteAfterSeconds: number;
  cleanupPrevious: boolean;
  retryEnabled: boolean;
  retryMaxAttempts: number;
  retryBackoff: string;
  retryOn: string[];
  retryAllowSideEffect: boolean;
  extractRules: ExtractRuleModel[];
  /** 用户是否手动改过任务名（决定以后目标补全时能不能自动改名） */
  nameTouched: boolean;
  group: string;
  /** 多目标：第一个是主目标，其余放在这里（`|` 分隔） */
  extraTargets: string;
}

/** 从最近一次运行的详情里抠出最后一条机器人回复原文，作为试算样本 */
function lastReplyFromDetail(detail: unknown): string {
  const text = String(detail || "");
  if (!text) return "";
  const marker = /收到(?:机器人|用户|群组|频道)回复 #\d+：/g;
  let lastIndex = -1;
  let match: RegExpExecArray | null;
  while ((match = marker.exec(text))) lastIndex = match.index;
  if (lastIndex < 0) return "";
  const lines = text.slice(lastIndex).split("\n");
  const head = lines[0].replace(/^.*?：/, "").trim();
  if (head) return head;
  const body: string[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith("  ")) body.push(line.replace(/^  /, ""));
    else if (!line.trim() && body.length) body.push("");
    else break;
  }
  return body.join("\n").trim();
}

function buildExtraTargetsFrom(value: string): Target[] {
  return String(value || "")
    .split("|")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const threadMatch = /^(.*?)#(\d{1,12})$/.exec(item);
      const base = threadMatch ? threadMatch[1] : item;
      const threadId = threadMatch && Number(threadMatch[2]) > 0 ? Number(threadMatch[2]) : undefined;
      return {
        kind: base.startsWith("-100") ? "channel" : base.startsWith("-") ? "chat" : "user",
        id: base.startsWith("@") ? base.slice(1) : base,
        username: base.startsWith("@") ? base.slice(1) : undefined,
        ...(threadId ? { threadId } : {}),
      };
    });
}

/** 主目标输入里允许 `@group#12` 表示「这个目标的话题」 */
function buildTargetFrom(model: EditorModel, defaultTarget: string): Target | null {
  // 目标留空时使用设置里的默认目标。
  const raw = model.targetQuery.trim() || String(defaultTarget || "").trim();
  if (!raw) return null;
  const threadMatch = /^(.*?)#(\d{1,12})$/.exec(raw);
  const query = threadMatch ? threadMatch[1].trim() : raw;
  const threadId = threadMatch && Number(threadMatch[2]) > 0 ? Number(threadMatch[2]) : undefined;
  if (!query) return null;
  const base: Target =
    model.resolved && model.resolvedFor === query
      ? { ...model.resolved }
      : /^-?\d+$/.test(query)
        ? { kind: "user", id: query, title: query, username: null }
        : {
            kind: "user",
            id: query,
            title: query,
            username: query.startsWith("@") ? query.slice(1) : null,
          };
  if (threadId) base.threadId = threadId;
  else delete base.threadId;
  return base;
}

function buildScheduleFrom(model: EditorModel): TaskSchedule {
  const s = model.schedule;
  const jitterSeconds = clampInt(s.jitterSeconds, 0, 3600, 0);
  if (s.kind === "interval") {
    const minutes = clampInt(s.intervalMinutes, 1, 10080, 0);
    if (!minutes) throw new Error("间隔至少 1 分钟");
    return { kind: "interval", intervalMinutes: minutes, jitterSeconds };
  }
  const time = timeValue(s.time);
  if (!time) throw new Error("请填写执行时间（HH:MM）");
  if (s.kind === "window") {
    const windowEnd = timeValue(s.windowEnd);
    if (!windowEnd) throw new Error("请填写窗口结束时间");
    if (windowEnd === time) throw new Error("窗口开始和结束时间不能相同");
    return { kind: "window", time, windowEnd, jitterSeconds };
  }
  if (s.kind === "once") return { kind: "once", time, jitterSeconds };
  return { kind: "daily", time, jitterSeconds };
}

function buildStepsFrom(model: EditorModel): TaskStep[] {
  if (model.steps.length === 0) throw new Error("至少需要一个动作");
  const branchCount = model.steps.filter((step) => step.type === "branch").length;
  if (branchCount > MAX_BRANCH_STEPS) throw new Error(`条件步骤最多 ${MAX_BRANCH_STEPS} 个`);
  return model.steps.map((step, index) => {
    const label = `第 ${index + 1} 步`;
    if (step.type === "text") {
      const text = String(step.text || "").trim();
      if (!text) throw new Error(`${label}：文本内容不能为空`);
      return { type: "text", text };
    }
    if (step.type === "random") {
      const options = splitLines(step._raw ?? (step.options || []).join("\n"));
      if (options.length === 0) throw new Error(`${label}：至少填一个候选项`);
      return { type: "random", options };
    }
    if (step.type === "click") {
      if (step._mode === "pos") {
        const row = clampInt(step.row, 0, 99, -1);
        const column = clampInt(step.column, 0, 99, -1);
        if (row < 0 || column < 0) throw new Error(`${label}：行列必须是 ≥ 0 的整数`);
        return { type: "click", row, column };
      }
      const text = String(step.text || "").trim();
      if (!text) throw new Error(`${label}：按钮文本不能为空`);
      return { type: "click", text };
    }
    if (step.type === "number") {
      const value = String(step.value ?? "").trim();
      if (!value) throw new Error(`${label}：数字不能为空`);
      return { type: "number", value };
    }
    if (step.type === "wait") {
      const seconds = Number(step.seconds);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`${label}：等待秒数必须大于 0`);
      return { type: "wait", seconds: Math.min(600, seconds) };
    }
    if (step.type === "branch") {
      const whenKind = step.when?.kind || "contains";
      const rawValue = String(step.when?.value || "");
      const value = whenKind === "regex" ? rawValue : rawValue.trim();
      if (!value.trim()) throw new Error(`${label}：请填写条件内容`);
      const whenField =
        whenKind === "notContains" ? "notContains" : whenKind === "regex" ? "regex" : whenKind === "buttonExists" ? "buttonExists" : "contains";
      const action = step.then?.action || "stop-ok";
      if (!BRANCH_ACTIONS.some((item) => item.value === action)) throw new Error(`${label}：未知的条件动作`);
      const then: { action: string; text?: string; row?: number; column?: number } = { action };
      if (action === "click") {
        if (step.then?._mode === "pos") {
          const row = clampInt(step.then.row, 0, 99, -1);
          const column = clampInt(step.then.column, 0, 99, -1);
          if (row < 0 || column < 0) throw new Error(`${label}：行列必须是 ≥ 0 的整数`);
          then.row = row;
          then.column = column;
        } else {
          const text = String(step.then?.text || "").trim();
          if (!text) throw new Error(`${label}：按钮文本不能为空`);
          then.text = text;
        }
      } else if (action === "send") {
        const text = String(step.then?.text || "").trim();
        if (!text) throw new Error(`${label}：发送内容不能为空`);
        then.text = text;
      }
      return { type: "branch", when: { [whenField]: value }, then };
    }
    throw new Error(`${label}：未知的动作类型`);
  });
}

/** 任务名为空时，用「目标名 + 第一个动作」自动生成 */
function suggestNameFrom(model: EditorModel, defaultTarget: string): string {
  const target =
    model.resolved && model.resolvedFor === targetQueryCleanOf(model.targetQuery) ? model.resolved : null;
  // 目标留空且设置了默认目标时，名字按默认目标生成。
  const base = targetDisplayName(target) || targetQueryCleanOf(model.targetQuery) || String(defaultTarget || "").trim();
  if (!base) return "";
  const textStep = model.steps.find((step) => step.type === "text");
  const randomStep = model.steps.find((step) => step.type === "random");
  const firstText = (textStep && textStep.text) || "";
  const firstRandom = (randomStep && randomStep.options?.[0]) || "";
  const action = firstText || firstRandom || "签到";
  const name = `${base} ${action}`.trim();
  return name.length > 40 ? name.slice(0, 40) : name;
}

/** 提取后通知的折叠摘要：不开面板也能看到已配置的告警项 */
function extractNotifySummary(rule: ExtractRuleModel): string {
  const parts: string[] = [];
  if (rule.alert.onChange) parts.push("值变化时通知");
  if (rule.kind === "number") {
    const above = rule.alert.thresholdAbove.trim();
    const below = rule.alert.thresholdBelow.trim();
    const delta = rule.alert.deltaAtLeast.trim();
    if (above) parts.push(`高于 ${above}`);
    if (below) parts.push(`低于 ${below}`);
    if (delta) parts.push(`变化幅度 ≥ ${delta}`);
    if ((above || below) && rule.aggregate === "sum" && rule.thresholdBasis === "day") {
      parts.push("阈值按当日累计");
    }
  }
  return parts.length ? parts.join(" · ") : "未开启";
}

function Field({
  id,
  label,
  control,
  hint,
}: {
  id: string;
  label: string;
  control: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <div className="field">
      <Label htmlFor={id}>{label}</Label>
      {control}
      {hint ? <p className="field-hint">{hint}</p> : null}
    </div>
  );
}

function FieldRow({ children }: { children: ReactNode }) {
  const rows = Children.toArray(children).filter((node) => node !== null && node !== undefined && node !== "");
  return <div className={`form-row${rows.length > 1 ? "" : " form-row-single"}`}>{rows}</div>;
}

/** 数字输入保留用户正在敲的草稿文本（空串、"0." 等中间态），避免受控回写打断输入 */
function NumberInput({
  value,
  onChange,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type"> & {
  value: number | string;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState(() => String(value ?? ""));
  const lastEmitted = useRef<number | null>(null);
  useEffect(() => {
    if (lastEmitted.current !== null && Number(value) === lastEmitted.current) {
      lastEmitted.current = null;
      return;
    }
    setDraft(String(value ?? ""));
  }, [value]);
  return (
    <Input
      {...props}
      type="number"
      value={draft}
      onChange={(event) => {
        const raw = event.target.value;
        const parsed = raw.trim() === "" ? 0 : Number(raw);
        const next = Number.isFinite(parsed) ? parsed : 0;
        lastEmitted.current = next;
        setDraft(raw);
        onChange(next);
      }}
    />
  );
}

export interface TaskEditorOptions {
  task?: Task | null;
  defaultTarget?: string;
  defaultGroup?: string;
  onSaved?: (task?: unknown) => void | Promise<void>;
  onApplyTemplate?: (template: TemplatePackage) => void;
  onSaveAsTemplate?: (task: Task) => void;
}

interface EditorController {
  save: (button: Element | null) => void;
  cancel: () => void;
}

interface TaskEditorDialogProps extends Required<Pick<TaskEditorOptions, "defaultTarget" | "defaultGroup">> {
  task: Task | null;
  onSaved?: (task?: unknown) => void | Promise<void>;
  onApplyTemplate?: (template: TemplatePackage) => void;
  onSaveAsTemplate?: (task: Task) => void;
  controller: EditorController;
}

function TaskEditorDialog({
  task,
  defaultTarget,
  defaultGroup,
  onSaved,
  onApplyTemplate,
  onSaveAsTemplate,
  controller,
}: TaskEditorDialogProps) {
  const isEdit = Boolean(task && task.id);

  const uidRef = useRef("");
  if (!uidRef.current) uidRef.current = Math.random().toString(36).slice(2, 7);
  const fieldId = (name: string) => `${uidRef.current}-${name}`;

  const initialRef = useRef<{
    model: EditorModel;
    groupSelect: string;
    groupOptions: string[];
    initialTargetQuery: string;
    initialExtraTargets: string;
    currentGroup: string;
  } | null>(null);
  if (!initialRef.current) {
    const initialTargetQuery = targetQueryOf(task && task.target);
    const initialTargetClean = initialTargetQuery.replace(/#\d{1,12}$/, "").trim();
    const initialExtraTargets = (task?.targets ?? [])
      .slice(1)
      .map(
        (target) =>
          `${target.username ? `@${target.username}` : String(target.id)}${target.threadId ? `#${target.threadId}` : ""}`,
      )
      .join(" | ");
    const currentGroup = task?.group || defaultGroup || "";
    // 当前任务的分组如果不在列表里（比如刚好被改过），补进去，避免下拉没有对应项
    const groupOptions = [...new Set([...taskGroupNames(), currentGroup].filter(Boolean))];
    const model: EditorModel = {
      name: task?.name || "",
      enabled: task ? task.enabled !== false : true,
      targetQuery: initialTargetQuery,
      resolved: task?.target ? { ...task.target } : null,
      // resolvedFor 使用去掉 #话题 的查询串（与 targetQueryClean() 一致）。
      resolvedFor: initialTargetClean,
      schedule: {
        kind: task?.schedule?.kind || "daily",
        time: timeValue(task?.schedule?.time) || "09:30",
        windowEnd: timeValue(task?.schedule?.windowEnd) || "10:30",
        intervalMinutes: Number(task?.schedule?.intervalMinutes) || 60,
        jitterSeconds: Number(task?.schedule?.jitterSeconds) || 0,
      },
      steps:
        task?.steps && task.steps.length ? task.steps.map((step) => fromStep(step)) : [defaultStep("text")],
      successKeywords: (task?.successKeywords || []).join(", "),
      timeoutSeconds: task?.timeoutSeconds ?? 30,
      stepDelaySeconds: task?.stepDelaySeconds ?? 3,
      deleteAfterSeconds: task?.deleteAfterSeconds ?? 0,
      cleanupPrevious: task ? Boolean(task.cleanupPrevious) : true,
      ...(() => {
        const policy =
          task?.retryPolicy ??
          (task?.autoRetry
            ? {
                maxAttempts: 2,
                backoffMinutes: [0],
                retryOn: ["any"],
                allowSideEffectRetry: true,
              }
            : null);
        return {
          retryEnabled: Boolean(policy && Number(policy.maxAttempts ?? 1) > 1),
          retryMaxAttempts: Number(policy?.maxAttempts ?? 3),
          retryBackoff: (policy?.backoffMinutes?.length ? policy.backoffMinutes : [5, 15, 45]).join(","),
          retryOn: policy?.retryOn?.length ? [...policy.retryOn] : [...DEFAULT_RETRY_ON],
          retryAllowSideEffect: Boolean(
            policy?.allowSideEffectRetry === true ||
              (task?.autoRetry && !task?.retryPolicy),
          ),
        };
      })(),
      extractRules: (() => {
        const sample = lastReplyFromDetail(task?.lastDetail);
        return (task?.extractRules ?? []).map((rule) => fromExtractRule(rule, sample));
      })(),
      nameTouched: task ? task.nameAuto === false : false,
      group: currentGroup,
      extraTargets: initialExtraTargets,
    };
    initialRef.current = {
      model,
      groupSelect: currentGroup,
      groupOptions,
      initialTargetQuery,
      initialExtraTargets,
      currentGroup,
    };
  }
  const initial = initialRef.current;
  const currentGroup = initial.currentGroup;

  const [model, setModel] = useState<EditorModel>(initial.model);
  const [groupSelect, setGroupSelect] = useState(initial.groupSelect);
  const [groupNew, setGroupNew] = useState("");
  const [targetMessage, setTargetMessage] = useState("");
  const [command, setCommand] = useState("");
  const [commandText, setCommandText] = useState("填写目标与动作后自动生成");
  const [commandHint, setCommandHint] = useState("");
  const [extractTests, setExtractTests] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [extractTesting, setExtractTesting] = useState<string>("");
  const [extractNotifyOpen, setExtractNotifyOpen] = useState<Record<string, boolean>>({});

  const targetInputRef = useRef<HTMLInputElement>(null);
  const groupNewRef = useRef<HTMLInputElement>(null);
  const focusGroupNewRef = useRef(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const commandSeqRef = useRef(0);

  const templateLibrary = useTemplateLibrary();
  const allTemplates: TemplatePackage[] = [...templateLibrary.mine, ...templateLibrary.catalog];
  const templates = allTemplates.slice(0, 8);
  useEffect(() => {
    if (!isEdit) void refreshTemplateLibrary();
  }, [isEdit]);

  const setField = <K extends keyof EditorModel>(key: K, value: EditorModel[K]) => {
    setModel((current) => ({ ...current, [key]: value }));
  };

  const setSchedule = (
    key: "kind" | "time" | "windowEnd" | "intervalMinutes" | "jitterSeconds",
    value: string | number | "",
  ) => {
    setModel((current) => ({ ...current, schedule: { ...current.schedule, [key]: value } }));
  };

  const updateStep = (index: number, patch: Partial<StepModel>) => {
    setModel((current) => ({
      ...current,
      steps: current.steps.map((step, i) => (i === index ? { ...step, ...patch } : step)),
    }));
  };

  const moveStep = (index: number, delta: number) => {
    setModel((current) => {
      const targetIndex = index + delta;
      if (targetIndex < 0 || targetIndex >= current.steps.length) return current;
      const next = [...current.steps];
      const [item] = next.splice(index, 1);
      next.splice(targetIndex, 0, item);
      return { ...current, steps: next };
    });
  };

  const removeStep = (index: number) => {
    setModel((current) => ({ ...current, steps: current.steps.filter((_, i) => i !== index) }));
  };

  const addExtractRule = (rule: ExtractRuleModel) => {
    setModel((current) => {
      if (current.extractRules.length >= 8) return current;
      return { ...current, extractRules: [...current.extractRules, rule] };
    });
  };

  const updateExtractRule = (index: number, patch: Partial<ExtractRuleModel>) => {
    setModel((current) => ({
      ...current,
      extractRules: current.extractRules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)),
    }));
  };

  const updateExtractAlert = (index: number, patch: Partial<ExtractRuleModel["alert"]>) => {
    setModel((current) => ({
      ...current,
      extractRules: current.extractRules.map((rule, i) =>
        i === index ? { ...rule, alert: { ...rule.alert, ...patch } } : rule,
      ),
    }));
  };

  const removeExtractRule = (index: number) => {
    setModel((current) => {
      const removed = current.extractRules[index];
      if (removed) {
        setExtractTests((previous) => {
          if (!(removed.id in previous)) return previous;
          const next = { ...previous };
          delete next[removed.id];
          return next;
        });
      }
      return { ...current, extractRules: current.extractRules.filter((_, i) => i !== index) };
    });
  };

  const applyExtractPreset = (index: number, presetName: string) => {
    const preset = EXTRACT_PRESETS.find((item) => item.name === presetName);
    if (!preset) return;
    updateExtractRule(index, {
      name: preset.name,
      kind: preset.kind,
      pattern: preset.pattern,
      unit: preset.unit,
    });
  };

  async function runExtractTest(rule: ExtractRuleModel) {
    setExtractTesting(rule.id);
    setModel((current) => ({
      ...current,
      extractRules: current.extractRules.map((item) =>
        item.id === rule.id ? { ...item, sampleAuto: false } : item,
      ),
    }));
    const result = await testExtractRule(rule, rule.sample);
    setExtractTests((previous) => ({
      ...previous,
      [rule.id]: { ok: result.matched, text: result.message },
    }));
    setExtractTesting("");
  }

  async function doResolve(event: React.MouseEvent<HTMLButtonElement>) {
    const query = targetQueryCleanOf(model.targetQuery);
    if (!query) {
      toast("先填一个目标再解析", { kind: "error" });
      targetInputRef.current?.focus();
      return;
    }
    await withLoading(event.currentTarget, async () => {
      try {
        const res = await api<{ peer?: Target | null }>("/api/resolve", { method: "POST", body: { query } });
        const peer = res && res.peer;
        if (!peer) throw new Error("服务端没有返回目标信息");
        setModel((current) => ({ ...current, resolved: { ...peer }, resolvedFor: query }));
        setTargetMessage("");
        toast(`已解析：${targetLabel(peer)}`, { kind: "ok" });
      } catch (error) {
        setModel((current) => ({ ...current, resolved: null, resolvedFor: "" }));
        setTargetMessage((error as Error).message || "解析失败");
        toast((error as Error).message || "解析失败", { kind: "error" });
      }
    });
  }

  function buildCommandPayload(m: EditorModel) {
    const target = buildTargetFrom(m, defaultTarget) || { kind: "user", id: "" };
    const extras = buildExtraTargetsFrom(m.extraTargets);
    return {
      name: m.name.trim() || "任务",
      enabled: Boolean(m.enabled),
      target,
      targets: extras.length ? [target, ...extras] : [],
      schedule: buildScheduleFrom(m),
      steps: buildStepsFrom(m),
      successKeywords: String(m.successKeywords || "")
        .split(/[,，、\n]+/)
        .map((item) => item.trim())
        .filter(Boolean),
      extractRules: extractRuleDrafts(m.extractRules),
      timeoutSeconds: clampInt(m.timeoutSeconds, 5, 90, 30),
      stepDelaySeconds: clampInt(m.stepDelaySeconds, 0, 60, 3),
      deleteAfterSeconds: clampInt(m.deleteAfterSeconds, 0, 3600, 0),
      cleanupPrevious: Boolean(m.cleanupPrevious),
      retryPolicy: buildRetryPolicyPayload(m),
      group: String(m.group || "").trim() || undefined,
      threadId: null,
      source: "ui",
    };
  }

  async function generateCommand(m: EditorModel) {
    const seq = ++commandSeqRef.current;
    try {
      const payload = buildCommandPayload(m);
      const res = await api<{ command?: string; hint?: string | null }>("/api/command", {
        method: "POST",
        body: payload,
      });
      if (seq !== commandSeqRef.current) return;
      const text = String(res.command || "");
      setCommand(text);
      setCommandHint(String(res.hint || ""));
      setCommandText(text || "（还不能生成：检查目标和动作）");
    } catch (error) {
      if (seq !== commandSeqRef.current) return;
      setCommandHint("");
      setCommandText(`（暂时无法生成：${(error as Error).message || "草稿不完整"}）`);
    }
  }

  useEffect(() => {
    const frame = requestAnimationFrame(() => nameInputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void generateCommand(model);
    }, 450);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model]);

  function showError(message: string) {
    toast(message, { kind: "error" });
  }

  function closeEditor() {
    closeModal();
  }

  async function save(button: Element | null) {
    await withLoading(button, async () => {
      try {
        let name = model.name.trim();
        if (!name) {
          name = suggestNameFrom(model, defaultTarget);
          if (!name) throw new Error("请填写任务名称");
        }
        const target = buildTargetFrom(model, defaultTarget);
        if (!target) throw new Error("请填写任务目标，或使用设置里的默认目标");
        const extraTargets = buildExtraTargetsFrom(model.extraTargets);
        const schedule = buildScheduleFrom(model);
        const steps = buildStepsFrom(model);
        const extractRules = await buildExtractRulesPayload(model.extractRules);
        const retryPolicy = buildRetryPolicyPayload(model);
        const keywords = String(model.successKeywords || "")
          .split(/[,，、\n]+/)
          .map((item) => item.trim())
          .filter(Boolean);

        const payload: Record<string, unknown> = {
          name,
          // 名字是用户起的就锁定；空着自动生成的才允许以后跟着目标改名。
          // 编辑老任务时保持原样（老数据没有标记就继续留空，交由服务端按默认名判断）
          nameAuto: model.nameTouched ? false : isEdit ? task?.nameAuto : true,
          enabled: Boolean(model.enabled),
          schedule,
          steps,
          successKeywords: keywords,
          extractRules,
          timeoutSeconds: clampInt(model.timeoutSeconds, 5, 90, 30),
          stepDelaySeconds: clampInt(model.stepDelaySeconds, 0, 60, 3),
          deleteAfterSeconds: clampInt(model.deleteAfterSeconds, 0, 3600, 0),
          cleanupPrevious: Boolean(model.cleanupPrevious),
          autoRetry: false,
          retryPolicy,
          group: String(model.group ?? currentGroup).trim(),
        };
        if (task && task.threadId) payload.threadId = task.threadId;

        // 目标未修改时不提交 target/targets；服务端保留已存的目标元信息。
        const targetChanged = model.targetQuery.trim() !== initial.initialTargetQuery.trim();
        const extrasChanged = String(model.extraTargets || "").trim() !== initial.initialExtraTargets.trim();
        if (!isEdit || targetChanged || extrasChanged) {
          payload.target = target;
          // 空数组表示「只剩主目标」。
          payload.targets = extraTargets.length ? [target, ...extraTargets] : [];
        }

        const res =
          isEdit && task
            ? await api<{ task?: unknown }>(`/api/tasks/${task.id}`, { method: "PATCH", body: payload })
            : await api<{ task?: unknown }>("/api/tasks", { method: "POST", body: payload });

        toast(isEdit ? "任务已更新" : "任务已创建", { kind: "ok" });
        closeEditor();
        if (typeof onSaved === "function") await onSaved(res && res.task);
      } catch (error) {
        showError((error as Error).message || "保存失败");
      }
    });
  }

  controller.save = (button) => {
    void save(button);
  };
  controller.cancel = () => closeEditor();

  function renderTargetState() {
    const query = targetQueryCleanOf(model.targetQuery);
    const threadMatch = /#(\d{1,12})$/.exec(model.targetQuery.trim());
    const queryThreadId = threadMatch && Number(threadMatch[1]) > 0 ? Number(threadMatch[1]) : null;
    const resolvedThreadId = model.resolved?.threadId && model.resolved.threadId > 0 ? model.resolved.threadId : null;
    if (!query) {
      return (
        <p className="field-hint">
          {defaultTarget
            ? `留空时使用设置里的默认目标：${defaultTarget}`
            : "填好后点「解析」确认会话。"}
        </p>
      );
    }
    if (model.resolved && model.resolvedFor === query) {
      const peerKind = model.resolved.peerKind;
      return (
        <div className="resolved-chip">
          <Icon name="check" size={14} />
          <span>{targetLabel(model.resolved)}</span>
          {resolvedThreadId || queryThreadId ? (
            <span className="tag">{`话题 ${resolvedThreadId || queryThreadId}`}</span>
          ) : null}
          {peerKind ? <span className={`tag tag-peer is-${peerKind}`}>{peerKindLabel(peerKind)}</span> : null}
          {model.resolved.kind ? (
            <span className="muted small">
              {`${model.resolved.kind}${model.resolved.id ? ` · ${model.resolved.id}` : ""}`}
            </span>
          ) : null}
        </div>
      );
    }
    return (
      <>
        {queryThreadId ? (
          <div className="resolved-chip">
            <span className="tag">{`话题 ${queryThreadId}`}</span>
          </div>
        ) : null}
        <p className={targetMessage ? "field-hint is-error" : "field-hint"}>
          {targetMessage || "未解析，保存后执行时再解析。"}
        </p>
      </>
    );
  }

  function renderScheduleFields() {
    const s = model.schedule;
    const timeInput = (key: "time" | "windowEnd", value: string) => (
      <Input
        id={fieldId(key)}
        type="time"
        value={value || ""}
        onChange={(event) => setSchedule(key, event.target.value)}
      />
    );
    const numberInput = (
      key: "intervalMinutes" | "jitterSeconds",
      value: number | "",
      opts: { min?: number; max?: number; step?: number } = {},
    ) => (
      <NumberInput
        className="input"
        id={fieldId(key)}
        inputMode="numeric"
        min={opts.min === undefined ? undefined : String(opts.min)}
        max={opts.max === undefined ? undefined : String(opts.max)}
        step={opts.step === undefined ? undefined : String(opts.step)}
        value={value ?? 0}
        onChange={(next) => setSchedule(key, next)}
      />
    );

    return (
      <>
        {s.kind === "daily" || s.kind === "once" ? (
          <FieldRow>
            <Field
              id={fieldId("time")}
              label={s.kind === "once" ? "执行时间" : "每天执行时间"}
              control={timeInput("time", s.time)}
            />
            {s.kind === "once" ? (
              <p className="field-hint">只执行一次，执行后自动停用。</p>
            ) : null}
          </FieldRow>
        ) : s.kind === "window" ? (
          <>
            <FieldRow>
              <Field id={fieldId("time")} label="窗口开始" control={timeInput("time", s.time)} />
              <Field id={fieldId("windowEnd")} label="窗口结束" control={timeInput("windowEnd", s.windowEnd)} />
            </FieldRow>
            <p className="field-hint">在起止时间内随机选一个时间点。</p>
          </>
        ) : s.kind === "interval" ? (
          <>
            <FieldRow>
              <Field
                id={fieldId("intervalMinutes")}
                label="间隔（分钟）"
                control={numberInput("intervalMinutes", s.intervalMinutes, { min: 1, max: 10080, step: 1 })}
              />
            </FieldRow>
            <p className="field-hint">例如 120 表示每 2 小时一次。</p>
          </>
        ) : null}
        <FieldRow>
          <Field
            id={fieldId("jitterSeconds")}
            label="随机延迟（秒）"
            control={numberInput("jitterSeconds", s.jitterSeconds, { min: 0, max: 3600, step: 1 })}
            hint="执行前随机等待 0–N 秒。"
          />
        </FieldRow>
      </>
    );
  }

  function stepIconBtn(
    name: "up" | "down" | "trash",
    label: string,
    disabled: boolean,
    onClick: () => void,
    extraClass = "",
  ) {
    return (
      <Button
        variant="icon"
        size="xs"
        className={extraClass}
        type="button"
        title={label}
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
      >
        <Icon name={name} size={14} />
      </Button>
    );
  }

  function renderStepFields(step: StepModel, index: number, prefix: string) {
    if (step.type === "text") {
      return (
        <Field
          id={fieldId(`${prefix}-text`)}
          label="文本内容"
          control={
            <Input
              id={fieldId(`${prefix}-text`)}
              value={step.text || ""}
              placeholder="签到"
              onChange={(event) => updateStep(index, { text: event.target.value })}
            />
          }
        />
      );
    }
    if (step.type === "random") {
      return (
        <Field
          id={fieldId(`${prefix}-options`)}
          label="候选项（一行一个）"
          control={
            <Textarea
              id={fieldId(`${prefix}-options`)}
              rows={3}
              placeholder={"早安\n午安\n晚上好"}
              value={step._raw || ""}
              onChange={(event) =>
                updateStep(index, { _raw: event.target.value, options: splitLines(event.target.value) })
              }
            />
          }
          
        />
      );
    }
    if (step.type === "click") {
      return (
        <>
          <Field
            id={fieldId(`${prefix}-mode`)}
            label="定位方式"
            control={
              <Select
                value={step._mode === "pos" ? "pos" : "text"}
                onValueChange={(_mode) => updateStep(index, { _mode })}
              >
                <SelectTrigger id={fieldId(`${prefix}-mode`)}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="text">按按钮文本</SelectItem>
                  <SelectItem value="pos">按行列位置</SelectItem>
                </SelectContent>
              </Select>
            }
          />
          {step._mode === "pos" ? (
            <FieldRow>
              <Field
                id={fieldId(`${prefix}-row`)}
                label="行（从 0 开始）"
                control={
                  <NumberInput
                    className="input"
                    id={fieldId(`${prefix}-row`)}
                    min="0"
                    max="99"
                    step="1"
                    value={step.row ?? 0}
                    onChange={(row) => updateStep(index, { row })}
                  />
                }
              />
              <Field
                id={fieldId(`${prefix}-column`)}
                label="列（从 0 开始）"
                control={
                  <NumberInput
                    className="input"
                    id={fieldId(`${prefix}-column`)}
                    min="0"
                    max="99"
                    step="1"
                    value={step.column ?? 0}
                    onChange={(column) => updateStep(index, { column })}
                  />
                }
              />
            </FieldRow>
          ) : (
            <Field
              id={fieldId(`${prefix}-click-text`)}
              label="按钮文本"
              control={
                <Input
                  id={fieldId(`${prefix}-click-text`)}
                  value={step.text || ""}
                  placeholder="立即签到"
                  onChange={(event) => updateStep(index, { text: event.target.value })}
                />
              }
              hint="优先完全匹配按钮文字，其次包含匹配。"
            />
          )}
        </>
      );
    }
    if (step.type === "number") {
      return (
        <Field
          id={fieldId(`${prefix}-value`)}
          label="数字"
          control={
            <Input
              id={fieldId(`${prefix}-value`)}
              value={step.value || ""}
              inputMode="numeric"
              placeholder="1"
              onChange={(event) => updateStep(index, { value: event.target.value })}
            />
          }
          
        />
      );
    }
    if (step.type === "wait") {
      return (
        <Field
          id={fieldId(`${prefix}-seconds`)}
          label="等待秒数"
          control={
            <NumberInput
              className="input"
              id={fieldId(`${prefix}-seconds`)}
              min="0.5"
              max="600"
              step="0.5"
              value={step.seconds ?? 0}
              onChange={(seconds) => updateStep(index, { seconds })}
            />
          }
          
        />
      );
    }
    if (step.type === "branch") {
      const when = step.when ?? { kind: "contains", value: "" };
      const then = step.then ?? { action: "stop-ok", text: "" };
      return (
        <>
          <div className="input-row">
            <span className="field-label">如果</span>
            <Select
              value={when.kind}
              onValueChange={(kind) => updateStep(index, { when: { ...when, kind } })}
            >
              <SelectTrigger className="step-type" aria-label={`第 ${index + 1} 步的条件类型`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {BRANCH_CONDITIONS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              aria-label={`第 ${index + 1} 步的条件内容`}
              value={when.value}
              placeholder={
                when.kind === "regex"
                  ? "^已签到"
                  : when.kind === "buttonExists"
                    ? "每日签到"
                    : "已签到"
              }
              spellCheck={false}
              onChange={(event) => updateStep(index, { when: { ...when, value: event.target.value } })}
            />
          </div>
          <div className="input-row">
            <span className="field-label">就</span>
            <Select
              value={then.action}
              onValueChange={(next) => updateStep(index, { then: { ...then, action: next } })}
            >
              <SelectTrigger className="step-type" aria-label={`第 ${index + 1} 步的条件动作`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {BRANCH_ACTIONS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {then.action === "click" ? (
            <>
              <Field
                id={fieldId(`${prefix}-branch-click-mode`)}
                label="按钮定位方式"
                control={
                  <Select
                    value={then._mode === "pos" ? "pos" : "text"}
                    onValueChange={(_mode) =>
                      updateStep(index, {
                        then: {
                          ...then,
                          _mode,
                          ...(_mode === "pos"
                            ? { row: then.row ?? 0, column: then.column ?? 0 }
                            : {}),
                        },
                      })
                    }
                  >
                    <SelectTrigger id={fieldId(`${prefix}-branch-click-mode`)}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="text">按按钮文本</SelectItem>
                      <SelectItem value="pos">按行列位置</SelectItem>
                    </SelectContent>
                  </Select>
                }
              />
              {then._mode === "pos" ? (
                <FieldRow>
                  <Field
                    id={fieldId(`${prefix}-branch-row`)}
                    label="行（从 0 开始）"
                    control={
                      <NumberInput
                        className="input"
                        id={fieldId(`${prefix}-branch-row`)}
                        min="0"
                        max="99"
                        step="1"
                        value={then.row ?? 0}
                        onChange={(row) => updateStep(index, { then: { ...then, row } })}
                      />
                    }
                  />
                  <Field
                    id={fieldId(`${prefix}-branch-column`)}
                    label="列（从 0 开始）"
                    control={
                      <NumberInput
                        className="input"
                        id={fieldId(`${prefix}-branch-column`)}
                        min="0"
                        max="99"
                        step="1"
                        value={then.column ?? 0}
                        onChange={(column) => updateStep(index, { then: { ...then, column } })}
                      />
                    }
                  />
                </FieldRow>
              ) : (
                <Field
                  id={fieldId(`${prefix}-branch-click-text`)}
                  label="按钮文本"
                  control={
                    <Input
                      id={fieldId(`${prefix}-branch-click-text`)}
                      value={then.text ?? ""}
                      placeholder="关注频道"
                      onChange={(event) => updateStep(index, { then: { ...then, text: event.target.value } })}
                    />
                  }
                  hint="优先完全匹配按钮文字，其次包含匹配。"
                />
              )}
            </>
          ) : null}
          {then.action === "send" ? (
            <Field
              id={fieldId(`${prefix}-branch-send-text`)}
              label="发送内容"
              control={
                <Input
                  id={fieldId(`${prefix}-branch-send-text`)}
                  value={then.text ?? ""}
                  placeholder="已关注"
                  onChange={(event) => updateStep(index, { then: { ...then, text: event.target.value } })}
                />
              }
            />
          ) : null}
          <p className="field-hint">
            {"看「上一步回复 + 当前按钮」；最多 "}{MAX_BRANCH_STEPS} 个条件，不能嵌套。
          </p>
        </>
      );
    }
    return null;
  }

  function renderExtractRule(rule: ExtractRuleModel, index: number) {
    const prefix = `extract-${index}`;
    const matchedPreset = EXTRACT_PRESETS.find(
      (preset) =>
        preset.name === rule.name.trim() && preset.kind === rule.kind && preset.pattern === rule.pattern,
    );
    const testState = extractTests[rule.id];
    const notifyOpen = extractNotifyOpen[rule.id] === true;
    return (
      <div key={rule.id} className="step extract-rule" data-index={String(index)}>
        <div className="step-head">
          <span className="step-index">{String(index + 1)}</span>
          <span className="tag">{`规则 ${index + 1}`}</span>
          <div className="step-tools">
            <Button
              variant="icon"
              size="xs"
              className="is-danger"
              type="button"
              title={`删除规则 ${index + 1}`}
              aria-label={`删除规则 ${index + 1}`}
              onClick={() => removeExtractRule(index)}
            >
              <Icon name="trash" size={14} />
            </Button>
          </div>
        </div>
        <div className="extract-part">
          <div className="extract-part-title">识别</div>
          <div className="step-fields">
            <FieldRow>
              <Field
                id={fieldId(`${prefix}-name`)}
                label="规则名称"
                control={
                  <Input
                    id={fieldId(`${prefix}-name`)}
                    value={rule.name}
                    maxLength={40}
                    placeholder="积分"
                    onChange={(event) => updateExtractRule(index, { name: event.target.value })}
                  />
                }
              />
              <Field
                id={fieldId(`${prefix}-preset`)}
                label="预设"
                control={
                  <Select
                    value={matchedPreset ? matchedPreset.name : "__custom"}
                    onValueChange={(value) => {
                      if (value !== "__custom") applyExtractPreset(index, value);
                    }}
                  >
                    <SelectTrigger id={fieldId(`${prefix}-preset`)}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__custom">自定义</SelectItem>
                      {EXTRACT_PRESETS.map((preset) => (
                        <SelectItem key={preset.name} value={preset.name}>
                          {preset.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                }
              />
            </FieldRow>
            <FieldRow>
              <Field
                id={fieldId(`${prefix}-kind`)}
                label="类型"
                control={
                  <Select
                    value={rule.kind}
                    onValueChange={(kind) =>
                      updateExtractRule(index, { kind: kind === "text" ? "text" : "number" })
                    }
                  >
                    <SelectTrigger id={fieldId(`${prefix}-kind`)}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="number">数字</SelectItem>
                      <SelectItem value="text">文本</SelectItem>
                    </SelectContent>
                  </Select>
                }
              />
              {rule.kind === "text" ? (
                <Field
                  id={fieldId(`${prefix}-unit`)}
                  label="单位（可选）"
                  control={
                    <Input
                      id={fieldId(`${prefix}-unit`)}
                      value={rule.unit}
                      maxLength={10}
                      placeholder="分"
                      onChange={(event) => updateExtractRule(index, { unit: event.target.value })}
                    />
                  }
                />
              ) : null}
            </FieldRow>
            <Field
              id={fieldId(`${prefix}-pattern`)}
              label="正则表达式（捕获组 1 为值）"
              control={
                <Input
                  id={fieldId(`${prefix}-pattern`)}
                  className="code-input"
                  value={rule.pattern}
                  maxLength={200}
                  placeholder="当前积分[：:]\\s*([\\d,]+)"
                  spellCheck={false}
                  onChange={(event) => updateExtractRule(index, { pattern: event.target.value })}
                />
              }
              hint={matchedPreset?.hint}
            />
            <Field
              id={fieldId(`${prefix}-sample`)}
              label="样本试算"
              control={
                <Textarea
                  id={fieldId(`${prefix}-sample`)}
                  rows={2}
                  value={rule.sample}
                  placeholder="粘贴机器人回复原文，或使用最近一条回复"
                  onChange={(event) =>
                    updateExtractRule(index, { sample: event.target.value, sampleAuto: false })
                  }
                />
              }
            />
            <div className="input-row">
              <Button
                type="button"
                size="sm"
                variant="outline"
                loading={extractTesting === rule.id}
                onClick={() => void runExtractTest(rule)}
              >
                <Icon name="play" size={14} />
                <span>试算</span>
              </Button>
              {testState ? (
                <span className={testState.ok ? "field-hint" : "field-hint is-error"}>
                  {testState.text}
                </span>
              ) : null}
            </div>
          </div>
        </div>
        {rule.kind === "number" ? (
          <div className="extract-part">
            <div className="extract-part-title">统计</div>
            <div className="step-fields">
              <div className="field">
                <span className="field-label" id={fieldId(`${prefix}-aggregate-label`)}>
                  统计方式
                </span>
                <RadioGroup
                  aria-labelledby={fieldId(`${prefix}-aggregate-label`)}
                  className="extract-method-group"
                  value={rule.aggregate}
                  onValueChange={(value) =>
                    updateExtractRule(index, { aggregate: value === "sum" ? "sum" : "total" })
                  }
                >
                  <RadioGroupItem value="total" className="extract-method-card">
                    <span className="extract-method-name">取最新值</span>
                    <span className="extract-method-example">剩余 1 次机会</span>
                  </RadioGroupItem>
                  <RadioGroupItem value="sum" className="extract-method-card">
                    <span className="extract-method-name">累计求和</span>
                    <span className="extract-method-example">签到成功 +1 积分</span>
                  </RadioGroupItem>
                </RadioGroup>
                <p className="field-hint">累计求和按日报、周报区间累加。</p>
              </div>
              <Field
                id={fieldId(`${prefix}-unit`)}
                label="单位（可选）"
                control={
                  <Input
                    id={fieldId(`${prefix}-unit`)}
                    value={rule.unit}
                    maxLength={10}
                    placeholder="分"
                    onChange={(event) => updateExtractRule(index, { unit: event.target.value })}
                  />
                }
              />
            </div>
          </div>
        ) : null}
        <div className="extract-part">
          <Collapsible
            open={notifyOpen}
            onOpenChange={(open) =>
              setExtractNotifyOpen((previous) => ({ ...previous, [rule.id]: open }))
            }
          >
            <CollapsibleTrigger type="button" className="extract-notify-trigger">
              <span>提取后通知（可选）</span>
              <span className="extract-notify-summary">{extractNotifySummary(rule)}</span>
            </CollapsibleTrigger>
            <CollapsibleContent className="extract-notify-body">
              <div className="step-fields">
                <div className="stack-sm">
                  <div className="check-row">
                    <Checkbox
                      id={fieldId(`${prefix}-onchange`)}
                      checked={rule.alert.onChange}
                      onCheckedChange={(checked) => updateExtractAlert(index, { onChange: checked === true })}
                    />
                    <Label htmlFor={fieldId(`${prefix}-onchange`)}>值变化时通知</Label>
                  </div>
                  {rule.kind === "number" ? (
                    <>
                      {rule.aggregate === "sum" ? (
                        <Field
                          id={fieldId(`${prefix}-threshold-basis`)}
                          label="阈值依据"
                          control={
                            <Select
                              value={rule.thresholdBasis}
                              onValueChange={(value) =>
                                updateExtractRule(index, {
                                  thresholdBasis: value === "day" ? "day" : "single",
                                })
                              }
                            >
                              <SelectTrigger id={fieldId(`${prefix}-threshold-basis`)}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="single">单次提取值</SelectItem>
                                <SelectItem value="day">当日累计</SelectItem>
                              </SelectContent>
                            </Select>
                          }
                          hint="当日累计按当前统计日累加；值变化告警按单次值。"
                        />
                      ) : null}
                      <FieldRow>
                        <Field
                          id={fieldId(`${prefix}-above`)}
                          label="高于（告警）"
                          control={
                            <Input
                              id={fieldId(`${prefix}-above`)}
                              type="number"
                              inputMode="decimal"
                              value={rule.alert.thresholdAbove}
                              placeholder="不限"
                              onChange={(event) => updateExtractAlert(index, { thresholdAbove: event.target.value })}
                            />
                          }
                        />
                        <Field
                          id={fieldId(`${prefix}-below`)}
                          label="低于（告警）"
                          control={
                            <Input
                              id={fieldId(`${prefix}-below`)}
                              type="number"
                              inputMode="decimal"
                              value={rule.alert.thresholdBelow}
                              placeholder="不限"
                              onChange={(event) => updateExtractAlert(index, { thresholdBelow: event.target.value })}
                            />
                          }
                        />
                      </FieldRow>
                      <Field
                        id={fieldId(`${prefix}-delta`)}
                        label="最小变化幅度"
                        control={
                          <Input
                            id={fieldId(`${prefix}-delta`)}
                            type="number"
                            inputMode="decimal"
                            min="0"
                            value={rule.alert.deltaAtLeast}
                            placeholder="任意变化"
                            onChange={(event) => updateExtractAlert(index, { deltaAtLeast: event.target.value })}
                          />
                        }
                      />
                    </>
                  ) : null}
                </div>
              </div>
            </CollapsibleContent>
          </Collapsible>
        </div>
      </div>
    );
  }

  function renderStepRow(step: StepModel, index: number) {
    const prefix = `step-${index}`;
    return (
      <div key={index} className="step" data-index={String(index)}>
        <div className="step-head">
          <span className="step-index">{String(index + 1)}</span>
          <Select
            value={step.type}
            onValueChange={(nextType) => {
              const replacement = defaultStep(nextType);
              // 保留可复用的文本
              if (nextType === "text" && (step.text || "").trim()) replacement.text = step.text;
              if (nextType === "random" && step.type === "text" && (step.text || "").trim()) {
                replacement._raw = step.text;
                replacement.options = splitLines(step.text);
              }
              setModel((current) => ({
                ...current,
                steps: current.steps.map((item, i) => (i === index ? replacement : item)),
              }));
            }}
          >
            <SelectTrigger
              className="step-type"
              aria-label={`第 ${index + 1} 步的动作类型`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {STEP_TYPES.map((type) => (
                <SelectItem key={type.value} value={type.value}>
                  {type.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <div className="step-tools">
            {stepIconBtn("up", `上移第 ${index + 1} 步`, index === 0, () => moveStep(index, -1))}
            {stepIconBtn("down", `下移第 ${index + 1} 步`, index === model.steps.length - 1, () =>
              moveStep(index, 1),
            )}
            {stepIconBtn("trash", `删除第 ${index + 1} 步`, false, () => removeStep(index), "is-danger")}
          </div>
        </div>
        <div className="step-fields">{renderStepFields(step, index, prefix)}</div>
      </div>
    );
  }

  return (
    <div>
      <div className="editor">
        {/* 新建任务时给个「从模板开始」的入口（模板会覆盖当前表单内容） */}
        {!isEdit && onApplyTemplate ? (
          <div className="template-chips">
            <span className="template-label">套用模板</span>
            {templates.map((template) => {
              const apply = () => onApplyTemplate(template);
              if (template.source === "builtin") {
                return (
                  <Button
                    key={`${template.source}-${template.id}`}
                    variant="bare"
                    className="chip chip-button"
                    type="button"
                    title={template.description}
                    onClick={apply}
                  >
                    <Icon name="terminal" size={12} />
                    <span>{template.name}</span>
                  </Button>
                );
              }
              return (
                <span key={`${template.source}-${template.id}`} className="chip chip-custom">
                  <Button
                    variant="bare"
                    className="chip-button"
                    type="button"
                    title={template.description}
                    onClick={apply}
                  >
                    <Icon name="terminal" size={12} />
                    <span>{template.name}</span>
                  </Button>
                  <Button
                    variant="bare"
                    className="chip-remove"
                    type="button"
                    aria-label={`删除模板 ${template.name}`}
                    onClick={() => {
                      void deleteTemplate(template.id)
                        .then(() =>
                          Promise.all([refreshTemplateLibrary(true), refreshState({ silent: true })]),
                        )
                        .catch((error) => toast((error as Error).message || "删除模板失败", { kind: "error" }));
                    }}
                  >
                    <Icon name="x" size={12} />
                  </Button>
                </span>
              );
            })}
            {!allTemplates.length ? <span className="hint">模板加载中…</span> : null}
            {allTemplates.length > templates.length ? (
              <span className="hint">更多模板见任务页「模板」页签</span>
            ) : null}
          </div>
        ) : null}
        <div className="editor-top">
          <label className="switch" htmlFor={fieldId("enabled")}>
            <Switch
              id={fieldId("enabled")}
              checked={model.enabled}
              onCheckedChange={(enabled) => setField("enabled", enabled)}
            />
            <span className="switch-text">{model.enabled ? "任务已启用" : "任务已停用"}</span>
          </label>
          <span className="muted small">{isEdit ? `任务 #${task?.id}` : "新建任务"}</span>
        </div>
        <section className="editor-section">
          <h3 className="editor-section-title">基本信息</h3>
          <Field
            id={fieldId("name")}
            label="任务名称"
            control={
              <Input
                ref={nameInputRef}
                id={fieldId("name")}
                value={model.name}
                placeholder="例如：签到小助手 签到"
                autoComplete="off"
                maxLength={60}
                autoFocus
                data-autofocus=""
                onChange={(event) =>
                  setModel((current) => ({
                    ...current,
                    name: event.target.value,
                    // 用户动过名字输入框 → 这个任务是「人手起的名字」，以后目标补全也不许改
                    nameTouched: true,
                  }))
                }
              />
            }
          />
          <Field
            id={fieldId("group")}
            label="分组"
            
            control={
              <div className="stack-xs">
                <Select
                  value={toSelectValue(groupSelect)}
                  onValueChange={(next) => {
                    const value = fromSelectValue(next);
                    setGroupSelect(value);
                    if (value === "__new") {
                      focusGroupNewRef.current = true;
                      setGroupNew("");
                      setModel((current) => ({ ...current, group: "" }));
                    } else {
                      setModel((current) => ({ ...current, group: value }));
                    }
                  }}
                >
                  <SelectTrigger id={fieldId("group")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent
                    onCloseAutoFocus={(event) => {
                      if (!focusGroupNewRef.current) return;
                      focusGroupNewRef.current = false;
                      event.preventDefault();
                      requestAnimationFrame(() => groupNewRef.current?.focus());
                    }}
                  >
                    {/* 「未分组」始终可选（值留空） */}
                    <SelectItem value={toSelectValue("")}>未分组</SelectItem>
                    {initial.groupOptions.map((name) => (
                      <SelectItem key={name} value={name}>
                        {name}
                      </SelectItem>
                    ))}
                    <SelectItem value="__new">＋ 新建分组…</SelectItem>
                  </SelectContent>
                </Select>
                <Input
                  id={fieldId("group-new")}
                  ref={groupNewRef}
                  value={groupNew}
                  placeholder="新分组名，例如：日常签到"
                  maxLength={20}
                  autoComplete="off"
                  hidden={groupSelect !== "__new"}
                  onChange={(event) => {
                    const value = event.target.value;
                    setGroupNew(value);
                    setModel((current) => ({ ...current, group: value }));
                  }}
                />
              </div>
            }
          />
          <div className="field">
            <Label htmlFor={fieldId("target")}>目标会话</Label>
            <div className="input-row">
              <Input
                id={fieldId("target")}
                ref={targetInputRef}
                value={model.targetQuery}
                placeholder="@username 或 数字 ID"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  const value = event.target.value;
                  setModel((current) => ({ ...current, targetQuery: value }));
                  setTargetMessage("");
                }}
              />
              <Button type="button" onClick={doResolve}>
                <Icon name="target" size={15} />
                <span>解析</span>
              </Button>
            </div>
            <div className="target-state">{renderTargetState()}</div>
            <p className="field-hint">
              发到群话题写成 <code>@群组#12</code>。
            </p>
            <Field
              id={fieldId("extraTargets")}
              label="其他目标（可选）"
              control={
                <Input
                  id={fieldId("extraTargets")}
                  value={model.extraTargets}
                  placeholder="@另一个群 | -1001234567890"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setField("extraTargets", event.target.value)}
                />
              }
              hint="多个目标用 | 分隔，最多 8 个。"
            />
          </div>
        </section>
        <section className="editor-section">
          <h3 className="editor-section-title">调度</h3>
          <RadioGroup
            aria-label="调度类型"
            value={model.schedule.kind}
            onValueChange={(kind) => setSchedule("kind", kind)}
          >
            {SCHEDULE_KINDS.map((kind) => (
              <RadioGroupItem key={kind.value} value={kind.value}>
                <span>{kind.label}</span>
              </RadioGroupItem>
            ))}
          </RadioGroup>
          <div className="schedule-fields">{renderScheduleFields()}</div>
        </section>
        <section className="editor-section">
          <h3 className="editor-section-title">动作</h3>
          <p className="editor-section-desc">按顺序执行；等回复时中间加一步「等待」。</p>
          <div className="steps-list">
            {model.steps.length === 0 ? (
              <p className="steps-empty">还没有动作。签到任务通常需要至少一步，例如发送「签到」或点击「立即签到」。</p>
            ) : null}
            {model.steps.map((step, index) => renderStepRow(step, index))}
          </div>
          <div className="steps-add">
            <span className="steps-add-label">添加动作</span>
            {STEP_TYPES.map((type) => {
              const branchCount = model.steps.filter((step) => step.type === "branch").length;
              const disabled = type.value === "branch" && branchCount >= MAX_BRANCH_STEPS;
              return (
                <Button
                  key={type.value}
                  variant="ghost"
                  size="xs"
                  type="button"
                  disabled={disabled}
                  title={disabled ? `条件步骤最多 ${MAX_BRANCH_STEPS} 个` : undefined}
                  onClick={() =>
                    setModel((current) => ({
                      ...current,
                      steps: [...current.steps, defaultStep(type.value)],
                    }))
                  }
                >
                  <Icon name="plus" size={13} />
                  <span>{type.label}</span>
                </Button>
              );
            })}
          </div>
        </section>
        <section className="editor-section">
          <h3 className="editor-section-title">数据提取</h3>
          <p className="editor-section-desc">从机器人回复提取数字或文本指标。</p>
          {model.extractRules.length === 0 ? (
            <p className="steps-empty">还没有提取规则。可选一个预设快速开始，或添加自定义规则。</p>
          ) : null}
          <div className="steps-list">{model.extractRules.map((rule, index) => renderExtractRule(rule, index))}</div>
          <div className="steps-add">
            <span className="steps-add-label">添加规则</span>
            {EXTRACT_PRESETS.map((preset) => (
              <Button
                key={preset.name}
                variant="ghost"
                size="xs"
                type="button"
                disabled={model.extractRules.length >= 8}
                title={preset.hint}
                onClick={() => addExtractRule(ruleFromPreset(preset))}
              >
                <Icon name="plus" size={13} />
                <span>{preset.name}</span>
              </Button>
            ))}
            <Button
              variant="ghost"
              size="xs"
              type="button"
              disabled={model.extractRules.length >= 8}
              onClick={() => addExtractRule(defaultExtractRule())}
            >
              <Icon name="plus" size={13} />
              <span>自定义规则</span>
            </Button>
          </div>
          <p className="field-hint">最多 8 条规则；附属配置不写入指令。</p>
        </section>
        <Collapsible className="editor-advanced">
          <CollapsibleTrigger className="editor-advanced-trigger">高级选项</CollapsibleTrigger>
          <CollapsibleContent className="advanced-body">
            <Field
              id={fieldId("keywords")}
              label="成功关键词"
              control={
                <Input
                  id={fieldId("keywords")}
                  value={model.successKeywords}
                  placeholder="签到成功，已签到"
                  onChange={(event) => setField("successKeywords", event.target.value)}
                />
              }
              hint="逗号分隔；命中任一即算成功，留空则无报错即成功。"
            />
            <FieldRow>
              <Field
                id={fieldId("timeout")}
                label="超时（秒）"
                control={
                  <NumberInput
                    className="input"
                    id={fieldId("timeout")}
                    min="5"
                    max="90"
                    step="1"
                    value={model.timeoutSeconds ?? 30}
                    onChange={(timeoutSeconds) => setField("timeoutSeconds", timeoutSeconds)}
                  />
                }
              />
              <Field
                id={fieldId("delete-after")}
                label="执行后删除消息（秒）"
                control={
                  <NumberInput
                    className="input"
                    id={fieldId("delete-after")}
                    min="0"
                    max="3600"
                    step="1"
                    value={model.deleteAfterSeconds ?? 0}
                    onChange={(deleteAfterSeconds) => setField("deleteAfterSeconds", deleteAfterSeconds)}
                  />
                }
                hint="0 表示不删除。"
              />
            </FieldRow>
            <Field
              id={fieldId("step-delay")}
              label="步骤间隔（秒）"
              control={
                <NumberInput
                  className="input"
                  id={fieldId("step-delay")}
                  min="0"
                  max="60"
                  step="1"
                  value={model.stepDelaySeconds ?? 3}
                  onChange={(stepDelaySeconds) => setField("stepDelaySeconds", stepDelaySeconds)}
                />
              }
              hint="默认 3 秒，响应慢可调大。"
            />
            <div className="check-row">
              <Checkbox
                id={fieldId("cleanup")}
                checked={model.cleanupPrevious}
                onCheckedChange={(cleanupPrevious) => setField("cleanupPrevious", cleanupPrevious === true)}
              />
              <Label htmlFor={fieldId("cleanup")}>
                每次执行前删掉上一次自己发的消息（总开关在设置 → 执行）
              </Label>
            </div>
            <div className="check-row">
              <Checkbox
                id={fieldId("retry-enabled")}
                checked={model.retryEnabled}
                onCheckedChange={(checked) => setField("retryEnabled", checked === true)}
              />
              <Label htmlFor={fieldId("retry-enabled")}>
                启用智能重试（失败后按失败分类与退避重新执行整任务）
              </Label>
            </div>
            {model.retryEnabled ? (
              <div className="step-fields">
                <FieldRow>
                  <Field
                    id={fieldId("retry-attempts")}
                    label="总尝试次数（含首次）"
                    control={
                      <NumberInput
                        className="input"
                        id={fieldId("retry-attempts")}
                        min="1"
                        max="10"
                        step="1"
                        value={model.retryMaxAttempts}
                        onChange={(retryMaxAttempts) => setField("retryMaxAttempts", retryMaxAttempts)}
                      />
                    }
                    
                  />
                  <Field
                    id={fieldId("retry-backoff")}
                    label="退避（分钟，逗号分隔）"
                    control={
                      <Input
                        id={fieldId("retry-backoff")}
                        value={model.retryBackoff}
                        placeholder="5,15,45"
                        spellCheck={false}
                        onChange={(event) => setField("retryBackoff", event.target.value)}
                      />
                    }
                    hint="不足时沿用最后一项；0 表示立即重试。"
                  />
                </FieldRow>
                <Field
                  id={fieldId("retry-on")}
                  label="重试条件"
                  control={
                    <div className="form-row">
                      {RETRY_ON_OPTIONS.map((option) => {
                        const id = fieldId(`retry-on-${option.value}`);
                        const checked = model.retryOn.includes(option.value);
                        return (
                          <div className="check-row" key={option.value}>
                            <Checkbox
                              id={id}
                              checked={checked}
                              onCheckedChange={(next) => {
                                const enabled = next === true;
                                setModel((current) => {
                                  let list = enabled
                                    ? [...current.retryOn, option.value]
                                    : current.retryOn.filter((item) => item !== option.value);
                                  if (enabled && option.value === "any") list = ["any"];
                                  else if (enabled) list = list.filter((item) => item !== "any");
                                  return { ...current, retryOn: [...new Set(list)] };
                                });
                              }}
                            />
                            <Label htmlFor={id}>{option.label}</Label>
                          </div>
                        );
                      })}
                    </div>
                  }
                  hint="选中「任意失败」会覆盖其他分类。"
                />
                <div className="check-row">
                  <Checkbox
                    id={fieldId("retry-allow-side-effect")}
                    checked={model.retryAllowSideEffect}
                    onCheckedChange={(checked) =>
                      setField("retryAllowSideEffect", checked === true)
                    }
                  />
                  <Label htmlFor={fieldId("retry-allow-side-effect")}>
                    允许已产生副作用的失败也自动重试（可能重复发送消息或重复点击按钮）
                  </Label>
                </div>
                <p className="field-hint">开启后可能重复发送消息或点击按钮。</p>
              </div>
            ) : null}
          </CollapsibleContent>
        </Collapsible>
      </div>
      <div className="equiv-command">
        <div className="equiv-label">等价指令</div>
        <code className="equiv-text">{commandText}</code>
        <Button
          size="sm"
          type="button"
          onClick={async () => {
            const text = command;
            if (text) await copyText(text, commandHint ? `指令已复制。${commandHint}` : "指令已复制");
          }}
        >
          <Icon name="copy" size={14} />
          <span>复制</span>
        </Button>
        <Button
          size="sm"
          type="button"
          onClick={() => {
            if (isEdit && task?.id) {
              onSaveAsTemplate?.(task);
              return;
            }
            toast("先保存任务，再到任务卡片菜单存为模板", { kind: "info" });
          }}
        >
          <Icon name="plus" size={14} />
          <span>存为模板</span>
        </Button>
      </div>
      {commandHint ? <p className="field-hint">{commandHint}</p> : null}
    </div>
  );
}

export function openTaskEditor(options: TaskEditorOptions = {}): void {
  const { task = null, defaultTarget = "", defaultGroup = "", onSaved, onApplyTemplate, onSaveAsTemplate } = options;
  const isEdit = Boolean(task && task.id);
  const controller: EditorController = { save: () => {}, cancel: () => {} };
  openModal({
    title: isEdit ? "编辑任务" : "新建任务",
    size: "lg",
    body: createElement(TaskEditorDialog, {
      key: `editor-${Date.now()}-${Math.random()}`,
      task,
      defaultTarget,
      defaultGroup,
      onSaved,
      onApplyTemplate,
      onSaveAsTemplate,
      controller,
    }),
    footer: createElement(
      "div",
      { className: "dialog-actions" },
      createElement(
        Button,
        { type: "button", onClick: () => controller.cancel() },
        createElement(Icon, { name: "x", size: 15 }),
        "取消",
      ),
      createElement(
        Button,
        {
          type: "button",
          variant: "primary",
          onClick: (event: React.MouseEvent<HTMLButtonElement>) => controller.save(event.currentTarget),
        },
        createElement(Icon, { name: "check", size: 15 }),
        "保存任务",
      ),
    ),
  });
}
