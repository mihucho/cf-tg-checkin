import { useRef, type MouseEvent } from "react";
import { motion } from "motion/react";
import { describeSchedule, describeSteps, formatCountdown, formatFullTime, peerKindLabel, targetLabel, toMillis } from "@/app/format";
import { Icon } from "@/app/icons";
import { useAppState } from "@/app/store";
import type { MetricOverviewCard, Task } from "@/app/types";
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
import { formatMetricChange, formatMetricValue, metricChangeTone } from "@/features/metrics/format";
import { openTemplateFromTaskDialog } from "@/features/templates/actions";
import { cloneTask, deleteTask, openEditor, openTaskDetail, runTask, toggleTask } from "./actions";

const MAX_CARD_METRICS = 4;

function metricChipLabel(card: MetricOverviewCard, showTarget: boolean): string {
  const change =
    card.dayChange !== null && card.dayChange !== undefined
      ? formatMetricChange(card.dayChange, card.unit)
      : "";
  return [
    showTarget ? card.targetLabel || "" : "",
    card.aggregate === "sum" ? "累计求和" : "",
    card.ruleName || "指标",
    formatMetricValue(card, card.latest),
    change,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * 点击是否落在「行内的可交互元素」上（按钮 / 链接 / 输入框 / 带 data-no-row-click 的容器）。
 *
 * 注意目标可能是 SVG 元素（图标按钮里点到的是 <path>），它**不是** HTMLElement，
 * 所以这里必须用 Element 判断。
 */
function isInteractiveClick(event: MouseEvent): boolean {
  if (!(event.target instanceof Element)) return false;
  return Boolean(event.target.closest("button, a, input, select, textarea, label, [data-no-row-click]"));
}

interface TaskCardProps {
  task: Task;
  selecting: boolean;
  selected: boolean;
  tz: number;
  now: number;
  featured?: boolean;
  onRowClick: () => void;
  onToggleSelect: (checked: boolean) => void;
}

const CARD_VARIANTS = {
  hidden: { opacity: 0, y: 18, scale: 0.98 },
  show: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { type: "spring" as const, stiffness: 420, damping: 34 },
  },
};

/**
 * 一个任务一张卡片。
 *
 * 字段按"重要 → 次要"排：
 * 第一行：状态点 + 任务名 + 结果/来源徽章 + 操作按钮
 * 第二行：目标（带类型徽章 / 附加目标 / 话题 / 编号）
 * 第三行：动作摘要
 * 第四行：调度 + 下次执行倒计时
 */
export function TaskCard({
  task,
  selecting,
  selected,
  tz,
  now,
  featured = false,
  onRowClick,
  onToggleSelect,
}: TaskCardProps) {
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const allMetricCards = useAppState((state) => state.data?.metrics?.cards);
  const taskMetrics = (Array.isArray(allMetricCards) ? allMetricCards : []).filter(
    (card) => card.taskId === task.id,
  );
  const visibleMetrics = taskMetrics.slice(0, MAX_CARD_METRICS);
  const hiddenMetricCount = taskMetrics.length - visibleMetrics.length;
  const showMetricTargets =
    (task.targets?.length ?? 0) > 1 ||
    new Set(taskMetrics.map((card) => card.targetKey || "")).size > 1;
  const target = task.target || {};
  const nextRunAt = toMillis(task.nextRunAt);
  const extraTargets = (task.targets?.length ?? 0) > 1 ? `+${(task.targets?.length ?? 1) - 1}` : "";
  const peerLabel = peerKindLabel(target.peerKind);
  const hasResult = Boolean(task.lastResult);
  const ok = task.lastResult === "ok";
  const cardClass = `tk-card${featured ? " is-featured" : ""}${task.enabled ? "" : " is-disabled"}${selected ? " is-selected" : ""}`;
  const resultTitle =
    (task.lastMessage || "") +
    (Number(task.failStreak) > 0 ? `（已连续失败 ${task.failStreak} 次）` : "");

  return (
    <motion.article
      className={cardClass}
      data-id={String(task.id)}
      role="listitem"
      variants={CARD_VARIANTS}
      exit={{ opacity: 0, scale: 0.95, transition: { duration: 0.16 } }}
      whileHover={{ y: -3, transition: { type: "spring", stiffness: 420, damping: 30 } }}
      onClick={(event) => {
        if (!event.currentTarget.contains(event.target as Node) || isInteractiveClick(event)) return;
        onRowClick();
      }}
    >
      <header className="tk-card-head">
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
        <span className={`dot ${task.enabled ? "ok" : "idle"}`} title={task.enabled ? "已启用" : "已停用"} />
        <h3 className="tk-name">{task.name || `任务 #${task.id}`}</h3>
        {hasResult ? (
          <span className={`tag ${ok ? "tag-ok" : "tag-fail"}`} title={resultTitle || undefined}>
            {ok ? "成功" : "失败"}
          </span>
        ) : null}
        {task.source === "trigger" ? <span className="tag">指令创建</span> : null}
        {peerLabel ? <span className="tag tag-group">{peerLabel}</span> : null}
        {!task.enabled ? <span className="tag">停用</span> : null}
        <div className="tk-actions" data-no-row-click="">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="iconRun"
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
                    className="tk-more"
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
              <DropdownMenuItem
                onSelect={() => {
                  void openTemplateFromTaskDialog(task, "save");
                }}
              >
                <Icon name="plus" size={15} />
                <span className="menu-item-label">存为模板</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                onSelect={() => {
                  void openTemplateFromTaskDialog(task, "export");
                }}
              >
                <Icon name="download" size={15} />
                <span className="menu-item-label">导出为模板</span>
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
      </header>

      <div className="tk-target">
        <span className="tk-id num">{`#${task.id}`}</span>
        <span className="tk-target-main" title={targetLabel(target)}>
          {targetLabel(target)}
        </span>
        {extraTargets ? <span className="tag">{extraTargets}</span> : null}
        {task.threadId ? <span className="tag">{`话题 ${task.threadId}`}</span> : null}
      </div>

      <div className="tk-steps" title={describeSteps(task.steps)}>
        {describeSteps(task.steps)}
      </div>

      {visibleMetrics.length ? (
        <div className="tk-metrics" role="group" aria-label="最新指标">
          {visibleMetrics.map((card) => {
            const hasChange = card.dayChange !== null && card.dayChange !== undefined;
            const fullChange = hasChange ? formatMetricChange(card.dayChange, card.unit) : "";
            const changeText = hasChange ? fullChange.replace(/^较昨日\s*/, "") : "";
            const tone = metricChangeTone(card.dayChange);
            const targetLabelText = showMetricTargets ? card.targetLabel || "" : "";
            return (
              <span
                key={`${card.targetKey || ""}-${card.ruleId}`}
                className="tk-metric-chip"
                title={metricChipLabel(card, showMetricTargets)}
              >
                {targetLabelText ? (
                  <>
                    <span className="tk-metric-target">{targetLabelText}</span>
                    <span className="tk-metric-sep" aria-hidden="true">·</span>
                  </>
                ) : null}
                {card.aggregate === "sum" ? (
                  <span className="tk-metric-aggregate" title="累计求和">
                    累计
                  </span>
                ) : null}
                <span className="tk-metric-name">{card.ruleName || "指标"}</span>
                <span className="tk-metric-value num">{formatMetricValue(card, card.latest)}</span>
                {changeText ? (
                  <>
                    <span className="tk-metric-sep" aria-hidden="true">·</span>
                    <span
                      className={`tk-metric-change is-${tone}`}
                      title={fullChange}
                      aria-label={fullChange}
                    >
                      {changeText}
                    </span>
                  </>
                ) : null}
              </span>
            );
          })}
          {hiddenMetricCount > 0 ? (
            <span
              className="tk-metric-more num"
              title={taskMetrics
                .slice(MAX_CARD_METRICS)
                .map((card) => metricChipLabel(card, showMetricTargets))
                .join(" · ")}
            >
              {`+${hiddenMetricCount}`}
            </span>
          ) : null}
        </div>
      ) : null}

      <footer className="tk-foot">
        <span className="tk-sched">
          <Icon name="clock" size={13} />
          {describeSchedule(task.schedule)}
        </span>
        {task.enabled ? (
          nextRunAt ? (
            <span className="tk-next num" title={formatFullTime(nextRunAt, tz)}>
              <span className={nextRunAt <= now ? "is-past" : undefined} data-countdown={String(nextRunAt)}>
                {formatCountdown(nextRunAt - now)}
              </span>
            </span>
          ) : (
            <span className="tk-next is-off">未排期</span>
          )
        ) : (
          <span className="tk-next is-off">已停用</span>
        )}
      </footer>

      {task.lastDetail ? (
        <Collapsible className="tk-log" data-no-row-click="">
          <CollapsibleTrigger className="task-card-log-trigger">本次步骤日志</CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="tk-log-body">{task.lastDetail}</pre>
          </CollapsibleContent>
        </Collapsible>
      ) : null}
    </motion.article>
  );
}
