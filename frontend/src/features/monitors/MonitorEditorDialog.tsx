/** 新建/编辑监控弹窗：来源解析、关键词/排除词、匹配模式、转发去向、间隔/静默/限额与试运行预览 */
import { createElement, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { api } from "@/app/api";
import { closeModal, openModal, toast, withLoading } from "@/app/feedback";
import { targetLabel } from "@/app/format";
import { Icon } from "@/app/icons";
import type { Monitor, MonitorTestResponse, Target } from "@/app/types";
import { Banner } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { createMonitor, testMonitor, updateMonitor, type MonitorPayload } from "./api";
import { joinMonitorKeywords, splitMonitorKeywords } from "./keywords";

export interface MonitorEditorController {
  save: (button: Element | null) => void;
  cancel: () => void;
}

interface MonitorEditorProps {
  monitor: Monitor | null;
  controller: MonitorEditorController;
  onSaved?: () => void | Promise<void>;
}

interface MonitorForm {
  name: string;
  sourceQuery: string;
  sourceResolved: Target | null;
  include: string;
  exclude: string;
  matchMode: "any" | "all";
  useRegex: boolean;
  forwardMode: "self" | "target";
  forwardQuery: string;
  forwardResolved: Target | null;
  pollMinutes: string;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  dailyCap: string;
  notify: boolean;
  enabled: boolean;
}

const QUIET_HOURS = Array.from({ length: 24 }, (_, hour) => hour);

function queryOfTarget(target: Target | null | undefined): string {
  if (!target) return "";
  if (target.username) return `@${target.username}`;
  return String(target.id ?? "");
}

function targetFromQuery(query: string): Target | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const link = /^(?:https?:\/\/)?(?:t|telegram)\.me\/([A-Za-z0-9_]{3,})(?:[?#].*)?$/i.exec(trimmed);
  if (link) return { kind: "channel", id: `@${link[1]}`, username: link[1] };
  if (/^@?[A-Za-z0-9_]{3,}$/.test(trimmed)) {
    const username = trimmed.replace(/^@/, "");
    return { kind: "channel", id: `@${username}`, username };
  }
  if (/^-?\d+$/.test(trimmed)) return { kind: "channel", id: trimmed };
  return null;
}

function sameTargetPeer(a: Target, b: Target): boolean {
  const key = (value: unknown) => String(value ?? "").trim().replace(/^@/, "").toLowerCase();
  const aUser = key(a.username);
  const bUser = key(b.username);
  if (aUser && bUser && aUser === bUser) return true;
  const aId = key(a.id);
  const bId = key(b.id);
  return Boolean(aId && bId && aId === bId);
}

function initialForm(monitor: Monitor | null): MonitorForm {
  const forwardTo = monitor?.forwardTo;
  const isSelf = !forwardTo || forwardTo === "self";
  return {
    name: monitor?.name ?? "",
    sourceQuery: queryOfTarget(monitor?.source),
    sourceResolved: monitor?.source ? { ...monitor.source } : null,
    include: joinMonitorKeywords(monitor?.include, Boolean(monitor?.useRegex)),
    exclude: joinMonitorKeywords(monitor?.exclude, Boolean(monitor?.useRegex)),
    matchMode: monitor?.matchMode === "all" ? "all" : "any",
    useRegex: Boolean(monitor?.useRegex),
    forwardMode: isSelf ? "self" : "target",
    forwardQuery: isSelf ? "" : queryOfTarget(forwardTo as Target),
    forwardResolved: isSelf ? null : { ...(forwardTo as Target) },
    pollMinutes: String(monitor?.pollMinutes ?? 5),
    quietEnabled: Boolean(monitor?.quietHours),
    quietStart: String(monitor?.quietHours?.start ?? 0),
    quietEnd: String(monitor?.quietHours?.end ?? 8),
    dailyCap: String(monitor?.dailyCap ?? 50),
    notify: monitor?.notify !== false,
    enabled: monitor ? monitor.enabled !== false : true,
  };
}

function buildPayload(form: MonitorForm): MonitorPayload | string {
  const name = form.name.trim();
  if (!name) return "请填写监控名称";
  const source = form.sourceResolved ?? targetFromQuery(form.sourceQuery);
  if (!source) return "请先解析来源，或填写 @频道名 / 数字 id";
  if (source.kind === "user" || source.peerKind === "user" || source.peerKind === "bot") {
    return "来源只能是频道或群组，不支持私聊";
  }
  const include = splitMonitorKeywords(form.include, form.useRegex);
  if (!include.length) return "请至少填写一个关键词";
  let forwardTo: "self" | Target = "self";
  if (form.forwardMode === "target") {
    const target = form.forwardResolved ?? targetFromQuery(form.forwardQuery);
    if (!target) return "请先解析转发去向，或改为转发到收藏夹";
    forwardTo = target;
  }
  const pollMinutes = Number.parseInt(form.pollMinutes, 10);
  if (!Number.isInteger(pollMinutes) || pollMinutes < 1 || pollMinutes > 60) {
    return "轮询间隔需为 1–60 分钟";
  }
  const dailyCap = Number.parseInt(form.dailyCap, 10);
  if (!Number.isInteger(dailyCap) || dailyCap < 1 || dailyCap > 500) {
    return "每日转发上限需为 1–500 条";
  }
  const quietHours = form.quietEnabled
    ? { start: Number(form.quietStart), end: Number(form.quietEnd) }
    : null;
  return {
    name,
    source,
    include,
    exclude: splitMonitorKeywords(form.exclude, form.useRegex),
    matchMode: form.matchMode,
    useRegex: form.useRegex,
    forwardTo,
    notify: form.notify,
    pollMinutes,
    quietHours,
    dailyCap,
    enabled: form.enabled,
  };
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function MonitorEditorDialog({ monitor, controller, onSaved }: MonitorEditorProps) {
  const isEdit = Boolean(monitor && monitor.id);
  const uidRef = useRef("");
  if (!uidRef.current) uidRef.current = Math.random().toString(36).slice(2, 7);
  const fieldId = (name: string) => `monitor-${uidRef.current}-${name}`;
  const initialRef = useRef<MonitorForm | null>(null);
  if (!initialRef.current) initialRef.current = initialForm(monitor);
  const [form, setForm] = useState<MonitorForm>(initialRef.current);
  const [resolvingSource, setResolvingSource] = useState(false);
  const [resolvingForward, setResolvingForward] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<MonitorTestResponse | null>(null);
  const [previewError, setPreviewError] = useState("");

  const update = (patch: Partial<MonitorForm>) => setForm((previous) => ({ ...previous, ...patch }));

  const resolveTarget = async (
    query: string,
    role: "source" | "forward",
  ): Promise<void> => {
    const trimmed = query.trim();
    if (!trimmed) {
      toast(role === "source" ? "先填写来源" : "先填写转发去向", { kind: "error" });
      return;
    }
    if (role === "source") setResolvingSource(true);
    else setResolvingForward(true);
    try {
      const res = await api<{ peer?: Target | null }>("/api/resolve", { method: "POST", body: { query: trimmed } });
      if (!res?.peer) throw new Error("没有解析到目标");
      if (role === "source" && (res.peer.kind === "user" || res.peer.peerKind === "user" || res.peer.peerKind === "bot")) {
        toast("来源只能是频道或群组，不支持私聊", { kind: "error" });
        if (role === "source") update({ sourceResolved: null });
        return;
      }
      if (role === "source") update({ sourceResolved: res.peer });
      else update({ forwardResolved: res.peer });
      toast(`已解析：${targetLabel(res.peer)}`, { kind: "ok" });
    } catch (error) {
      if (role === "source") update({ sourceResolved: null });
      else update({ forwardResolved: null });
      toast(errorText(error, "解析失败"), { kind: "error" });
    } finally {
      if (role === "source") setResolvingSource(false);
      else setResolvingForward(false);
    }
  };

  const runPreview = async () => {
    const payload = buildPayload(form);
    if (typeof payload === "string") {
      toast(payload, { kind: "error" });
      return;
    }
    setPreviewing(true);
    setPreviewError("");
    try {
      const sourceUnchanged = Boolean(monitor && sameTargetPeer(payload.source, monitor.source));
      const res = await testMonitor({
        ...(sourceUnchanged ? {} : { source: payload.source }),
        include: payload.include,
        exclude: payload.exclude,
        matchMode: payload.matchMode,
        useRegex: payload.useRegex,
        ...(monitor?.id ? { monitorId: monitor.id } : {}),
      });
      setPreview(res);
    } catch (error) {
      setPreview(null);
      setPreviewError(errorText(error, "试运行失败"));
    } finally {
      setPreviewing(false);
    }
  };

  const handleSave = async (button: Element | null) => {
    const payload = buildPayload(form);
    if (typeof payload === "string") {
      toast(payload, { kind: "error" });
      return;
    }
    await withLoading(button, async () => {
      try {
        if (isEdit && monitor) {
          await updateMonitor(monitor.id, payload);
          toast(`已保存监控「${payload.name}」`, { kind: "ok" });
        } else {
          await createMonitor(payload);
          toast(`已创建监控「${payload.name}」`, { kind: "ok" });
        }
        await onSaved?.();
        closeModal(true);
      } catch (error) {
        toast(errorText(error, "保存失败"), { kind: "error" });
      }
    });
  };

  controller.save = (button) => void handleSave(button);
  controller.cancel = () => closeModal(true);

  const sourceLabel = form.sourceResolved ? targetLabel(form.sourceResolved) : "";
  const forwardLabel = form.forwardResolved ? targetLabel(form.forwardResolved) : "";

  return (
    <div className="stack-sm">
      <p className="field-hint">
        首次启用或停用后重新启用都会以当前最新消息为基线，不回放历史消息；轮询有间隔延迟，不是实时监听。
      </p>
      {isEdit && monitor && monitor.enabled === false && form.enabled ? (
        <Banner kind="warn">
          <strong>即将重新启用监控</strong>
          <p>保存后将忽略停用期间的新消息，从当前最新消息开始监听，不会补发停用期间的命中。</p>
        </Banner>
      ) : null}
      <div className="field">
        <Label htmlFor={fieldId("name")}>监控名称</Label>
        <Input
          id={fieldId("name")}
          value={form.name}
          maxLength={60}
          placeholder="例如：优惠监控"
          onChange={(event) => update({ name: event.target.value })}
        />
      </div>

      <div className="field">
        <Label htmlFor={fieldId("source")}>来源（频道或群组）</Label>
        <div className="input-row">
          <Input
            id={fieldId("source")}
            value={form.sourceQuery}
            placeholder="@some_channel 或 t.me 链接"
            onChange={(event) => update({ sourceQuery: event.target.value, sourceResolved: null })}
          />
          <Button
            type="button"
            loading={resolvingSource}
            onClick={() => void resolveTarget(form.sourceQuery, "source")}
          >
            <Icon name="target" size={14} />
            <span>解析来源</span>
          </Button>
        </div>
        <p className="field-hint">
          {sourceLabel ? `已解析：${sourceLabel}` : "只支持频道或群组；不支持私聊、收藏夹、控制会话与转发去向本身。"}
        </p>
      </div>

      <div className="form-row">
        <div className="field">
          <Label htmlFor={fieldId("include")}>关键词</Label>
          <Textarea
            id={fieldId("include")}
            rows={3}
            value={form.include}
            placeholder={form.useRegex ? "优惠\\d+\n限免.{0,3}" : "优惠、限免"}
            onChange={(event) => update({ include: event.target.value })}
          />
          <p className="field-hint">
            {form.useRegex
              ? "正则模式每行一条，不按逗号拆分；直接填写正则内容，不支持 /pattern/flags 写法（不建模 flags），最多 20 条。"
              : "多个关键词用逗号或换行分隔，最多 20 个；普通关键词按 Unicode 规范化匹配。"}
          </p>
        </div>
        <div className="field">
          <Label htmlFor={fieldId("exclude")}>排除词</Label>
          <Textarea
            id={fieldId("exclude")}
            rows={3}
            value={form.exclude}
            placeholder={form.useRegex ? "广告|推广" : "广告、推广"}
            onChange={(event) => update({ exclude: event.target.value })}
          />
          <p className="field-hint">
            {form.useRegex
              ? "正则模式每行一条，不按逗号拆分；直接填写正则内容，不支持 /pattern/flags 写法，最多 20 条。"
              : "命中任一排除词就不转发，最多 20 个。"}
          </p>
        </div>
      </div>

      <div className="form-row">
        <div className="field">
          <Label htmlFor={fieldId("match-mode")}>匹配模式</Label>
          <Select
            value={form.matchMode}
            onValueChange={(value) => update({ matchMode: value === "all" ? "all" : "any" })}
          >
            <SelectTrigger id={fieldId("match-mode")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="any">命中任一关键词</SelectItem>
              <SelectItem value="all">同时命中全部关键词</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="field">
          <div className="stack-xs">
            <label className="switch">
              <Switch
                checked={form.useRegex}
                onCheckedChange={(checked) => {
                  const include = checked
                    ? joinMonitorKeywords(splitMonitorKeywords(form.include, false), true)
                    : joinMonitorKeywords(splitMonitorKeywords(form.include, true), false);
                  const exclude = checked
                    ? joinMonitorKeywords(splitMonitorKeywords(form.exclude, false), true)
                    : joinMonitorKeywords(splitMonitorKeywords(form.exclude, true), false);
                  update({ useRegex: checked, include, exclude });
                }}
              />
              <span className="switch-text">按正则匹配</span>
            </label>
            <label className="switch">
              <Switch checked={form.notify} onCheckedChange={(checked) => update({ notify: checked })} />
              <span className="switch-text">命中后通知</span>
            </label>
            <label className="switch">
              <Switch checked={form.enabled} onCheckedChange={(checked) => update({ enabled: checked })} />
              <span className="switch-text">启用监控</span>
            </label>
          </div>
        </div>
      </div>

      <div className="field">
        <Label htmlFor={fieldId("forward-mode")}>转发去向</Label>
        <Select
          value={form.forwardMode}
          onValueChange={(value) =>
            update({
              forwardMode: value === "target" ? "target" : "self",
              ...(value === "target" ? {} : { forwardResolved: null }),
            })
          }
        >
          <SelectTrigger id={fieldId("forward-mode")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="self">收藏夹</SelectItem>
            <SelectItem value="target">指定会话</SelectItem>
          </SelectContent>
        </Select>
        {form.forwardMode === "target" ? (
          <>
            <div className="input-row">
              <Input
                value={form.forwardQuery}
                placeholder="@some_group 或数字 id"
                onChange={(event) => update({ forwardQuery: event.target.value, forwardResolved: null })}
              />
              <Button
                type="button"
                loading={resolvingForward}
                onClick={() => void resolveTarget(form.forwardQuery, "forward")}
              >
                <Icon name="target" size={14} />
                <span>解析</span>
              </Button>
            </div>
            <p className="field-hint">
              {forwardLabel ? `已解析：${forwardLabel}` : "转发目标不能与来源是同一个会话，也不能是控制会话。"}
            </p>
          </>
        ) : (
          <p className="field-hint">转发到收藏夹；如果收藏夹同时是控制会话，转发记录会自动登记为自身消息避免回环。</p>
        )}
      </div>

      <div className="form-row">
        <div className="field">
          <Label htmlFor={fieldId("poll")}>轮询间隔（分钟）</Label>
          <Input
            id={fieldId("poll")}
            type="number"
            min={1}
            max={60}
            value={form.pollMinutes}
            onChange={(event) => update({ pollMinutes: event.target.value })}
          />
        </div>
        <div className="field">
          <Label htmlFor={fieldId("cap")}>每日转发上限</Label>
          <Input
            id={fieldId("cap")}
            type="number"
            min={1}
            max={500}
            value={form.dailyCap}
            onChange={(event) => update({ dailyCap: event.target.value })}
          />
        </div>
      </div>

      <div className="field">
        <label className="switch">
          <Switch
            checked={form.quietEnabled}
            onCheckedChange={(checked) => update({ quietEnabled: checked })}
          />
          <span className="switch-text">静默时段</span>
        </label>
        <p className="field-hint">静默时段只记录命中，不转发也不通知。</p>
      </div>

      {form.quietEnabled ? (
        <div className="form-row">
          <div className="field">
            <Label htmlFor={fieldId("quiet-start")}>静默开始（本地时间）</Label>
            <Select
              value={form.quietStart}
              onValueChange={(value) => update({ quietStart: value })}
            >
              <SelectTrigger id={fieldId("quiet-start")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {QUIET_HOURS.map((hour) => (
                  <SelectItem key={hour} value={String(hour)}>{`${String(hour).padStart(2, "0")}:00`}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="field">
            <Label htmlFor={fieldId("quiet-end")}>静默结束（本地时间）</Label>
            <Select value={form.quietEnd} onValueChange={(value) => update({ quietEnd: value })}>
              <SelectTrigger id={fieldId("quiet-end")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {QUIET_HOURS.map((hour) => (
                  <SelectItem key={hour} value={String(hour)}>{`${String(hour).padStart(2, "0")}:00`}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
      ) : null}

      <div className="field">
        <div className="notify-test">
          <div className="stack-xs">
            <strong>试运行</strong>
            <p className="field-hint">取来源最近 50 条消息按当前规则试匹配，只预览，不会转发或写入命中记录。</p>
          </div>
          <Button type="button" loading={previewing} onClick={() => void runPreview()}>
            <Icon name="play" size={14} />
            <span>试运行预览</span>
          </Button>
        </div>
        {previewError ? <p className="form-error">{previewError}</p> : null}
        {preview ? (
          <div className="notify-test-result">
            <p className="field-hint">
              {`最近 ${preview.checked ?? 0} 条消息，命中 ${preview.matched ?? 0} 条`}
            </p>
            {preview.messages?.length ? (
              <div className="hook-deliveries">
                {preview.messages.map((item) => (
                  <div key={item.id} className="hook-delivery">
                    <div className="hook-delivery-head">
                      <span className="tag">{`#${item.id}`}</span>
                      {item.own ? <span className="tag">自己发送</span> : null}
                      {item.matched ? <span className="hook-status is-sent">命中</span> : null}
                    </div>
                    <p className="hook-delivery-preview">{item.excerpt || item.text || "（无文本）"}</p>
                  </div>
                ))}
              </div>
            ) : (
              <p className="field-hint">最近 50 条消息里没有可预览的内容。</p>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function openMonitorEditor(options: {
  monitor?: Monitor | null;
  onSaved?: () => void | Promise<void>;
} = {}): void {
  const monitor = options.monitor ?? null;
  const controller: MonitorEditorController = { save: () => {}, cancel: () => {} };
  openModal({
    title: monitor ? "编辑监控" : "新建监控",
    size: "lg",
    body: createElement(MonitorEditorDialog, {
      key: `monitor-editor-${Date.now()}-${Math.random()}`,
      monitor,
      controller,
      onSaved: options.onSaved,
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
          onClick: (event: ReactMouseEvent<HTMLButtonElement>) => controller.save(event.currentTarget),
        },
        createElement(Icon, { name: "check", size: 15 }),
        monitor ? "保存监控" : "创建监控",
      ),
    ),
  });
}
