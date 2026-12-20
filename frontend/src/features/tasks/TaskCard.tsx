import { useRef, type MouseEvent } from "react";
import { describeSchedule, describeSteps, formatCountdown, formatFullTime, peerKindLabel, targetLabel, toMillis } from "@/app/format";
import { Icon } from "@/app/icons";
import type { Task } from "@/app/types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cloneTask, deleteTask, openEditor, openTaskDetail, runTask, toggleTask } from "./actions";

/**
 * 点击是否落在「行内的可交互元素」上（按钮 / 链接 / 输入框 / 带 data-no-row-click 的容器）。
 *
 * 注意目标可能是 SVG 元素（图标按钮里点到的是 <path>），它**不是** HTMLElement，
 * 所以这里必须用 Element 判断。
 */
function isInteractiveClick(event: MouseEvent): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest("button, a, input, select, textarea, label, [data-no-row-click]"));
}

interface TaskCardProps {
  task: Task;
  selecting: boolean;
  selected: boolean;
  tz: number;
  now: number;
  onRowClick: () => void;
  onToggleSelect: (checked: boolean) => void;
}

/**
 * 一个任务一张卡片。
 *
 * 一张卡片一行，字段按"重要 → 次要"排：
 * 第一行：状态点 + 任务名 + 徽章 + 操作按钮
 * 第二行：#编号 · 目标（带类型徽章）· 多目标
 * 第三行：调度 · 下次执行 · 最近结果
 * 第四行：动作摘要
 */
export function TaskCard({
  task,
  selecting,
  selected,
  tz,
  now,
  onRowClick,
  onToggleSelect,
}: TaskCardProps) {
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const target = task.target || {};
  const nextRunAt = toMillis(task.nextRunAt);
  const extraTargets = (task.targets?.length ?? 0) > 1 ? `${task.targets?.length ? task.targets.length - 1 : 0} 个附加目标` : "";
  const peerLabel = peerKindLabel(target.peerKind);
  const ok = task.lastResult === "ok";
  const cardClass = `task-card${task.enabled ? "" : " is-disabled"}${selected ? " is-selected" : ""} is-clickable`;

  return (
    <article
      className={cardClass}
      data-id={String(task.id)}
      role="listitem"
      onClick={(event) => {
        if (!event.currentTarget.contains(event.target as Node) || isInteractiveClick(event)) return;
        onRowClick();
      }}
    >
      <div className="task-card-head">
        {selecting ? (
          <label className="cell-select" data-no-row-click="">
            <Checkbox
              className="task-select-box"
              checked={selected}
              aria-label={`选择任务 ${task.name}`}
              onClick={(event) => event.stopPropagation()}
              onCheckedChange={(value) => onToggleSelect(value === true)}
            />
          </label>
        ) : null}
        <span className={`dot ${task.enabled ? "ok" : "idle"}`} title={task.enabled ? "已启用" : "已停用"}></span>
        <span className="task-card-name">{task.name || `任务 #${task.id}`}</span>
        {task.source === "trigger" ? <span className="tag">指令创建</span> : null}
        {peerLabel ? <span className={`tag tag-peer is-${target.peerKind}`}>{peerLabel}</span> : null}
        <span className="task-card-result">
          {!task.lastResult ? (
            <span className="muted">还没执行过</span>
          ) : (
            <div className="result-cell">
              <span
                className={`status ${ok ? "is-ok" : "is-fail"}`}
                title={
                  (task.lastMessage || "") +
                  (Number(task.failStreak) > 0 ? `（已连续失败 ${task.failStreak} 次）` : "")
                }
              >
                <span className={`dot ${ok ? "ok" : "fail"}`}></span>
                <span>{ok ? "成功" : "失败"}</span>
              </span>
            </div>
          )}
        </span>
        <div className="task-card-actions" data-no-row-click="">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="icon"
                className="is-run"
                type="button"
                aria-label="立即执行"
                onClick={() => {
                  void runTask(task);
                }}
              >
                <Icon name="play" size={15} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>立即执行</TooltipContent>
          </Tooltip>
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <Button
                    ref={moreBtnRef}
                    variant="icon"
                    className="task-card-more"
                    type="button"
                    aria-label="更多操作"
                  >
                    <Icon name="more" size={17} strokeWidth={2.2} />
                  </Button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent>更多操作</TooltipContent>
            </Tooltip>
            <DropdownMenuContent aria-label={`任务「${task.name || `#${task.id}`}」的操作`}>
              <DropdownMenuItem onSelect={() => openTaskDetail(task)}>
                <Icon name="info" size={15} />
                <span className="menu-item-label">查看详情</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  void cloneTask(task, moreBtnRef.current);
                }}
              >
                <Icon name="copy" size={15} />
                <span className="menu-item-label">复制任务</span>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openEditor(task)}>
                <Icon name="pencil" size={15} />
                <span className="menu-item-label">编辑任务</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => {
                  void toggleTask(task, moreBtnRef.current);
                }}
              >
                <Icon name="power" size={15} />
                <span className="menu-item-label">{task.enabled ? "停用任务" : "启用任务"}</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                danger
                onSelect={() => {
                  void deleteTask(task);
                }}
              >
                <Icon name="trash" size={15} />
                <span className="menu-item-label">删除任务</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <div className="task-card-meta">
        <span className="task-card-id">#{task.id}</span>
        <span className="task-card-target" title={targetLabel(target)}>
          {targetLabel(target)}
        </span>
        {extraTargets ? <span className="tag">{`+${(task.targets?.length ?? 1) - 1}`}</span> : null}
        {task.threadId ? <span className="task-card-thread">{`话题 ${task.threadId}`}</span> : null}
      </div>
      <div className="task-card-foot">
        <span className="task-card-schedule">{describeSchedule(task.schedule)}</span>
        {task.enabled ? (
          nextRunAt ? (
            <span className="num" title={formatFullTime(nextRunAt, tz)}>
              下次{" "}
              <span className={nextRunAt <= now ? "is-past" : undefined} data-countdown={String(nextRunAt)}>
                {formatCountdown(nextRunAt - now)}
              </span>
            </span>
          ) : (
            <span className="muted">未排期</span>
          )
        ) : (
          <span className="muted">已停用</span>
        )}
      </div>
      <div className="task-card-steps" title={describeSteps(task.steps)}>
        {describeSteps(task.steps)}
      </div>
      {task.lastDetail ? (
        <Collapsible className="task-card-log" data-no-row-click="">
          <CollapsibleTrigger className="task-card-log-trigger">本次步骤日志</CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="task-card-log-body">{task.lastDetail}</pre>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </article>
  );
}
