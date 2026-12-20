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
} as const;

export type IconName = keyof typeof ICON_PATHS;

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
