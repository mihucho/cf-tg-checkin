import { useEffect, useRef } from "react";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import {
  initApp,
  pollState,
  refreshState,
  syncViewFromHash,
} from "@/app/actions";
import { getState, useAppState } from "@/app/store";
import { useServerTick } from "@/hooks/useServerTick";
import { APP_NAME } from "@/components/Brand";
import { BootPage } from "@/components/BootPage";
import { AppShell } from "@/components/Shell";
import { DialogHost } from "@/app/overlay";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AccountPage } from "@/pages/AccountPage";
import { LoginPage } from "@/pages/LoginPage";
import { LogsPage } from "@/pages/LogsPage";
import { OverviewPage } from "@/pages/OverviewPage";
import { SettingsPage } from "@/pages/SettingsPage";
import { TasksPage } from "@/pages/TasksPage";

function CurrentPage({ view, now }: { view: ReturnType<typeof getState>["view"]; now: number }) {
  switch (view) {
    case "tasks":
      return <TasksPage />;
    case "logs":
      return <LogsPage />;
    case "account":
      return <AccountPage />;
    case "settings":
      return <SettingsPage />;
    default:
      return <OverviewPage now={now} />;
  }
}

const PAGE_TITLES: Record<ReturnType<typeof getState>["view"], string> = {
  overview: "概览",
  tasks: "任务",
  logs: "日志",
  account: "账号",
  settings: "设置",
};

export default function App() {
  const phase = useAppState((state) => state.phase);
  const view = useAppState((state) => state.view);
  const data = useAppState((state) => state.data);
  const build = useAppState((state) => state.build);
  const now = useServerTick();
  const lastViewRef = useRef<ReturnType<typeof getState>["view"] | null>(null);

  useEffect(() => {
    void initApp();
  }, []);

  // 路由切换时更新页面标题，并把键盘焦点移到新页面容器（首次进入不抢焦点）
  useEffect(() => {
    if (phase !== "app") {
      lastViewRef.current = null;
      document.title = phase === "login" ? `管理员登录 · ${APP_NAME}` : APP_NAME;
      return;
    }
    document.title = `${PAGE_TITLES[view] || APP_NAME} · ${APP_NAME}`;
    const changed = lastViewRef.current !== null && lastViewRef.current !== view;
    lastViewRef.current = view;
    if (changed) {
      window.scrollTo({ top: 0, behavior: "auto" });
      document.getElementById("view-root")?.focus({ preventScroll: true });
    }
  }, [phase, view]);

  useEffect(() => {
    const onHashChange = () => syncViewFromHash();
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    const timer = window.setInterval(pollState, 30_000);
    const onVisibilityChange = () => {
      if (!document.hidden && getState().data) void refreshState({ silent: true });
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  return (
    <MotionConfig reducedMotion="user">
      <TooltipProvider delayDuration={0} skipDelayDuration={0}>
        {phase === "boot" ? <BootPage /> : null}
        {phase === "login" ? <LoginPage /> : null}
        {phase === "app" ? (
          <AppShell view={view} data={data} build={build} now={now}>
            <AnimatePresence mode="wait">
              <motion.div
                key={view}
                className="view-enter"
                initial={{ opacity: 0, y: 24, scale: 0.985, filter: "blur(4px)" }}
                animate={{
                  opacity: 1,
                  y: 0,
                  scale: 1,
                  filter: "blur(0px)",
                  transition: { duration: 0.34, ease: [0.16, 1, 0.3, 1] },
                }}
                exit={{
                  opacity: 0,
                  y: -12,
                  scale: 0.99,
                  filter: "blur(4px)",
                  transition: { duration: 0.16, ease: "easeIn" },
                }}
              >
                <CurrentPage view={view} now={now} />
              </motion.div>
            </AnimatePresence>
          </AppShell>
        ) : null}
        <Toaster />
        <DialogHost />
      </TooltipProvider>
    </MotionConfig>
  );
}
