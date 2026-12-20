import { Children, createElement, useEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from "react";
import { api } from "@/app/api";
import { closeModal, copyText, openModal, toast, withLoading } from "@/app/feedback";
import { peerKindLabel, targetLabel } from "@/app/format";
import { Icon } from "@/app/icons";
import { useAppState } from "@/app/store";
import type { Task, TaskSchedule, TaskStep, Target, TaskTemplate } from "@/app/types";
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
import { taskGroupNames } from "./group";
import {
  removeTemplate,
  saveTemplateFromCommand,
  TASK_TEMPLATES,
  type TaskTemplateDef,
} from "./templates";

const STEP_TYPES = [
  { value: "text", label: "发送文本" },
  { value: "random", label: "随机文本" },
  { value: "click", label: "点击按钮" },
  { value: "number", label: "发送数字" },
  { value: "wait", label: "等待" },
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
  autoRetry: boolean;
  /** 用户是否手动改过任务名（决定以后目标补全时能不能自动改名） */
  nameTouched: boolean;
  group: string;
  /** 多目标：第一个是主目标，其余放在这里（`|` 分隔） */
  extraTargets: string;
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
  onApplyTemplate?: (template: TaskTemplateDef) => void;
}

interface EditorController {
  save: (button: Element | null) => void;
  cancel: () => void;
}

interface TaskEditorDialogProps extends Required<Pick<TaskEditorOptions, "defaultTarget" | "defaultGroup">> {
  task: Task | null;
  onSaved?: (task?: unknown) => void | Promise<void>;
  onApplyTemplate?: (template: TaskTemplateDef) => void;
  controller: EditorController;
}

function TaskEditorDialog({
  task,
  defaultTarget,
  defaultGroup,
  onSaved,
  onApplyTemplate,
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
      autoRetry: task ? Boolean(task.autoRetry) : false,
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

  const targetInputRef = useRef<HTMLInputElement>(null);
  const groupNewRef = useRef<HTMLInputElement>(null);
  const focusGroupNewRef = useRef(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const commandSeqRef = useRef(0);

  const serverTemplates = useAppState((state) => state.data?.settings?.templates);
  const customTemplates = Array.isArray(serverTemplates)
    ? serverTemplates.filter((item): item is TaskTemplate => Boolean(item && item.command))
    : [];
  const templates: TaskTemplateDef[] = [
    ...TASK_TEMPLATES,
    ...customTemplates.map((item) => ({ ...item, custom: true })),
  ];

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
      timeoutSeconds: clampInt(m.timeoutSeconds, 5, 90, 30),
      stepDelaySeconds: clampInt(m.stepDelaySeconds, 0, 60, 3),
      deleteAfterSeconds: clampInt(m.deleteAfterSeconds, 0, 3600, 0),
      cleanupPrevious: Boolean(m.cleanupPrevious),
      group: String(m.group || "").trim() || undefined,
      threadId: null,
      source: "ui",
    };
  }

  async function generateCommand(m: EditorModel) {
    const seq = ++commandSeqRef.current;
    try {
      const payload = buildCommandPayload(m);
      const res = await api<{ command?: string }>("/api/command", { method: "POST", body: payload });
      if (seq !== commandSeqRef.current) return;
      const text = String(res.command || "");
      setCommand(text);
      setCommandText(text || "（还不能生成：检查目标和动作）");
    } catch (error) {
      if (seq !== commandSeqRef.current) return;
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
          timeoutSeconds: clampInt(model.timeoutSeconds, 5, 90, 30),
          stepDelaySeconds: clampInt(model.stepDelaySeconds, 0, 60, 3),
          deleteAfterSeconds: clampInt(model.deleteAfterSeconds, 0, 3600, 0),
          cleanupPrevious: Boolean(model.cleanupPrevious),
          autoRetry: Boolean(model.autoRetry),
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
    if (!query) {
      return (
        <p className="field-hint">
          {defaultTarget
            ? `留空时使用设置里的默认目标：${defaultTarget}`
            : "填 @username 或数字 ID；点「解析」可以确认解析到的会话。"}
        </p>
      );
    }
    if (model.resolved && model.resolvedFor === query) {
      const peerKind = model.resolved.peerKind;
      return (
        <div className="resolved-chip">
          <Icon name="check" size={14} />
          <span>{targetLabel(model.resolved)}</span>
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
      <p className={targetMessage ? "field-hint is-error" : "field-hint"}>
        {targetMessage || "未解析。保存时会按原值写入目标，服务端发送时再解析。"}
      </p>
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
              <p className="field-hint">只执行一次，执行后任务会自动停用（若服务端支持）。</p>
            ) : null}
          </FieldRow>
        ) : s.kind === "window" ? (
          <>
            <FieldRow>
              <Field id={fieldId("time")} label="窗口开始" control={timeInput("time", s.time)} />
              <Field id={fieldId("windowEnd")} label="窗口结束" control={timeInput("windowEnd", s.windowEnd)} />
            </FieldRow>
            <p className="field-hint">在起止时间之间随机挑一个时间点执行一次。</p>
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
            <p className="field-hint">例如 120 表示每 2 小时执行一次。</p>
          </>
        ) : null}
        <FieldRow>
          <Field
            id={fieldId("jitterSeconds")}
            label="随机延迟（秒）"
            control={numberInput("jitterSeconds", s.jitterSeconds, { min: 0, max: 3600, step: 1 })}
            hint="每次执行前随机等 0–N 秒，避免每次都踩在同一秒。"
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
          hint="每次执行随机挑一条发送。"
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
              hint="按按钮文字定位：优先完全一致，其次包含匹配。"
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
          hint="有些机器人用数字键盘交互，直接发数字即可。"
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
          hint="用于等机器人回复或翻牌动画。"
        />
      );
    }
    return null;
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
              if (!template.custom) {
                return (
                  <Button
                    key={template.id}
                    variant="bare"
                    className="chip chip-button"
                    type="button"
                    title={template.desc}
                    onClick={apply}
                  >
                    <Icon name="terminal" size={12} />
                    <span>{template.name}</span>
                  </Button>
                );
              }
              return (
                <span key={template.id} className="chip chip-custom">
                  <Button
                    variant="bare"
                    className="chip-button"
                    type="button"
                    title={template.command}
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
                      void removeTemplate(template.id).then(() => closeModal());
                    }}
                  >
                    <Icon name="x" size={12} />
                  </Button>
                </span>
              );
            })}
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
            hint="选「未分组」表示不归类；列表左侧的分组栏可以按分组筛选和重命名。"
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
              hint="多个目标用 | 分隔，会依次执行同一组动作。最多 8 个，目标越多单次执行越慢。"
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
          <p className="editor-section-desc">按顺序执行。需要等机器人回复时，中间加一步「等待」即可。</p>
          <div className="steps-list">
            {model.steps.length === 0 ? (
              <p className="steps-empty">还没有动作。签到任务通常需要至少一步，例如发送「签到」或点击「立即签到」。</p>
            ) : null}
            {model.steps.map((step, index) => renderStepRow(step, index))}
          </div>
          <div className="steps-add">
            <span className="steps-add-label">添加动作</span>
            {STEP_TYPES.map((type) => (
              <Button
                key={type.value}
                variant="ghost"
                size="xs"
                type="button"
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
            ))}
          </div>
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
              hint="用逗号分隔。机器人回复里出现任意一个词就算成功；留空则只要没报错就算成功。"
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
                hint="0 表示不删除。非 0 时在发送后该秒数删除自己发出的消息。"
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
              hint="每执行完一步的停顿时间，默认 3 秒。机器人响应慢可调大。"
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
                id={fieldId("auto-retry")}
                checked={model.autoRetry}
                onCheckedChange={(autoRetry) => setField("autoRetry", autoRetry === true)}
              />
              <Label htmlFor={fieldId("auto-retry")}>
                定时执行失败后自动重试一次（会重新执行一遍步骤，命令会再发一次；对重复发送敏感的机器人不要开）
              </Label>
            </div>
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
            if (text) await copyText(text, "指令已复制");
          }}
        >
          <Icon name="copy" size={14} />
          <span>复制</span>
        </Button>
        <Button
          size="sm"
          type="button"
          onClick={() => {
            void saveTemplateFromCommand(model.name.trim() || "我的模板", command);
          }}
        >
          <Icon name="plus" size={14} />
          <span>存为模板</span>
        </Button>
      </div>
    </div>
  );
}

export function openTaskEditor(options: TaskEditorOptions = {}): void {
  const { task = null, defaultTarget = "", defaultGroup = "", onSaved, onApplyTemplate } = options;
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
