import { useState, type ReactNode } from "react";
import { checkUpdate } from "@/app/actions";
import {
  describeNodeBuild,
  formatDateTime,
  timezoneOffset,
} from "@/app/format";
import { Icon } from "@/app/icons";
import { useAppState } from "@/app/store";
import { APP_NAME } from "@/components/Brand";
import { Button } from "@/components/ui/button";
import { REPO_URL } from "./constants";

/** 关于页的版本检查状态行（只依赖 updateInfo，不触碰设置表单） */
function UpdateNotice() {
  const info = useAppState((state) => state.updateInfo);
  const [checking, setChecking] = useState(false);

  const recheck = async () => {
    setChecking(true);
    try {
      await checkUpdate({ refresh: true });
    } finally {
      setChecking(false);
    }
  };

  const linkButton = (label: string) => (
    <Button
      variant="bare"
      className="link link-sm"
      type="button"
      disabled={checking}
      aria-busy={checking || undefined}
      onClick={() => void recheck()}
    >
      {checking ? <span className="spinner" aria-hidden="true" /> : null}
      {label}
    </Button>
  );

  if (info === undefined) {
    return (
      <div className="about-update-line">
        <span className="status is-idle">正在检查新版本…</span>
      </div>
    );
  }
  if (!info || !info.latest) {
    return (
      <div className="about-update-line">
        <span className="status is-idle">没查到最新版本（网络或频率限制）</span>
        {linkButton("重试")}
      </div>
    );
  }
  if (info.hasUpdate) {
    // 只接受 GitHub 的 https 地址（服务端来自 Release 的 html_url，仍做一层协议白名单）
    const url = /^https:\/\/github\.com\//i.test(String(info.url || "")) ? info.url : "";
    return (
      <div className="update-notice is-new">
        <Icon name="bolt" size={14} />
        <span>{`有新版本 ${info.latest}（当前 ${info.current}）`}</span>
        {url ? (
          <a className="link" href={url} target="_blank" rel="noopener noreferrer">
            查看更新
          </a>
        ) : null}
        {linkButton("重新检查")}
      </div>
    );
  }
  return (
    <div className="about-update-line">
      <span className="status is-ok">
        <span className="dot ok" />
        已是最新版本
      </span>
      {linkButton("重新检查")}
    </div>
  );
}

function MetaRow({
  label,
  value,
  id,
  mono = false,
}: {
  label: string;
  value: ReactNode;
  id?: string;
  mono?: boolean;
}) {
  return (
    <div className="about-meta-row">
      <dt>{label}</dt>
      <dd className={`about-meta-value${mono ? " is-mono" : ""}`} id={id}>
        {value}
      </dd>
    </div>
  );
}

/** 关于页的版本信息块：应用名 + 版本徽章 + 更新检查 + 构建/节点/机房明细 */
function AboutVersion() {
  const build = useAppState((state) => state.build);
  const runtime = useAppState((state) => state.data?.runtime) || {};
  const appName = APP_NAME;

  const node = describeNodeBuild(build, runtime.build);
  const version = build && build.version ? `v${build.version}` : "…";
  const commit = build && build.commit ? build.commit : "—";
  const buildTime =
    build && build.buildId && build.buildId !== "dev"
      ? String(build.buildId).replace("T", " ").replace("Z", " UTC")
      : build
        ? "—"
        : "读取中…";
  const nodeDot = node.muted ? (node.text.includes("未知") ? "idle" : "ok") : "warn";

  return (
    <div className="about-version">
      <div className="about-hero">
        <span className="about-logo" aria-hidden="true">
          <Icon name="check" size={22} />
        </span>
        <div className="about-hero-main">
          <div className="about-name">{appName}</div>
          <div className="about-sub">Telegram 自动签到控制台</div>
        </div>
        <span className="about-version-badge" id="about-version">
          {version}
        </span>
      </div>
      <div className="about-update-row" id="about-update">
        <UpdateNotice />
      </div>
      <dl className="about-meta">
        <MetaRow label="构建提交" value={commit} id="about-commit" mono />
        <MetaRow label="构建时间" value={buildTime} id="about-build-time" mono />
        <div className="about-meta-row">
          <dt>执行节点</dt>
          <dd className={`about-meta-value${node.muted ? "" : " is-warn"}`}>
            <span className={`dot ${nodeDot}`} id="about-node-dot" />
            <span id="about-node">{node.text}</span>
          </dd>
        </div>
        <MetaRow label="出口机房" value={runtime.colo || "未记录"} mono />
        {runtime.locationHint ? (
          <MetaRow label="部署区域" value={runtime.locationHint} mono />
        ) : null}
      </dl>
    </div>
  );
}

/** 关于里的用量面板（只统计次数，不采集内容） */
function UsagePanel() {
  const events = useAppState((state) => state.data?.events) || null;
  const storage = useAppState((state) => state.data?.runtime?.storage) || null;
  const timezone = useAppState((state) => state.data?.settings);
  const tz = timezoneOffset(timezone);

  if (!events) {
    return <div className="about-build">用量统计：暂无</div>;
  }

  const created = events.tasksCreated || { ui: 0, trigger: 0 };
  const runs = events.runs || { ok: 0, fail: 0 };
  const totalCreated = created.ui + created.trigger;
  const share = totalCreated ? Math.round((created.trigger / totalCreated) * 100) : 0;

  const item = (label: string, value: string, hint: string | null) => (
    <div className="usage-item" key={label}>
      <div className="usage-value num">{value}</div>
      <div className="usage-label">{label}</div>
      {hint ? <div className="usage-hint">{hint}</div> : null}
    </div>
  );

  const trend = Array.isArray(events.trend) ? events.trend : [];
  const peak = Math.max(1, ...trend.map((point) => point.ok + point.fail));

  const chart = trend.length ? (
    <div className="usage-trend">
      {trend.map((point) => (
        <div
          key={point.date}
          className="usage-trend-col"
          title={`${point.date}：成功 ${point.ok} · 失败 ${point.fail}`}
        >
          <div className="usage-trend-bar">
            <span
              className="usage-trend-ok"
              style={{ height: `${Math.round((point.ok / peak) * 100)}%` }}
            />
            <span
              className="usage-trend-fail"
              style={{ height: `${Math.round((point.fail / peak) * 100)}%` }}
            />
          </div>
          <div className="usage-trend-label">{point.date}</div>
        </div>
      ))}
    </div>
  ) : null;

  const storageItem = (() => {
    if (!storage) return null;
    const mb = storage.bytes / (1024 * 1024);
    const used =
      mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(storage.bytes / 1024))} KB`;
    return item(
      "存储占用",
      used,
      `${storage.percent}% · 上限约 ${Math.round(storage.limitBytes / 1024 ** 3)} GB`,
    );
  })();

  return (
    <div className="stack-sm">
      {chart}
      <div className="usage-grid">
        {item(
          "首次登录",
          events.firstLoginAt ? formatDateTime(events.firstLoginAt, tz) : "—",
          null,
        )}
        {item("任务", String(totalCreated), totalCreated ? `指令建 ${share}%` : "还没有任务")}
        {item("执行", String(runs.ok + runs.fail), `成功 ${runs.ok} · 失败 ${runs.fail}`)}
        {item("故障已处理", String(events.failureHandled || 0), null)}
        {storageItem}
      </div>
    </div>
  );
}

/** 「关于」分组：版本信息、用量趋势与外链 */
export function AboutPanel() {
  return (
    <>
      <AboutVersion />
      <UsagePanel />
      <div className="about-links">
        <a className="link" href={`${REPO_URL}#readme`} target="_blank" rel="noopener noreferrer">
          使用说明
        </a>
        <a
          className="link"
          href={`${REPO_URL}/blob/main/docs/DEPLOY.md`}
          target="_blank"
          rel="noopener noreferrer"
        >
          部署与排查
        </a>
        <a
          className="link"
          href={`${REPO_URL}/blob/main/SECURITY.md`}
          target="_blank"
          rel="noopener noreferrer"
        >
          安全说明
        </a>
        <a
          className="link"
          href={`${REPO_URL}/issues`}
          target="_blank"
          rel="noopener noreferrer"
        >
          反馈问题
        </a>
      </div>
    </>
  );
}
