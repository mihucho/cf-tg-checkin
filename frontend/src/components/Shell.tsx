import { useEffect, useRef, useState, type ReactNode } from "react";
import { onLogout } from "@/app/actions";
import { formatBuild, formatClock, serverNow, timezoneOffset } from "@/app/format";
import { Icon } from "@/app/icons";
import { setThemeChoice, themeLabel } from "@/app/theme";
import { useAppState, type ThemeChoice, type View } from "@/app/store";
import type { AccountInfo, AppData, BuildInfo } from "@/app/types";
import { Brand } from "@/components/Brand";
import { SlidingTabs } from "@/components/SlidingTabs";
import { Button } from "@/components/ui/button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

const NAV_ITEMS: Array<{ view: View; label: string }> = [
  { view: "overview", label: "概览" },
  { view: "tasks", label: "任务" },
  { view: "logs", label: "日志" },
  { view: "account", label: "账号" },
  { view: "settings", label: "设置" },
];

const THEME_OPTIONS: Array<{ value: ThemeChoice; label: string }> = [
  { value: "system", label: "跟随系统" },
  { value: "light", label: "浅色" },
  { value: "dark", label: "深色" },
];

function NavIcon({ view }: { view: View }) {
  const common = {
    className: "nav-ico",
    viewBox: "0 0 24 24",
    width: 20,
    height: 20,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.7,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  switch (view) {
    case "overview":
      return (
        <svg {...common}>
          <rect x="4" y="4" width="7" height="7" rx="2" />
          <rect x="13" y="4" width="7" height="7" rx="2" />
          <rect x="4" y="13" width="7" height="7" rx="2" />
          <rect x="13" y="13" width="7" height="7" rx="2" />
        </svg>
      );
    case "tasks":
      return (
        <svg {...common}>
          <path d="M4 7.2l1.6 1.6L8.8 5.6" />
          <path d="M12 7.4h8" />
          <path d="M4 12.6l1.6 1.6 3.2-3.2" />
          <path d="M12 12.8h8" />
          <path d="M4 18l1.6 1.6 3.2-3.2" />
          <path d="M12 18.2h8" />
        </svg>
      );
    case "logs":
      return (
        <svg {...common}>
          <path d="M5 7l4.5 5L5 17" />
          <path d="M12 17.2h7" />
        </svg>
      );
    case "account":
      return (
        <svg {...common}>
          <circle cx="12" cy="8" r="3.6" />
          <path d="M4.8 19.6c.9-3.4 3.8-5.2 7.2-5.2s6.3 1.8 7.2 5.2" />
        </svg>
      );
    case "settings":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.1 14.2a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V20.3a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.56-1.03H3.4a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 5.05 9.1a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34H9.5a1.7 1.7 0 0 0 1.03-1.56V3.1a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.09a1.7 1.7 0 0 0 1.56 1.03h.09a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.56 1.03z" />
        </svg>
      );
  }
}

function ThemeGlyph({ kind, className }: { kind: ThemeChoice; className: string }) {
  if (kind === "light") {
    return (
      <svg className={className} viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 3.5v2M12 18.5v2M3.5 12h2M18.5 12h2M6 6l1.4 1.4M16.6 16.6L18 18M18 6l-1.4 1.4M7.4 16.6L6 18" />
      </svg>
    );
  }
  if (kind === "dark") {
    return (
      <svg className={className} viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4 6.8 6.8 0 0 0 20 14.5z" />
      </svg>
    );
  }
  return (
    <svg className={className} viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="4.5" width="17" height="11.5" rx="2" />
      <path d="M8.5 19.5h7M12 16v3.5" />
    </svg>
  );
}

function ThemeMenu() {
  const theme = useAppState((state) => state.theme);
  const [open, setOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => {
      const current =
        contentRef.current?.querySelector<HTMLElement>('[role="menuitemradio"][data-state="checked"]') ||
        contentRef.current?.querySelector<HTMLElement>('[role="menuitemradio"]');
      current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button variant="icon" className="theme-toggle" aria-label={`外观：${themeLabel(theme)}`}>
          <ThemeGlyph kind="system" className="theme-icon theme-icon-system" />
          <ThemeGlyph kind="light" className="theme-icon theme-icon-light" />
          <ThemeGlyph kind="dark" className="theme-icon theme-icon-dark" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent ref={contentRef} align="end" sideOffset={8} className="theme-pop" aria-label="外观">
        <DropdownMenuGroup>
          <DropdownMenuRadioGroup value={theme} onValueChange={(value) => setThemeChoice(value as ThemeChoice)}>
            {THEME_OPTIONS.map((option) => (
              <DropdownMenuRadioItem key={option.value} value={option.value} className="theme-option">
                <span className="theme-option-main">
                  <ThemeGlyph kind={option.value} className="theme-option-icon" />
                  <span>{option.label}</span>
                </span>
                <Icon name="check" size={15} strokeWidth={2} className="theme-check" />
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function accountLabel(account: AccountInfo | null | undefined): string {
  if (!account?.signedIn || !account.me) return "未登录 Telegram";
  const name = account.me.firstName || account.me.username || account.me.id;
  return account.me.username ? `${name} @${account.me.username}` : String(name);
}

function accountInitial(account: AccountInfo | null | undefined): string {
  if (!account?.signedIn || !account.me) return "?";
  const name = String(account.me.firstName || account.me.username || account.me.id || "T").trim();
  return name.slice(0, 1).toUpperCase();
}

function accountHandle(account: AccountInfo | null | undefined): string {
  if (!account?.signedIn || !account.me) return "未登录";
  if (account.me.username) return `@${account.me.username}`;
  return String(account.me.firstName || account.me.id);
}

/** 触屏设备没有 hover：账号区改为点击展开菜单，避免退出入口不可达 */
function useHoverNone(): boolean {
  const [hoverNone, setHoverNone] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(hover: none)").matches,
  );
  useEffect(() => {
    const media = window.matchMedia("(hover: none)");
    const onChange = () => setHoverNone(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);
  return hoverNone;
}

function AccountArea({ account }: { account?: AccountInfo }) {
  const hoverNone = useHoverNone();
  const dot = account?.signedIn ? (account.connected ? "ok" : "warn") : "fail";
  const title = account?.signedIn
    ? `查看 Telegram 账号（${accountLabel(account)}）`
    : "还没有登录 Telegram，点击前往账号页";
  const trigger = (
    <Button
      variant="bare"
      className="nav-avatar"
      id="account-chip"
      type="button"
      title={title}
      aria-label={title}
      onClick={
        hoverNone
          ? undefined
          : () => {
              window.location.hash = "#/account";
            }
      }
    >
      <span className="avatar-dot">{accountInitial(account)}</span>
      <span className="nav-avatar-name">{accountHandle(account)}</span>
      <span className={`dot ${dot}`} />
    </Button>
  );

  if (hoverNone) {
    return (
      <div className="account-area" id="account-area">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={6} className="account-pop" aria-label="账号">
            <DropdownMenuItem
              onSelect={() => {
                void onLogout(null);
              }}
            >
              <Icon name="logout" size={16} />
              <span>退出</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  }

  return (
    <div className="account-area" id="account-area">
      <HoverCard openDelay={0} closeDelay={120}>
        <HoverCardTrigger asChild>{trigger}</HoverCardTrigger>
        <HoverCardContent align="end" sideOffset={6} className="account-pop">
          <Button
            variant="danger"
            size="sm"
            id="logout-btn"
            type="button"
            onClick={(event) => {
              const button = event.currentTarget;
              void onLogout(button);
            }}
          >
            <Icon name="logout" size={16} />
            <span>退出</span>
          </Button>
        </HoverCardContent>
      </HoverCard>
    </div>
  );
}

export function AppShell({
  view,
  data,
  build,
  now,
  children,
}: {
  view: View;
  data: AppData | null;
  build: BuildInfo | null;
  now: number;
  children: ReactNode;
}) {
  const timezone = timezoneOffset(data?.settings);
  const taskCount = Number(data?.stats?.totalTasks) || 0;
  const clock = formatClock(now || serverNow(), timezone);
  const [navHidden, setNavHidden] = useState(false);

  // 移动端向下滚动隐藏顶部/底部导航，向上滚动或回到顶部时恢复显示
  useEffect(() => {
    let lastY = window.scrollY;
    let ticking = false;
    const update = () => {
      ticking = false;
      if (window.innerWidth > 720) {
        setNavHidden(false);
        lastY = window.scrollY;
        return;
      }
      const rawY = window.scrollY;
      const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const y = Math.min(Math.max(0, rawY), maxY);
      if (y <= 72) {
        setNavHidden(false);
        lastY = y;
        return;
      }
      // 底部越界回弹时忽略向上的位移，避免弹性回弹误显示导航
      if (rawY >= maxY - 1) {
        lastY = y;
        return;
      }
      const delta = y - lastY;
      if (delta > 8) {
        setNavHidden(true);
        lastY = y;
      } else if (delta < -8) {
        setNavHidden(false);
        lastY = y;
      }
    };
    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(update);
    };
    const onResize = () => {
      if (window.innerWidth > 720) setNavHidden(false);
      lastY = window.scrollY;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("nav-hidden", navHidden);
    return () => document.documentElement.classList.remove("nav-hidden");
  }, [navHidden]);
  const navItems = NAV_ITEMS.map((item) => ({
    key: item.view,
    label: item.label,
    icon: <NavIcon view={item.view} />,
    href: `#/${item.view}`,
    badge:
      item.view === "tasks" && taskCount > 0 ? (
        <span className="nav-count">{taskCount}</span>
      ) : undefined,
  }));
  const dockItems = NAV_ITEMS.map((item) => ({
    key: item.view,
    label: item.label,
    icon: <NavIcon view={item.view} />,
    href: `#/${item.view}`,
  }));

  return (
    <div id="app-view" className="shell">
      <div className="aurora" aria-hidden="true" />
      <header className="nav-wrap">
        <div className="nav">
          <Brand />
          <SlidingTabs
            as="nav"
            id="tabs"
            className="nav-links"
            indicatorClassName="nav-indicator"
            itemClassName="nav-link"
            activeItemClassName="is-active"
            ariaLabel="主导航"
            activeKey={view}
            items={navItems}
          />
          <div className="nav-right">
            <span className="nav-clock" id="clock" title="已按服务端时间校正">
              {clock}
            </span>
            <ThemeMenu />
            <AccountArea account={data?.account} />
          </div>
        </div>
      </header>

      <main className="page" id="main">
        <div id="view-root" tabIndex={-1}>
          {children}
        </div>
      </main>

      <footer className={`footer${view === "logs" ? " has-log-pager" : ""}`}>
        <span className="footer-version" id="footer-version">
          {build ? `版本 ${formatBuild(build)}` : "版本读取中…"}
        </span>
        <span aria-hidden="true">·</span>
        <a
          className="footer-link"
          href="https://github.com/mihucho/cf-tg-checkin"
          target="_blank"
          rel="noopener noreferrer"
        >
          cf-tg-checkin
        </a>
      </footer>

      <SlidingTabs
        as="nav"
        className="dock"
        indicatorClassName="dock-indicator"
        itemClassName="dock-item"
        activeItemClassName="is-active"
        ariaLabel="主导航"
        activeKey={view}
        items={dockItems}
      />
    </div>
  );
}
