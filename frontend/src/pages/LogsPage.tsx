import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { timezoneOffset } from "@/app/format";
import { Icon, type IconName } from "@/app/icons";
import { getState, setState, useAppState } from "@/app/store";
import type { LogEntry } from "@/app/types";
import { EmptyState, PageHead } from "@/components/PagePrimitives";
import { SlidingTabs } from "@/components/SlidingTabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  EMPTY_SELECT_VALUE,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select";
import { useServerTick } from "@/hooks/useServerTick";
import { clearLogs, loadLogs, reloadLogsFromFirstPage } from "@/features/logs/actions";
import { LogItem } from "@/features/logs/LogItem";
import { logAtMillis, logDayKey, logDayLabel, pageNumbers } from "@/features/logs/helpers";

const LEVEL_CHIPS: Array<["" | "ok" | "fail", string, IconName]> = [
  ["", "全部", "list"],
  ["ok", "成功", "check"],
  ["fail", "失败", "x"],
];

const TIME_OPTIONS: Array<[string, string]> = [
  ["", "全部时间"],
  ["1", "近 1 小时"],
  ["24", "近 24 小时"],
  ["168", "近 7 天"],
];

const PAGE_SIZES = [10, 20, 50, 100];
const LOG_STAGGER_SECONDS = 0.045;
const LOG_STAGGER_DELAY_SECONDS = 0.03;
const PAGER_PADDING_X = 36;
const PAGER_PADDING_X_COMPACT = 28;
const PAGER_ACTIONS_RESERVE = 300;
const PAGER_NAV_RESERVE_COMPACT = 162;

interface LogDay {
  key: string;
  label: string;
  logs: LogEntry[];
}

export function LogsPage() {
  const state = useAppState();
  const [searchText, setSearchText] = useState(() => getState().logQuery);
  const [refreshing, setRefreshing] = useState(false);
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const searchTimer = useRef<number | undefined>(undefined);
  const pagerRef = useRef<HTMLDivElement | null>(null);
  const [pagerLayout, setPagerLayout] = useState(() => {
    const viewport = typeof window === "undefined" ? 1132 : window.innerWidth;
    const compact = viewport <= 720;
    return {
      width: Math.max(0, Math.min(1132, viewport - (compact ? 32 : 48))),
      compact,
    };
  });

  const logs = Array.isArray(state.logs) ? state.logs : [];
  const now = useServerTick();
  const timezone = timezoneOffset(state.data?.settings);
  const hasPager = state.logPages > 1;

  useEffect(() => {
    if (!hasPager) return;
    const measure = () => {
      const width = pagerRef.current?.getBoundingClientRect().width ?? 0;
      const compact = window.innerWidth <= 720;
      setPagerLayout((prev) => (prev.width === width && prev.compact === compact ? prev : { width, compact }));
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (pagerRef.current) observer?.observe(pagerRef.current);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [hasPager]);

  /** 定位到日志区域顶部（工具栏处于吸顶状态时按其在文档流中的原始位置计算） */
  const scrollToLogTop = () => {
    const head = document.querySelector<HTMLElement>(".page-head");
    if (!head) return;
    const navHeight =
      document.querySelector<HTMLElement>(".nav-wrap")?.getBoundingClientRect().height ?? 0;
    const naturalTop = window.scrollY + head.getBoundingClientRect().bottom;
    const target = Math.max(0, naturalTop - navHeight - 8);
    if (target < window.scrollY) window.scrollTo({ top: target, behavior: "auto" });
  };

  useEffect(() => {
    const current = getState();
    if (current.logs === null && !current.logsError && current.logsRequestId === 0) {
      void loadLogs({ silent: true });
    }
    return () => {
      if (searchTimer.current !== undefined) window.clearTimeout(searchTimer.current);
    };
  }, []);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await loadLogs({ replay: true });
    } finally {
      setRefreshing(false);
    }
  };

  const handleSearchChange = (event: ChangeEvent<HTMLInputElement>) => {
    const raw = event.target.value;
    setSearchText(raw);
    const value = raw.trim();
    if (value === getState().logQuery) return;
    setState({ logQuery: value });
    if (searchTimer.current !== undefined) window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => {
      scrollToLogTop();
      void reloadLogsFromFirstPage();
    }, 350);
  };

  const selectLevel = async (value: "" | "ok" | "fail") => {
    scrollToLogTop();
    setState({ logLevel: value });
    await reloadLogsFromFirstPage();
  };

  const goPage = (page: number) => {
    if (page === getState().logPage) return;
    scrollToLogTop();
    setState({ logPage: page });
    void loadLogs({ replay: true });
  };

  const tasksForFilter = Array.isArray(state.data?.tasks) ? state.data.tasks : [];
  const totalKnown = state.logsTotal !== undefined && state.logsTotal !== null;

  const header = (
    <PageHead
      eyebrow="记录"
      title="日志"
      description="任务执行记录与错误细节。点击行可展开细节，服务端只保留最近 2000 条。"
      actions={[
        <Button key="refresh" loading={refreshing} onClick={() => void handleRefresh()}>
          <Icon name="refresh" size={15} />
          <span>刷新</span>
        </Button>,
        <Button key="clear" variant="danger" onClick={() => void clearLogs()}>
          <Icon name="trash" size={15} />
          <span>清空日志</span>
        </Button>,
      ]}
    />
  );

  const filters = (
    <div className={`card lg-toolbar${filtersExpanded ? " is-expanded" : " is-collapsed"}`}>
      <Input
        icon={<Icon name="search" size={15} />}
        wrapClassName="lg-search"
        id="log-search"
        type="search"
        placeholder="搜索日志内容…"
        aria-label="搜索日志"
        value={searchText}
        onChange={handleSearchChange}
      />
      <SlidingTabs
        className="lg-seg"
        indicatorClassName="lg-seg-indicator"
        itemClassName="lg-seg-btn"
        activeItemClassName="is-active"
        role="group"
        ariaLabel="按结果筛选"
        activeKey={state.logLevel || "all"}
        items={LEVEL_CHIPS.map(([value, label, icon]) => ({
          key: value || "all",
          label,
          icon: <Icon name={icon} size={13} />,
        }))}
        onChange={(key) => void selectLevel(key === "all" ? "" : (key as "ok" | "fail"))}
      />
      <Select
        value={toSelectValue(state.logTaskId || "")}
        onValueChange={(next) => {
          scrollToLogTop();
          setState({ logTaskId: fromSelectValue(next) });
          void reloadLogsFromFirstPage();
        }}
      >
        <SelectTrigger className="lg-select-trigger" aria-label="按任务筛选">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={EMPTY_SELECT_VALUE}>全部任务</SelectItem>
          {tasksForFilter.map((task) => (
            <SelectItem key={task.id} value={String(task.id)}>
              {`#${task.id} ${task.name}`}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select
        value={toSelectValue(state.logSinceHours ? String(state.logSinceHours) : "")}
        onValueChange={(next) => {
          scrollToLogTop();
          setState({ logSinceHours: Number(fromSelectValue(next)) || 0 });
          void reloadLogsFromFirstPage();
        }}
      >
        <SelectTrigger className="lg-select-trigger lg-time-select" aria-label="按时间范围筛选">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {TIME_OPTIONS.map(([value, label]) => (
            <SelectItem key={value || "all"} value={toSelectValue(value)}>
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <span className="lg-total num" id="log-total">
        {totalKnown ? `共 ${state.logsTotal} 条` : "共 — 条"}
      </span>
      <Button
        variant="icon"
        className="m-filter-toggle"
        type="button"
        aria-expanded={filtersExpanded}
        aria-label={filtersExpanded ? "收起筛选" : "展开筛选"}
        onClick={() => setFiltersExpanded((expanded) => !expanded)}
      >
        <Icon name="chevron" size={16} />
      </Button>
    </div>
  );

  let body: ReactNode;
  if (state.logsError) {
    body = (
      <>
        {header}
        {filters}
        <div className="card card-pad">
          <EmptyState
            iconName="alert"
            title="日志读取失败"
            text={state.logsError}
            actions={[
              <Button key="retry" type="button" onClick={() => void handleRefresh()}>
                <Icon name="refresh" size={15} />
                <span>重试</span>
              </Button>,
            ]}
          />
        </div>
      </>
    );
  } else if (state.logs === null) {
    body = (
      <>
        {header}
        {filters}
        <div className="card card-pad">
          <p className="hint">正在读取日志…</p>
        </div>
      </>
    );
  } else if (!logs.length) {
    const filtered = Boolean(state.logLevel || state.logTaskId || state.logQuery || state.logSinceHours);
    const resetFilters = () => {
      scrollToLogTop();
      setSearchText("");
      setState({ logLevel: "", logTaskId: "", logQuery: "", logSinceHours: 0, logPage: 1 });
      void loadLogs({ silent: true, replay: true });
    };
    body = (
      <>
        {header}
        {filters}
        <div className="card card-pad">
          <EmptyState
            iconName="list"
            title={filtered ? "没有符合条件的日志" : "还没有执行记录"}
            text={
              filtered
                ? "换个筛选条件再试试，或清空筛选查看全部日志。"
                : "运行任务、或发一条消息指令之后，结果会出现在这里。"
            }
            actions={
              filtered
                ? [
                    <Button key="clear" type="button" onClick={resetFilters}>
                      <Icon name="x" size={15} />
                      <span>清空筛选</span>
                    </Button>,
                  ]
                : [
                    <Button key="back" asChild>
                      <a href="#/tasks">
                        <Icon name="arrowLeft" size={15} />
                        <span>回到任务</span>
                      </a>
                    </Button>,
                  ]
            }
          />
        </div>
      </>
    );
  } else {
    // 按自然日分组（使用设置里的时区偏移，与服务端口径一致）
    const days: LogDay[] = [];
    for (const log of logs) {
      const at = logAtMillis(log);
      const key = logDayKey(at, timezone);
      let day = days.find((item) => item.key === key);
      if (!day) {
        day = { key, label: logDayLabel(key, at, timezone), logs: [] };
        days.push(day);
      }
      day.logs.push(log);
    }

    let timelineOffset = 0;
    const timelineDays = days.map((day) => {
      const startIndex = timelineOffset;
      timelineOffset += day.logs.length;
      return { day, startIndex };
    });

    let pager: ReactNode = null;
    if (state.logPages > 1) {
      const pagerContentWidth = Math.max(
        0,
        pagerLayout.width - (pagerLayout.compact ? PAGER_PADDING_X_COMPACT : PAGER_PADDING_X),
      );
      const pageListMaxWidth = Math.max(
        0,
        pagerContentWidth - (pagerLayout.compact ? PAGER_NAV_RESERVE_COMPACT : PAGER_ACTIONS_RESERVE),
      );
      const visiblePages = pageNumbers(state.logPage, state.logPages, {
        maxWidth: pageListMaxWidth,
        compact: pagerLayout.compact,
      });
      pager = (
        <div className="card lg-pager" ref={pagerRef}>
          <div className="lg-pager-info">
            {`第 ${state.logPage} / ${state.logPages} 页 · 共 ${state.logsTotal ?? logs.length} 条`}
          </div>
          <div className="lg-pager-actions">
            <Select
              value={String(state.logPageSize)}
              onValueChange={(next) => {
                scrollToLogTop();
                setState({ logPageSize: Number(next) || 20 });
                void reloadLogsFromFirstPage();
              }}
            >
              <SelectTrigger className="lg-select-trigger lg-pager-size" aria-label="每页条数">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PAGE_SIZES.map((size) => (
                  <SelectItem key={size} value={String(size)}>
                    {`每页 ${size}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span className="lg-pager-break" aria-hidden="true" />
            <Button
              size="sm"
              className="lg-pager-btn"
              type="button"
              disabled={state.logPage <= 1}
              onClick={() => goPage(state.logPage - 1)}
            >
              <Icon name="arrowLeft" size={14} />
              <span>上一页</span>
            </Button>
            {visiblePages.map((item, index) =>
              item === "…" ? (
                <span className="pager-gap" key={`gap-${index}`}>
                  …
                </span>
              ) : (
                <Button
                  key={item}
                  size="sm"
                  className={`lg-pager-btn lg-pager-num${item === state.logPage ? " is-current" : ""}`}
                  type="button"
                  aria-current={item === state.logPage ? "page" : undefined}
                  onClick={() => goPage(item)}
                >
                  {String(item)}
                </Button>
              ),
            )}
            <Button
              size="sm"
              className="lg-pager-btn"
              type="button"
              disabled={state.logPage >= state.logPages}
              onClick={() => goPage(state.logPage + 1)}
            >
              <span>下一页</span>
              <Icon name="arrowRight" size={14} />
            </Button>
          </div>
        </div>
      );
    } else if (state.logsTotal && state.logsTotal > 0) {
      pager = (
        <div className="card lg-pager">
          <div className="lg-pager-info">{`共 ${state.logsTotal} 条`}</div>
        </div>
      );
    }

    body = (
      <>
        {header}
        {filters}
        <div className="lg-timeline">
          {timelineDays.map(({ day, startIndex }) => {
            const dayDelay = LOG_STAGGER_DELAY_SECONDS + startIndex * LOG_STAGGER_SECONDS;
            const parts = day.key.split("-");
            const dayNum = String(Number(parts[2]) || parts[2]);
            const shortDate = `${parts[1]}/${parts[2]}`;
            const isRelative = day.label === "今天" || day.label === "昨天";
            const railLabel = isRelative ? day.label : day.label.replace(/\d+日$/, "");
            return (
              <motion.section
                className="lg-day"
                key={`${day.key}-${state.logsListVersion}`}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: 0.18, ease: "easeOut", delay: dayDelay }}
              >
                <div className="lg-day-rail">
                  <div className="lg-day-num num">{dayNum}</div>
                  <div className="lg-day-label">{railLabel}</div>
                  <div className="lg-day-sub num">
                    {isRelative ? (
                      <>
                        <span>{shortDate}</span>
                        <span className="lg-day-dot" aria-hidden="true">
                          ·
                        </span>
                      </>
                    ) : null}
                    <span>{`${day.logs.length} 条`}</span>
                  </div>
                </div>
                <div className="card lg-card">
                  <motion.ul
                    key={`${day.key}-${state.logsListVersion}`}
                    initial="hidden"
                    animate="show"
                    variants={{
                      hidden: {},
                      show: {
                        transition: {
                          staggerChildren: LOG_STAGGER_SECONDS,
                          delayChildren: dayDelay,
                        },
                      },
                    }}
                  >
                    <AnimatePresence>
                      {day.logs.map((log) => (
                        <LogItem key={log.id} log={log} now={now} timezone={timezone} />
                      ))}
                    </AnimatePresence>
                  </motion.ul>
                </div>
              </motion.section>
            );
          })}
        </div>
        {pager ? createPortal(pager, document.body) : null}
      </>
    );
  }

  return <>{body}</>;
}
