import { getState, setState, type ThemeChoice } from "@/app/store";

const THEME_KEY = "cf-tg.theme";
const THEME_LABELS: Record<ThemeChoice, string> = {
  system: "跟随系统",
  light: "浅色",
  dark: "深色",
};

let media: MediaQueryList | null = null;
let mediaBound = false;

export function storedThemeChoice(): ThemeChoice {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

export function resolvedTheme(choice: ThemeChoice): "light" | "dark" {
  if (choice === "light" || choice === "dark") return choice;
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyThemeChoice(choice: ThemeChoice, { persist = true }: { persist?: boolean } = {}): ThemeChoice {
  const value: ThemeChoice = choice === "light" || choice === "dark" ? choice : "system";
  document.documentElement.dataset.theme = value;
  if (persist) {
    try {
      localStorage.setItem(THEME_KEY, value);
    } catch {
      /* 隐私模式忽略 */
    }
  }
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", resolvedTheme(value) === "dark" ? "#000000" : "#f2f2f7");
  if (getState().theme !== value) setState({ theme: value });
  return value;
}

export function setThemeChoice(choice: ThemeChoice): void {
  applyThemeChoice(choice);
}

export function themeLabel(choice: ThemeChoice): string {
  return THEME_LABELS[choice];
}

export function initTheme(): void {
  applyThemeChoice(storedThemeChoice(), { persist: false });
  if (mediaBound || typeof window.matchMedia !== "function") return;
  mediaBound = true;
  media = window.matchMedia("(prefers-color-scheme: dark)");
  const syncSystemTheme = () => {
    if (storedThemeChoice() === "system") applyThemeChoice("system", { persist: false });
  };
  if (typeof media.addEventListener === "function") media.addEventListener("change", syncSystemTheme);
  else media.addListener(syncSystemTheme);
}
