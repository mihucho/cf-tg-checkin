import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { withLoading } from "@/app/feedback";
import { describeSteps, serverNow, timezoneOffset } from "@/app/format";
import { Icon } from "@/app/icons";
import { getState, setState, useAppState } from "@/app/store";
import type { Task } from "@/app/types";
import { Banner, CountSummary, EmptyState, PageHead } from "@/components/PagePrimitives";
import { SlidingTabs } from "@/components/SlidingTabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  batchToggleEnabled,
  deleteSelectedTasks,
  exportTasks,
  openEditor,
  openTaskDetail,
  runAll,
} from "@/features/tasks/actions";
import { openBatchGroupDialog } from "@/features/tasks/BatchGroupDialog";
import {
  activeTaskGroup,
  setActiveTaskGroup,
  TASK_GROUP_EVENT,
  taskGroupList,
  tasksInGroup,
} from "@/features/tasks/group";
import { openGroupRename } from "@/features/tasks/GroupRenameDialog";
import { openImportDialog } from "@/features/tasks/ImportDialog";
import { TaskCard } from "@/features/tasks/TaskCard";
import { TaskGroupRail } from "@/features/tasks/TaskGroupRail";
import { taskDuplicateKey } from "@/features/tasks/fingerprint";
import { TemplateChips } from "@/features/tasks/TemplateChips";
import { migrateLocalTemplates } from "@/app/actions";
import { MonitorView } from "@/features/monitors/MonitorView";
import { openTemplateImport } from "@/features/templates/actions";
import { TemplatesView } from "@/features/templates/TemplatesView";

type TasksPageTab = "tasks" | "templates" | "monitors";

function parsePageTab(value: string): TasksPageTab {
  if (value === "templates") return "templates";
  if (value === "monitors") return "monitors";
  return "tasks";
}

function SelectionBar({ visible }: { visible: Task[] }) {
  const selection = useAppState((state) => state.taskSelection);
  const count = selection.size;
  const allSelected = visible.length > 0 && visible.every((task) => selection.has(task.id));

  const toggleAll = () => {
    setState((current) => {
      const next = new Set(current.taskSelection);
      if (allSelected) visible.forEach((task) => next.delete(task.id));
      else visible.forEach((task) => next.add(task.id));
      return { taskSelection: next };
    });
  };

  return (
    <div className="selection-bar">
      <div className="selection-actions">
        <Button size="sm" type="button" onClick={toggleAll}>
          <Icon name={allSelected ? "x" : "check"} size={14} />
          <span>{allSelected ? "取消全选" : `全选本页 ${visible.length} 个`}</span>
        </Button>
        <Button size="sm" type="button" disabled={!count} onClick={() => openBatchGroupDialog()}>
          <Icon name="list" size={14} />
          <span>设为分组…</span>
        </Button>
        <Button size="sm" type="button" disabled={!count} onClick={() => void batchToggleEnabled(true)}>
          <Icon name="power" size={14} />
          <span>全部启用</span>
        </Button>
        <Button size="sm" type="button" disabled={!count} onClick={() => void batchToggleEnabled(false)}>
          <Icon name="power" size={14} />
          <span>全部停用</span>
        </Button>
        <Button size="sm" variant="danger" type="button" disabled={!count} onClick={() => void deleteSelectedTasks()}>
          <Icon name="trash" size={14} />
          <span>{count ? `删除所选（${count}）` : "删除所选"}</span>
        </Button>
        <Button
          size="sm"
          type="button"
          onClick={() => setState({ taskSelectMode: false, taskSelection: new Set<number>() })}
        >
          <Icon name="x" size={14} />
          <span>退出选择</span>
        </Button>
      </div>
    </div>
  );
}

export function TasksPage() {
  const data = useAppState((state) => state.data);
  const taskSearch = useAppState((state) => state.taskSearch);
  const selectMode = useAppState((state) => state.taskSelectMode);
  const selection = useAppState((state) => state.taskSelection);
  const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
  const stats = data?.stats;
  const settings = data?.settings;
  const tz = timezoneOffset(settings);
  const totalTemplates = stats?.totalTemplates ?? 0;
  const totalMonitors = stats?.totalMonitors ?? 0;
  const enabledTaskCount = tasks.filter((task) => task.enabled).length;
  const enabledMonitorCount = stats?.enabledMonitors ?? 0;

  const [groupKey, setGroupKey] = useState(() => activeTaskGroup());
  const [pageTab, setPageTab] = useState<TasksPageTab>("tasks");
  const [appliedSearch, setAppliedSearch] = useState(() => getState().taskSearch);
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [now, setNow] = useState(() => serverNow());
  const searchTimerRef = useRef<number | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);

  /** 定位到任务区域顶部（筛选栏吸顶时按其在文档流中的原始位置计算） */
  const scrollToTasksTop = () => {
    const head = document.querySelector<HTMLElement>(".page-head");
    if (!head) return;
    const navHeight =
      document.querySelector<HTMLElement>(".nav-wrap")?.getBoundingClientRect().height ?? 0;
    const naturalTop = window.scrollY + head.getBoundingClientRect().bottom;
    const target = Math.max(0, naturalTop - navHeight - 8);
    if (target < window.scrollY) window.scrollTo({ top: target, behavior: "auto" });
  };

  useEffect(() => {
    const sync = () => setGroupKey(activeTaskGroup());
    window.addEventListener(TASK_GROUP_EVENT, sync);
    return () => window.removeEventListener(TASK_GROUP_EVENT, sync);
  }, []);

  useEffect(() => {
    void migrateLocalTemplates();
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(serverNow()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(
    () => () => {
      if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    },
    [],
  );

  const applySearchNow = () => {
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    scrollToTasksTop();
    setAppliedSearch(getState().taskSearch);
  };

  const onSearchChange = (value: string) => {
    setState({ taskSearch: value });
    if (searchTimerRef.current !== null) window.clearTimeout(searchTimerRef.current);
    searchTimerRef.current = window.setTimeout(() => {
      searchTimerRef.current = null;
      scrollToTasksTop();
      setAppliedSearch(value);
    }, 200);
  };

  const clearSearch = () => {
    if (searchTimerRef.current !== null) {
      window.clearTimeout(searchTimerRef.current);
      searchTimerRef.current = null;
    }
    scrollToTasksTop();
    setState({ taskSearch: "" });
    setAppliedSearch("");
  };

  const toggleSelected = (id: number, checked?: boolean) => {
    setState((current) => {
      const next = new Set(current.taskSelection);
      const should = checked === undefined ? !next.has(id) : checked;
      if (should) next.add(id);
      else next.delete(id);
      return { taskSelection: next };
    });
  };

  // 检出重复任务
  const buckets = new Map<string, Task[]>();
  for (const task of tasks) {
    const key = taskDuplicateKey(task);
    const list = buckets.get(key);
    if (list) list.push(task);
    else buckets.set(key, [task]);
  }
  const duplicates = [...buckets.values()].filter((group) => group.length > 1);

  const groups = taskGroupList(tasks);
  const storedGroup = groupKey;
  const activeKey = groups.items.some((item) => item.key === storedGroup) ? storedGroup : "";
  const activeLabel = groups.items.find((item) => item.key === activeKey)?.label || "全部";

  /** 搜索命中：任务名 / 目标 / 分组 / 动作文本 / 编号 */
  const query = appliedSearch.trim().toLowerCase();
  const matchesSearch = (task: Task) => {
    if (!query) return true;
    const haystack = [
      task.name,
      task.group,
      `#${task.id}`,
      task.target?.username,
      task.target?.id,
      task.target?.title,
      ...(task.targets ?? []).flatMap((item) => [item.username, item.id, item.title]),
      describeSteps(task.steps),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  };

  const header = (
    <PageHead
      eyebrow="自动化"
      title="任务"
      description="管理定时执行的签到与自动化任务。"
      actions={[
        ...(tasks.length
          ? [
              <Button
                key="run-all"
                type="button"
                onClick={(event) => void runAll(event.currentTarget, activeKey, activeLabel)}
              >
                <Icon name="bolt" size={15} />
                <span>{activeKey ? `执行「${activeLabel}」` : "执行全部"}</span>
              </Button>,
              <Button
                key="select"
                type="button"
                onClick={() =>
                  setState((current) => ({
                    taskSelectMode: !current.taskSelectMode,
                    taskSelection: current.taskSelectMode ? new Set<number>() : current.taskSelection,
                  }))
                }
              >
                <Icon name={selectMode ? "x" : "list"} size={15} />
                <span>{selectMode ? "退出选择" : "批量操作"}</span>
              </Button>,
            ]
          : []),
        <DropdownMenu key="more">
          <DropdownMenuTrigger asChild>
            <Button ref={moreBtnRef} type="button" aria-label="更多操作">
              <Icon name="more" size={16} strokeWidth={2.2} />
              <span>更多</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent aria-label="任务导入与导出">
            <DropdownMenuItem onSelect={() => openImportDialog()}>
              <Icon name="download" size={15} />
              <span className="menu-item-label">导入任务</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openTemplateImport()}>
              <Icon name="upload" size={15} />
              <span className="menu-item-label">导入模板</span>
            </DropdownMenuItem>
            {tasks.length ? (
              <DropdownMenuItem
                onSelect={() => {
                  void withLoading(moreBtnRef.current, () => exportTasks(activeKey, activeLabel));
                }}
              >
                <Icon name="upload" size={15} />
                <span className="menu-item-label">{activeKey ? `导出「${activeLabel}」` : "导出全部"}</span>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>,
        <Button key="new" variant="primary" type="button" onClick={() => openEditor(null)}>
          <Icon name="plus" size={15} />
          <span>新建任务</span>
        </Button>,
      ]}
    />
  );

  const visible = tasks.length ? tasksInGroup(tasks, activeKey).filter(matchesSearch) : [];
  const taskPanel = !tasks.length ? (
    <div className="card card-pad">
      <EmptyState
        iconName="list"
        title="还没有任务"
        text="可以从模板开始，也可以手动新建，或直接在收藏夹发一条指令让它自己建。"
        actions={[
          <Button key="new" variant="primary" type="button" onClick={() => openEditor(null)}>
            <Icon name="plus" size={15} />
            <span>新建任务</span>
          </Button>,
          <Button key="guide" variant="subtle" asChild>
            <a href="#/settings">
              <Icon name="terminal" size={15} />
              <span>看看指令怎么写</span>
            </a>
          </Button>,
        ]}
      />
      <TemplateChips />
    </div>
  ) : (
    <>
      {duplicates.length ? (
        <Banner kind="warn">
          <strong>{`有 ${duplicates.length} 组任务的设置一模一样`}</strong>
          <p>{`${duplicates.map((group) => `#${group.map((task) => task.id).join(" / #")}`).join("；")} 会同时触发、重复发送，建议只保留一个。`}</p>
        </Banner>
      ) : null}

      <div className={`tk-toolbar${filtersExpanded ? " is-expanded" : " is-collapsed"}`}>
        <TaskGroupRail
          groups={groups.items}
          activeKey={activeKey}
          onSelect={(key) => {
            scrollToTasksTop();
            setActiveTaskGroup(key);
            setGroupKey(key);
          }}
          onRename={(item) => openGroupRename(item)}
        />
        <Input
          icon={<Icon name="search" size={15} />}
          wrapClassName="tk-search"
          id="task-search"
          type="search"
          placeholder="搜索任务名、目标或动作"
          aria-label="搜索任务"
          value={taskSearch}
          onChange={(event) => onSearchChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            applySearchNow();
          }}
        />
        <Button
          variant="icon"
          className="m-filter-toggle"
          type="button"
          aria-expanded={filtersExpanded}
          aria-label={filtersExpanded ? "收起搜索" : "展开搜索"}
          onClick={() => setFiltersExpanded((expanded) => !expanded)}
        >
          <Icon name="chevron" size={16} />
        </Button>
      </div>

      {visible.length ? (
        <motion.div
          key={`${activeKey}|${query}`}
          className="tk-grid"
          role="list"
          initial="hidden"
          animate="show"
          variants={{
            hidden: {},
            show: { transition: { staggerChildren: 0.055, delayChildren: 0.04 } },
          }}
        >
          <AnimatePresence>
            {visible.map((task, index) => (
              <TaskCard
                key={task.id}
                task={task}
                selecting={selectMode}
                selected={selectMode && selection.has(task.id)}
                featured={index === 0 && visible.length > 1}
                tz={tz}
                now={now}
                onRowClick={() => {
                  if (selectMode) toggleSelected(task.id);
                  else void openTaskDetail(task);
                }}
                onToggleSelect={(checked) => toggleSelected(task.id, checked)}
              />
            ))}
          </AnimatePresence>
        </motion.div>
      ) : (
        <div className="card card-pad">
          <EmptyState
            iconName="list"
            title={appliedSearch.trim() ? "没有匹配的任务" : "这个分组还没有任务"}
            text={
              appliedSearch.trim()
                ? `试试别的关键字，或者把「${appliedSearch.trim()}」清掉。`
                : "在编辑器里给任务填上分组名，它就会出现在这里。"
            }
            actions={
              appliedSearch.trim()
                ? [
                    <Button key="clear" type="button" onClick={clearSearch}>
                      <Icon name="x" size={15} />
                      <span>清空搜索</span>
                    </Button>,
                  ]
                : [
                    <Button key="new" variant="primary" type="button" onClick={() => openEditor(null)}>
                      <Icon name="plus" size={15} />
                      <span>新建任务</span>
                    </Button>,
                  ]
            }
          />
        </div>
      )}

      {selectMode ? <SelectionBar visible={visible} /> : null}
    </>
  );

  const selectPageTab = (key: string) => setPageTab(parsePageTab(key));

  const summary =
    pageTab === "tasks"
      ? {
          label: "任务数量统计",
          items: [
            { label: "总数", value: tasks.length },
            { label: "启用", value: enabledTaskCount },
            { label: "停用", value: tasks.length - enabledTaskCount },
          ],
        }
      : pageTab === "templates"
        ? {
            label: "模板数量统计",
            items: [
              { label: "总数", value: totalTemplates },
              { label: "内置", value: stats?.builtinTemplates ?? 0 },
              { label: "我的", value: stats?.myTemplates ?? 0 },
            ],
          }
        : {
            label: "监控数量统计",
            items: [
              { label: "总数", value: totalMonitors },
              { label: "启用", value: enabledMonitorCount },
              { label: "停用", value: totalMonitors - enabledMonitorCount },
              { label: "上限", value: stats?.monitorLimit ?? 0 },
            ],
          };

  return (
    <>
      {header}
      <div className="tk-page-tabs">
        <div className="tk-tabs-row">
          <SlidingTabs
            activeKey={pageTab}
            className="st-tabs"
            indicatorClassName="st-tab-indicator"
            itemClassName="st-tab"
            activeItemClassName="is-active"
            role="tablist"
            ariaLabel="任务页内容"
            items={[
              {
                key: "tasks",
                label: "任务",
                icon: <Icon name="list" size={15} />,
                badge: <span className="st-tab-count num">{tasks.length}</span>,
              },
              {
                key: "templates",
                label: "模板",
                icon: <Icon name="terminal" size={15} />,
                badge: <span className="st-tab-count num">{totalTemplates}</span>,
              },
              {
                key: "monitors",
                label: "监控",
                icon: <Icon name="target" size={15} />,
                badge: <span className="st-tab-count num">{totalMonitors}</span>,
              },
            ]}
            onChange={selectPageTab}
          />
          <CountSummary label={summary.label} items={summary.items} />
        </div>
        {pageTab === "tasks" ? (
          <div className="page-narrow">{taskPanel}</div>
        ) : pageTab === "templates" ? (
          <div className="page-narrow">
            <TemplatesView />
          </div>
        ) : (
          <div className="page-narrow">
            <MonitorView />
          </div>
        )}
      </div>
    </>
  );
}

export default TasksPage;
