import type { SVGProps } from "react";

export const ICON_PATHS = {
  play: ["M9 6.6v10.8L18.5 12z"],
  power: ["M12 4v8", "M7.6 6.4a7 7 0 1 0 8.8 0"],
  pencil: ["M4.5 19.5h3.2L19 8.2a2.1 2.1 0 0 0-3-3L4.5 16.5v3z", "M14.8 6.2l3 3"],
  trash: ["M4.5 7h15", "M9.5 7V5.2h5V7", "M6.6 7l.9 12.3h9l.9-12.3"],
  plus: ["M12 5.5v13", "M5.5 12h13"],
  refresh: [
    "M3.5 12a8.5 8.5 0 0 1 14.6-5.9L21 8.5",
    "M21 3.8v4.7h-4.7",
    "M20.5 12a8.5 8.5 0 0 1-14.6 5.9L3 15.5",
    "M3 20.2v-4.7h4.7",
  ],
  x: ["M6.5 6.5l11 11", "M17.5 6.5l-11 11"],
  chevron: ["M6.5 9.5l5.5 5.5 5.5-5.5"],
  up: ["M12 19V5", "M6.5 10.5L12 5l5.5 5.5"],
  down: ["M12 5v14", "M17.5 13.5L12 19l-5.5-5.5"],
  arrowRight: ["M4.5 12h14", "M13 6.5l5.5 5.5-5.5 5.5"],
  arrowLeft: ["M19.5 12h-14", "M11 6.5L5.5 12l5.5 5.5"],
  external: [
    "M13.5 4.5h6v6",
    "M19.5 4.5l-8 8",
    "M10 6.5H6.5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V14",
  ],
  check: ["M5 12.5l4.5 4.5L19.5 6.5"],
  alert: ["M12 4.5l8.5 15h-17z", "M12 10v4.2", "M12 17.3v.01"],
  info: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M12 11v5.2", "M12 7.9v.01"],
  clock: ["M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z", "M12 7.5V12l3 1.8"],
  logout: ["M14.5 4.5h3a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-3", "M10 8.5L6 12l4 3.5", "M6 12h9"],
  login: ["M14.5 4.5h3a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-3", "M4 12h10.5", "M11 8.5l3.5 3.5-3.5 3.5"],
  send: ["M20.5 3.5L3.5 10.5l6.5 2.5 2.5 6.5z", "M10 13l5.5-5.5"],
  list: ["M4.5 7h15", "M4.5 12h15", "M4.5 17h9"],
  target: [
    "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z",
    "M12 16.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9z",
    "M12 13.2a1.2 1.2 0 1 0 0-2.4 1.2 1.2 0 0 0 0 2.4z",
  ],
  bolt: ["M13.5 3.5L6 13.5h5l-1 7 7.5-10h-5z"],
  terminal: ["M4.5 6.5l4.5 5.5-4.5 5.5", "M11 17.5h8"],
  copy: ["M9 9h9.5v9.5H9z", "M6 15H4.5V4.5H15V6"],
  search: ["M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14z", "M16.2 16.2L20.5 20.5"],
  more: ["M5.5 12h.01", "M12 12h.01", "M18.5 12h.01"],
  download: ["M12 4v11", "M7.5 10.5L12 15l4.5-4.5", "M4.5 19.5h15"],
  upload: ["M12 15V4", "M7.5 8.5L12 4l4.5 4.5", "M4.5 19.5h15"],
  layers: [
    "M12 3.8l8.2 4.2L12 12.2 3.8 8z",
    "M3.8 12L12 16.2 20.2 12",
    "M3.8 16L12 20.2 20.2 16",
  ],
  calendarCheck: [
    "M5.5 5.5h13a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-10a2 2 0 0 1 2-2z",
    "M7.5 3.5v4M16.5 3.5v4M3.5 9.8h17",
    "M8.5 14.4l2.1 2.1 4.3-4.3",
  ],
  users: [
    "M9 11.2a3.1 3.1 0 1 0 0-6.2 3.1 3.1 0 0 0 0 6.2z",
    "M2.8 19.5c.6-3.2 2.8-5 6.2-5s5.6 1.8 6.2 5",
    "M15.8 10.8a2.6 2.6 0 1 0 0-5.2",
    "M17.2 14.6c2 .3 3.4 1.8 4 4.9",
  ],
  sun: [
    "M12 16.2a4.2 4.2 0 1 0 0-8.4 4.2 4.2 0 0 0 0 8.4z",
    "M12 3.2v2M12 18.8v2M3.2 12h2M18.8 12h2",
    "M5.8 5.8l1.4 1.4M16.8 16.8l1.4 1.4M18.2 5.8l-1.4 1.4M7.2 16.8l-1.4 1.4",
  ],
  chart: ["M4 20V11", "M10 20V4", "M16 20v-6", "M3 20h18"],
  bell: [
    "M6 16.2V11a6 6 0 0 1 12 0v5.2l1.8 2.3H4.2z",
    "M9.8 20.5a2.4 2.4 0 0 0 4.4 0",
    "M12 2.8v1.5",
  ],
  grid: [
    "M4.5 4.5h6v6h-6z",
    "M13.5 4.5h6v6h-6z",
    "M4.5 13.5h6v6h-6z",
    "M13.5 13.5h6v6h-6z",
  ],
  folder: [
    "M3.5 6.8A1.8 1.8 0 0 1 5.3 5h4.2l2 2.2h7.2a1.8 1.8 0 0 1 1.8 1.8v8.2a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8z",
  ],
} as const;

export type IconName = keyof typeof ICON_PATHS;

/** 任务分组 / 模板分类等筛选标签的语义图标 */
export function filterIconName(key: string, label = ""): IconName {
  if (!key || key === "all" || key === "__all__" || label.trim() === "全部") return "layers";
  const text = `${key} ${label}`.toLowerCase();
  if (/签到|打卡|check/.test(text)) return "calendarCheck";
  if (/未分组|ungroup/.test(text)) return "folder";
  if (/群|group|chat|社区/.test(text)) return "users";
  if (/日常|每日|生活|问候|daily/.test(text)) return "sun";
  if (/数据|记录|统计|积分|余额|等级|指标|metric/.test(text)) return "chart";
  if (/提醒|通知|闹钟|remind/.test(text)) return "bell";
  if (/通用|默认|general/.test(text)) return "grid";
  return "folder";
}

interface IconProps extends Omit<SVGProps<SVGSVGElement>, "name"> {
  name: IconName;
  size?: number;
  strokeWidth?: number;
}

export function Icon({ name, size = 16, className = "", strokeWidth = 1.5, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={`icon icon-${name}${className ? ` ${className}` : ""}`}
      {...props}
    >
      {(ICON_PATHS[name] || []).map((path) => (
        <path key={path} d={path} />
      ))}
    </svg>
  );
}
