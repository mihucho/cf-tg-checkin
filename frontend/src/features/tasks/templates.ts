import { api } from "@/app/api";
import { toast } from "@/app/feedback";
import { getState, setState } from "@/app/store";
import type { TaskTemplate } from "@/app/types";

export { migrateLocalTemplates } from "@/app/actions";

export interface TaskTemplateDef extends TaskTemplate {
  desc?: string;
  custom?: boolean;
}

/**
 * 常用模板：直接写成指令文本，由 /api/trigger/parse 解析后填进编辑器。
 * 这样模板和指令语法永远一致（改了语法模板自动跟着变）。
 */
export const TASK_TEMPLATES: TaskTemplateDef[] = [
  {
    id: "daily",
    name: "每日打卡",
    desc: "每天到点发一句「签到」，用关键词判定成功",
    command: "9.00 签到 #kw:签到成功",
  },
  {
    id: "menu",
    name: "两级菜单签到",
    desc: "/start → 点「个人资料」→ 点「签到」",
    command: "9.00 /start btn:个人资料 btn:签到 #kw:签到成功",
  },
  {
    id: "random",
    name: "每日随机问候",
    desc: "在时间窗口里随机挑一句发出去",
    command: "8.30-10.00 rand:早上好|午安|晚上好",
  },
  {
    id: "reminder",
    name: "群里定时提醒",
    desc: "每天固定时间发一段固定内容",
    command: "9.00 该打卡啦 #keep",
  },
];

export const CUSTOM_TEMPLATES_KEY = "cf-tg.customTemplates";

/** 自定义模板存服务端设置里（跨设备同步）；localStorage 只用于首次迁移旧数据 */
export function loadCustomTemplates(): TaskTemplate[] {
  const settings = getState().data?.settings;
  const fromServer = settings && settings.templates;
  if (Array.isArray(fromServer)) {
    return fromServer.filter((item): item is TaskTemplate => Boolean(item && item.command));
  }
  return [];
}

/** 编辑器和任务页的模板列表：内置 + 自定义 */
export function editorTemplates(): TaskTemplateDef[] {
  return [...TASK_TEMPLATES, ...loadCustomTemplates().map((item) => ({ ...item, custom: true }))];
}

async function persistTemplates(list: TaskTemplate[]): Promise<void> {
  const res = await api<{ settings?: { templates?: TaskTemplate[] } }>("/api/settings", {
    method: "POST",
    body: { templates: list.slice(0, 20) },
  });
  const stored = (res.settings && res.settings.templates) || list.slice(0, 20);
  setState((current) => {
    if (!current.data) return {};
    return {
      data: {
        ...current.data,
        settings: { ...(current.data.settings || {}), templates: stored },
      },
    };
  });
}

/** 把当前编辑器里的配置存成模板（服务端，跨设备） */
export async function saveTemplateFromCommand(name: string, command: string): Promise<void> {
  const trimmed = String(command || "").trim();
  if (!trimmed) {
    toast("先生成一个等价指令，再存为模板", { kind: "error" });
    return;
  }
  const list = [...loadCustomTemplates()];
  const label = String(name || "我的模板").trim().slice(0, 20) || "我的模板";
  if (list.some((item) => item.command === trimmed)) {
    toast("已经有一样的模板了", { kind: "info" });
    return;
  }
  list.unshift({ id: `t${Date.now()}`, name: label, command: trimmed });
  try {
    await persistTemplates(list);
    toast(`已存为模板「${label}」`, { kind: "ok" });
  } catch (error) {
    toast((error as Error).message || "保存模板失败", { kind: "error" });
  }
}

export async function removeTemplate(id: string): Promise<void> {
  try {
    await persistTemplates(loadCustomTemplates().filter((item) => item.id !== id));
  } catch (error) {
    toast((error as Error).message || "删除模板失败", { kind: "error" });
  }
}
