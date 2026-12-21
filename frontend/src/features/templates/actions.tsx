/**
 * 模板库交互：套用（变量填写 → 预填任务编辑器）、详情预览、导出 JSON、
 * 从任务生成模板、导入预览与确认、复制内置模板。
 */
import { useRef, useState } from "react";
import { api } from "@/app/api";
import { closeModal, confirmDialog, copyText, openModal, toast, withLoading } from "@/app/feedback";
import { Icon } from "@/app/icons";
import { getState } from "@/app/store";
import type { Task, TemplateImportPreview, TemplatePackage, TemplateVariable } from "@/app/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { refreshState } from "@/app/actions";
import { activeTaskGroupName } from "@/features/tasks/group";
import { openTaskEditor } from "@/features/tasks/TaskEditorDialog";
import { compactJsonByteSize, MAX_TEMPLATE_IMPORT_BYTES } from "./importSize";
import {
  applyTemplateDraft,
  confirmTemplateImportText,
  copyBuiltinTemplate,
  createTemplateFromTask,
  deleteTemplate,
  previewTemplateImport,
  refreshTemplateLibrary,
  saveTemplatePackage,
} from "@/features/tasks/templates";

/** 模板写入后同步刷新模板库与 /api/state（任务页页签计数依赖后者） */
async function refreshTemplateViews(): Promise<void> {
  await Promise.all([refreshTemplateLibrary(true), refreshState({ silent: true })]);
}

export function templateSourceLabel(source: string | undefined): string {
  if (source === "builtin") return "内置";
  if (source === "import") return "导入";
  return "我的";
}

export function templateJson(template: TemplatePackage): string {
  const { source: _source, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = template;
  return JSON.stringify(rest, null, 2);
}

function downloadText(text: string, filename: string): void {
  const blob = new Blob([text], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function safeFileName(template: TemplatePackage): string {
  const base = (template.id || "template").replace(/[^a-z0-9_-]/gi, "-");
  return `${base}.json`;
}

/* ------------------------------ 套用模板 ------------------------------ */

async function applyTemplateToEditor(template: TemplatePackage, variables: Record<string, string>): Promise<boolean> {
  try {
    const res = await applyTemplateDraft(template.id, template.source, variables);
    void api("/api/events", { method: "POST", body: { name: "template_used" } }).catch(() => undefined);
    const settings = getState().data?.settings || {};
    const draft: Task = {
      ...(res.task || {}),
      id: 0,
      name: res.task?.name || template.name,
    } as Task;
    openTaskEditor({
      task: draft,
      defaultGroup: activeTaskGroupName(),
      defaultTarget: String(settings.defaultTarget || ""),
      onSaved: async () => {
        await refreshState({ silent: true });
      },
      onApplyTemplate: (next) => {
        void openTemplateFlow(next);
      },
    });
    for (const warning of res.warnings || []) toast(warning, { kind: "info" });
    return true;
  } catch (error) {
    toast((error as Error).message || "套用模板失败", { kind: "error" });
    return false;
  }
}

interface VariableController {
  submit: (button: Element | null) => Promise<void>;
}

function VariableForm({
  template,
  controller,
}: {
  template: TemplatePackage;
  controller: VariableController;
}) {
  const variables: TemplateVariable[] = template.variables ?? [];
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(variables.map((item) => [item.key, item.default ?? ""])),
  );

  controller.submit = async (button) => {
    await withLoading(button, async () => {
      const missing = variables.filter(
        (item) => item.default === undefined && !values[item.key]?.trim(),
      );
      if (missing.length) {
        toast(`请填写：${missing.map((item) => item.label).join("、")}`, { kind: "error" });
        return;
      }
      // 成功后 openTaskEditor 会替换当前弹窗，不需要再关闭
      await applyTemplateToEditor(template, values);
    });
  };

  return (
    <div className="stack-sm">
      <p className="hint">{template.description || "填写模板变量后进入任务编辑器，确认目标和时间再保存。"}</p>
      {variables.map((variable) => {
        const id = `tpl-var-${variable.key}`;
        return (
          <div className="field" key={variable.key}>
            <Label htmlFor={id}>
              {variable.label}
              {variable.default === undefined ? (
                <>
                  {" "}
                  <span className="tag">必填</span>
                </>
              ) : null}
            </Label>
            <Input
              id={id}
              value={values[variable.key] ?? ""}
              placeholder={variable.default ?? variable.label}
              onChange={(event) =>
                setValues((current) => ({ ...current, [variable.key]: event.target.value }))
              }
            />
            {variable.description ? <p className="field-hint">{variable.description}</p> : null}
          </div>
        );
      })}
    </div>
  );
}

function openVariableDialog(template: TemplatePackage): void {
  const controller: VariableController = { submit: async () => {} };
  openModal({
    title: `使用模板「${template.name}」`,
    size: "md",
    body: <VariableForm template={template} controller={controller} />,
    footer: (
      <div className="dialog-actions">
        <Button type="button" onClick={() => closeModal()}>
          <Icon name="x" size={15} />
          <span>取消</span>
        </Button>
        <Button
          type="button"
          variant="primary"
          onClick={(event) => {
            void controller.submit(event.currentTarget);
          }}
        >
          <Icon name="check" size={15} />
          <span>使用模板</span>
        </Button>
      </div>
    ),
  });
}

/** 套用模板入口：有变量先弹填写框，否则直接生成任务草稿并打开编辑器 */
export async function openTemplateFlow(template: TemplatePackage): Promise<void> {
  if ((template.variables ?? []).length) {
    openVariableDialog(template);
    return;
  }
  await applyTemplateToEditor(template, {});
}

/* ------------------------------ 详情 / 导出 ------------------------------ */

function TemplateDetailBody({ template }: { template: TemplatePackage }) {
  const variables = template.variables ?? [];
  const tags = template.tags ?? [];
  return (
    <div className="stack-sm">
      <div className="chips">
        <span className="tag">{template.category || "通用"}</span>
        <span className="tag">{templateSourceLabel(template.source)}</span>
        <span className="muted small">{`版本 ${template.version || "1.0.0"}`}</span>
        <span className="muted small">{`作者 ${template.author || "匿名"}`}</span>
        <span className="muted small">{`最低版本 ${template.minAppVersion || "—"}`}</span>
      </div>
      <p className="card-desc">{template.description || "这个模板还没有说明。"}</p>
      {tags.length ? (
        <div className="chips">
          {tags.map((tag) => (
            <span className="tag" key={tag}>
              {tag}
            </span>
          ))}
        </div>
      ) : null}
      {variables.length ? (
        <div className="stack-xs">
          <span className="field-label">模板变量</span>
          <div className="chips">
            {variables.map((item) => (
              <span className="tag" key={item.key}>
                {item.default === undefined
                  ? `${item.label}（必填）`
                  : `${item.label}：${item.default}`}
              </span>
            ))}
          </div>
        </div>
      ) : null}
      <div className="stack-xs">
        <span className="field-label">完整配置</span>
        <Textarea
          className="code-input"
          rows={14}
          readOnly
          spellCheck={false}
          value={templateJson(template)}
          aria-label="模板完整配置"
        />
      </div>
    </div>
  );
}

interface JsonDialogController {
  getText: () => string;
  save?: (button: Element | null) => Promise<void>;
}

function JsonPreviewBody({
  controller,
  initialText,
  editable,
  warnings,
}: {
  controller: JsonDialogController;
  initialText: string;
  editable: boolean;
  warnings: string[];
}) {
  const [text, setText] = useState(initialText);
  controller.getText = () => text;
  return (
    <div className="stack-sm">
      {warnings.length ? (
        <div className="stack-xs">
          {warnings.map((warning) => (
            <p className="field-hint" key={warning}>
              {warning}
            </p>
          ))}
        </div>
      ) : null}
      <p className="hint">
        {editable
          ? "下面是最终导出的 JSON，可以直接修改；保存时会重新校验。"
          : "下面是最终导出的 JSON，已剥离会话哈希、数字目标与运行信息。"}
      </p>
      <Textarea
        className="code-input"
        rows={16}
        spellCheck={false}
        readOnly={!editable}
        value={text}
        aria-label="模板 JSON"
        onChange={(event) => {
          if (editable) setText(event.target.value);
        }}
      />
    </div>
  );
}

function openJsonDialog(options: {
  title: string;
  template: TemplatePackage;
  warnings?: string[];
  editable?: boolean;
  onSave?: (template: TemplatePackage) => Promise<void>;
}): void {
  const controller: JsonDialogController = { getText: () => "" };
  const editable = options.editable === true;
  openModal({
    title: options.title,
    size: "lg",
    body: (
      <JsonPreviewBody
        controller={controller}
        initialText={templateJson(options.template)}
        editable={editable}
        warnings={options.warnings ?? []}
      />
    ),
    footer: (
      <div className="dialog-actions">
        <Button type="button" onClick={() => closeModal()}>
          <Icon name="x" size={15} />
          <span>关闭</span>
        </Button>
        <Button
          type="button"
          onClick={() => {
            void copyText(controller.getText(), "模板 JSON 已复制");
          }}
        >
          <Icon name="copy" size={15} />
          <span>复制</span>
        </Button>
        <Button
          type="button"
          onClick={() => {
            downloadText(controller.getText(), safeFileName(options.template));
          }}
        >
          <Icon name="download" size={15} />
          <span>下载</span>
        </Button>
        {options.onSave ? (
          <Button
            type="button"
            variant="primary"
            onClick={(event) => {
              const button = event.currentTarget;
              void withLoading(button, async () => {
                let parsed: unknown;
                try {
                  parsed = JSON.parse(controller.getText());
                } catch {
                  toast("JSON 格式不正确，请检查后再保存", { kind: "error" });
                  return;
                }
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                  toast("模板必须是 JSON 对象", { kind: "error" });
                  return;
                }
                try {
                  await options.onSave?.(parsed as TemplatePackage);
                  closeModal();
                } catch (error) {
                  toast((error as Error).message || "保存模板失败", { kind: "error" });
                }
              });
            }}
          >
            <Icon name="check" size={15} />
            <span>保存为模板</span>
          </Button>
        ) : null}
      </div>
    ),
  });
}

/** 详情弹窗：预览完整配置 */
export function openTemplateDetail(template: TemplatePackage): void {
  openModal({
    title: template.name,
    size: "lg",
    body: <TemplateDetailBody template={template} />,
    footer: (
      <div className="dialog-actions">
        <Button type="button" onClick={() => closeModal()}>
          <Icon name="x" size={15} />
          <span>关闭</span>
        </Button>
        <Button
          type="button"
          onClick={() => {
            openJsonDialog({ title: `导出「${template.name}」`, template });
          }}
        >
          <Icon name="download" size={15} />
          <span>导出 JSON</span>
        </Button>
        {template.source === "builtin" ? (
          <Button
            type="button"
            onClick={(event) => {
              const button = event.currentTarget;
              void withLoading(button, async () => {
                try {
                  const copied = await copyBuiltinTemplate(template.id);
                  toast(`已复制为我的模板「${copied.name}」`, { kind: "ok" });
                  await refreshTemplateViews();
                } catch (error) {
                  toast((error as Error).message || "复制模板失败", { kind: "error" });
                }
              });
            }}
          >
            <Icon name="copy" size={15} />
            <span>复制为我的模板</span>
          </Button>
        ) : null}
        <Button
          type="button"
          variant="primary"
          onClick={(event) => {
            const button = event.currentTarget;
            void withLoading(button, async () => {
              closeModal(true);
              await openTemplateFlow(template);
            });
          }}
        >
          <Icon name="play" size={15} />
          <span>使用模板</span>
        </Button>
      </div>
    ),
  });
}

/* ------------------------------ 从任务生成模板 ------------------------------ */

type FromTaskMode = "save" | "export";

export async function openTemplateFromTaskDialog(task: Task, mode: FromTaskMode = "save"): Promise<void> {
  try {
    const res = await createTemplateFromTask(task.id);
    openJsonDialog({
      title: mode === "save" ? "存为模板" : "导出模板 JSON",
      template: res.template,
      warnings: res.warnings ?? [],
      editable: true,
      onSave: async (parsed) => {
        const saved = await saveTemplatePackage(parsed);
        toast(`已存为模板「${saved.name}」`, { kind: "ok" });
        await refreshTemplateViews();
      },
    });
  } catch (error) {
    toast((error as Error).message || "生成模板失败", { kind: "error" });
  }
}

interface TaskPickController {
  submit: (button: Element | null) => Promise<void>;
}

function TaskPickForm({
  tasks,
  controller,
}: {
  tasks: Task[];
  controller: TaskPickController;
}) {
  const [taskId, setTaskId] = useState<string>(String(tasks[0]?.id ?? ""));
  controller.submit = async (button) => {
    const picked = tasks.find((item) => String(item.id) === taskId);
    if (!picked) {
      toast("先选择一个任务", { kind: "error" });
      return;
    }
    await withLoading(button, async () => {
      closeModal(true);
      await openTemplateFromTaskDialog(picked, "save");
    });
  };
  return (
    <div className="stack-sm">
      <p className="hint">选择一个任务，生成可分享的模板 JSON；会话哈希、数字目标和运行信息会自动剥离。</p>
      <div className="field">
        <Label htmlFor="tpl-pick-task">任务</Label>
        <Select value={toSelectValue(taskId)} onValueChange={(next) => setTaskId(fromSelectValue(next))}>
          <SelectTrigger id="tpl-pick-task">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {tasks.map((task) => (
              <SelectItem key={task.id} value={String(task.id)}>
                {`#${task.id} ${task.name || "未命名任务"}`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}

/** 模板页入口：先选任务，再生成模板 JSON */
export function openTemplatePickTaskDialog(): void {
  const tasks = Array.isArray(getState().data?.tasks) ? getState().data!.tasks! : [];
  if (!tasks.length) {
    toast("还没有任务，先创建一个任务再存为模板", { kind: "info" });
    return;
  }
  const controller: TaskPickController = { submit: async () => {} };
  openModal({
    title: "从任务存为模板",
    size: "md",
    body: <TaskPickForm tasks={tasks} controller={controller} />,
    footer: (
      <div className="dialog-actions">
        <Button type="button" onClick={() => closeModal()}>
          <Icon name="x" size={15} />
          <span>取消</span>
        </Button>
        <Button
          type="button"
          variant="primary"
          onClick={(event) => {
            void controller.submit(event.currentTarget);
          }}
        >
          <Icon name="check" size={15} />
          <span>生成 JSON</span>
        </Button>
      </div>
    ),
  });
}

/* ------------------------------ 导入模板 ------------------------------ */

interface ImportController {
  submit: (button: Element | null) => Promise<void>;
}

function ImportForm({ initialText, controller }: { initialText: string; controller: ImportController }) {
  const [text, setText] = useState(initialText);
  const fileInputRef = useRef<HTMLInputElement>(null);
  controller.submit = async (button) => {
    const value = text.trim();
    if (!value) {
      toast("先粘贴或选择模板 JSON 文件", { kind: "error" });
      return;
    }
    const compactSize = compactJsonByteSize(value);
    if (compactSize !== null && compactSize > MAX_TEMPLATE_IMPORT_BYTES) {
      toast("模板内容压缩后不能超过 64 KB", { kind: "error" });
      return;
    }
    await withLoading(button, async () => {
      try {
        const preview = await previewTemplateImport(value);
        closeModal(true);
        openTemplateImportPreview(value, preview);
      } catch (error) {
        toast((error as Error).message || "解析模板失败", { kind: "error" });
      }
    });
  };
  return (
    <div className="stack-sm">
      <p className="hint">支持粘贴 JSON 或选择 .json 文件（压缩后不超过 64 KB、最多 50 个模板）；导入前会先预览校验结果。</p>
      <div className="input-row">
        <Button size="sm" type="button" onClick={() => fileInputRef.current?.click()}>
          <Icon name="upload" size={15} />
          <span>选择文件</span>
        </Button>
        <Input
          ref={fileInputRef}
          type="file"
          accept="application/json,.json"
          className="hidden-file"
          aria-label="选择模板 JSON 文件"
          onChange={async (event) => {
            const file = event.target.files && event.target.files[0];
            if (!file) return;
            if (!/\.json$/i.test(file.name) && file.type !== "application/json") {
              toast("只支持 JSON 文件", { kind: "error" });
              return;
            }
            let content: string;
            try {
              content = await file.text();
            } catch {
              toast("读取文件失败", { kind: "error" });
              return;
            }
            const compactSize = compactJsonByteSize(content);
            if (compactSize !== null && compactSize > MAX_TEMPLATE_IMPORT_BYTES) {
              toast("文件压缩后不能超过 64 KB", { kind: "error" });
              return;
            }
            // 无效 JSON 保留原文，交给预览接口返回具体错误
            setText(content);
          }}
        />
      </div>
      <Textarea
        className="code-input"
        rows={12}
        spellCheck={false}
        placeholder="把模板 JSON 粘贴到这里，或点「选择文件」"
        value={text}
        aria-label="模板 JSON"
        onChange={(event) => setText(event.target.value)}
      />
    </div>
  );
}

function openTemplateImportDialog(initialText = ""): void {
  const controller: ImportController = { submit: async () => {} };
  openModal({
    title: "导入模板",
    size: "lg",
    body: <ImportForm initialText={initialText} controller={controller} />,
    footer: (
      <div className="dialog-actions">
        <Button type="button" onClick={() => closeModal()}>
          <Icon name="x" size={15} />
          <span>取消</span>
        </Button>
        <Button
          type="button"
          variant="primary"
          onClick={(event) => {
            void controller.submit(event.currentTarget);
          }}
        >
          <Icon name="check" size={15} />
          <span>预览导入</span>
        </Button>
      </div>
    ),
  });
}

function openTemplateImportPreview(text: string, preview: TemplateImportPreview): void {
  const items = preview.items ?? [];
  const valid = items.filter((item) => item.ok && item.template).map((item) => item.template!);
  const invalidCount = preview.invalidCount ?? items.filter((item) => !item.ok).length;
  const body = (
    <div className="stack-sm">
      <p className="hint">
        {`共 ${items.length} 个：可导入 ${valid.length} 个${invalidCount ? `，无效 ${invalidCount} 个` : ""}。确认后写入「我的模板」，重复或超限的条目会跳过。`}
      </p>
      <div className="stack-xs tpl-import-list">
        {items.map((item) => (
          <div
            className={item.ok ? "notify-test-result" : "form-error"}
            key={item.index}
          >
            <div className="notify-test-line">
              <Icon name={item.ok ? "check" : "alert"} size={14} />
              <strong>{item.ok ? item.template?.name : item.name || `第 ${item.index + 1} 个模板`}</strong>
            </div>
            <div className="stack-xs">
              {item.ok ? (
                <span className="muted small">
                  {`${item.template?.id} · ${templateSourceLabel("import")}`}
                </span>
              ) : (
                <span className="field-hint is-error">{item.error}</span>
              )}
              {(item.warnings ?? []).map((warning) => (
                <span className="field-hint" key={warning}>
                  {warning}
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
  openModal({
    title: "确认导入",
    size: "lg",
    body,
    footer: (
      <div className="dialog-actions">
        <Button type="button" onClick={() => openTemplateImportDialog(text)}>
          <Icon name="arrowLeft" size={15} />
          <span>返回修改</span>
        </Button>
        {valid.length ? (
          <Button
            type="button"
            variant="primary"
            onClick={(event) => {
              const button = event.currentTarget;
              void withLoading(button, async () => {
                try {
                  const res = await confirmTemplateImportText(text);
                  const created = res.created?.length ?? 0;
                  const skipped = res.skipped?.length ?? 0;
                  toast(
                    `导入完成：新增 ${created} 个${skipped ? `，跳过 ${skipped} 个` : ""}`,
                    { kind: "ok" },
                  );
                  closeModal();
                  await refreshTemplateViews();
                } catch (error) {
                  toast((error as Error).message || "导入模板失败", { kind: "error" });
                }
              });
            }}
          >
            <Icon name="check" size={15} />
            <span>{`确认导入（${valid.length}）`}</span>
          </Button>
        ) : (
          <Button type="button" variant="primary" onClick={() => openTemplateImportDialog(text)}>
            <Icon name="arrowLeft" size={15} />
            <span>修改后重试</span>
          </Button>
        )}
      </div>
    ),
  });
}

/** 导入模板入口：粘贴 / 选择文件 → 预览 → 确认落库 */
export function openTemplateImport(): void {
  openTemplateImportDialog();
}

/* ------------------------------ 导出 / 复制 / 删除 ------------------------------ */

export function openTemplateExport(template: TemplatePackage): void {
  openJsonDialog({ title: `导出「${template.name}」`, template });
}

export async function copyTemplateToMine(template: TemplatePackage): Promise<void> {
  try {
    const copied = await copyBuiltinTemplate(template.id);
    toast(`已复制为我的模板「${copied.name}」`, { kind: "ok" });
    await refreshTemplateViews();
  } catch (error) {
    toast((error as Error).message || "复制模板失败", { kind: "error" });
  }
}

export async function removeTemplateItem(template: TemplatePackage): Promise<void> {
  const confirmed = await confirmDialog({
    title: "删除模板",
    message: `确定删除模板「${template.name}」？删除后无法恢复。`,
    confirmLabel: "删除模板",
    danger: true,
  });
  if (!confirmed) return;
  try {
    await deleteTemplate(template.id);
    toast(`已删除模板「${template.name}」`, { kind: "ok" });
    await refreshTemplateViews();
  } catch (error) {
    toast((error as Error).message || "删除模板失败", { kind: "error" });
  }
}
