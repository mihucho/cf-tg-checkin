import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import { motion, useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";

interface IndicatorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SlidingTabItem<K extends string = string> {
  key: K;
  label?: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  href?: string;
  id?: string;
  title?: string;
  ariaLabel?: string;
}

interface SlidingTabsProps<K extends string = string> {
  activeKey: K;
  items: Array<SlidingTabItem<K>>;
  onChange?: (key: K) => void;
  /** 容器类名 */
  className: string;
  /** 选中项滑动背景指示块的类名 */
  indicatorClassName: string;
  itemClassName?: string;
  activeItemClassName?: string;
  ariaLabel?: string;
  role?: string;
  id?: string;
  as?: "div" | "nav";
  /** 需要自定义项结构（如分组胶囊里带重命名按钮）时使用 */
  renderItem?: (
    item: SlidingTabItem<K>,
    state: {
      active: boolean;
      ref: (element: HTMLElement | null) => void;
      hoverProps: { onPointerEnter: () => void };
    },
  ) => ReactNode;
}

/**
 * 胶囊式切换控件：
 * - 选中背景由组件统一测量，切换时平滑移动到选中项；
 * - 鼠标悬浮时另一枚浅色背景同样在各项之间平滑流动，离开后淡出。
 */
export function SlidingTabs<K extends string = string>({
  activeKey,
  items,
  onChange,
  className,
  indicatorClassName,
  itemClassName,
  activeItemClassName,
  ariaLabel,
  role,
  id,
  as = "div",
  renderItem,
}: SlidingTabsProps<K>) {
  const containerRef = useRef<HTMLElement | null>(null);
  const itemsRef = useRef(new Map<string, HTMLElement>());
  const observerRef = useRef<ResizeObserver | null>(null);
  const [rect, setRect] = useState<IndicatorRect | null>(null);
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const [hoverRect, setHoverRect] = useState<IndicatorRect | null>(null);
  const activeKeyString = String(activeKey);
  const reduceMotion = useReducedMotion();
  const indicatorTransition = reduceMotion
    ? { duration: 0 }
    : { type: "spring" as const, stiffness: 520, damping: 40, mass: 0.6 };
  const hoverTransition = reduceMotion
    ? { duration: 0 }
    : {
        type: "spring" as const,
        stiffness: 520,
        damping: 40,
        mass: 0.6,
        opacity: { duration: 0.14, ease: "easeOut" as const },
      };

  const measureItem = useCallback((key: string): IndicatorRect | null => {
    const container = containerRef.current;
    const item = itemsRef.current.get(key);
    if (!container || !item) return null;
    const containerRect = container.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    if (itemRect.width === 0) return null;
    return {
      left: itemRect.left - containerRect.left - container.clientLeft + container.scrollLeft,
      top: itemRect.top - containerRect.top - container.clientTop,
      width: itemRect.width,
      height: itemRect.height,
    };
  }, []);

  const measure = useCallback(() => {
    const activeRect = measureItem(activeKeyString);
    if (activeRect) setRect(activeRect);
    if (hoverKey) {
      const hovered = measureItem(hoverKey);
      if (hovered) setHoverRect(hovered);
    }
  }, [activeKeyString, hoverKey, measureItem]);

  const register = useCallback(
    (key: string) => (element: HTMLElement | null) => {
      const previous = itemsRef.current.get(key);
      if (previous) observerRef.current?.unobserve(previous);
      if (element) {
        itemsRef.current.set(key, element);
        observerRef.current?.observe(element);
      } else {
        itemsRef.current.delete(key);
      }
    },
    [],
  );

  useLayoutEffect(() => {
    measure();
  }, [measure]);

  useEffect(() => {
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observerRef.current = observer;
    if (observer) {
      if (containerRef.current) observer.observe(containerRef.current);
      for (const element of itemsRef.current.values()) observer.observe(element);
    }
    const frame = requestAnimationFrame(measure);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
      if (observerRef.current === observer) observerRef.current = null;
      cancelAnimationFrame(frame);
    };
  }, [measure]);

  const handleItemEnter = (key: string) => {
    setHoverKey(key === activeKeyString ? null : key);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (role !== "tablist") return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const current = items.findIndex((item) => item.key === activeKey);
    if (current < 0 || !items.length) return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const next = items[(current + delta + items.length) % items.length];
    if (!next) return;
    onChange?.(next.key);
    itemsRef.current.get(String(next.key))?.focus();
  };

  const hoverVisible = hoverKey !== null && hoverKey !== activeKeyString;

  const content = (
    <>
      <motion.span
        className="sliding-tab-hover"
        aria-hidden="true"
        initial={false}
        animate={{
          x: hoverRect?.left ?? 0,
          y: hoverRect?.top ?? 0,
          width: hoverRect?.width ?? 0,
          height: hoverRect?.height ?? 0,
          opacity: hoverVisible ? 1 : 0,
        }}
        transition={hoverTransition}
      />
      <motion.span
        className={indicatorClassName}
        aria-hidden="true"
        initial={false}
        animate={{
          x: rect?.left ?? 0,
          y: rect?.top ?? 0,
          width: rect?.width ?? 0,
          height: rect?.height ?? 0,
          opacity: rect ? 1 : 0,
        }}
        transition={indicatorTransition}
      />
      {items.map((item) => {
        const active = item.key === activeKey;
        const itemRef = register(String(item.key));
        const hoverProps = { onPointerEnter: () => handleItemEnter(String(item.key)) };
        const classes = cn(itemClassName, active && activeItemClassName);
        if (renderItem) {
          return (
            <Fragment key={item.key}>{renderItem(item, { active, ref: itemRef, hoverProps })}</Fragment>
          );
        }
        if (item.href) {
          return (
            <a
              key={item.key}
              ref={itemRef as Ref<HTMLAnchorElement>}
              className={classes}
              href={item.href}
              id={item.id}
              title={item.title}
              aria-label={item.ariaLabel}
              aria-current={active ? "page" : undefined}
              {...hoverProps}
            >
              {item.icon}
              {item.label !== undefined ? <span>{item.label}</span> : null}
              {item.badge}
            </a>
          );
        }
        const isTab = role === "tablist";
        return (
          <button
            key={item.key}
            ref={itemRef as Ref<HTMLButtonElement>}
            type="button"
            className={classes}
            id={item.id}
            title={item.title}
            aria-label={item.ariaLabel}
            role={isTab ? "tab" : undefined}
            aria-selected={isTab ? active : undefined}
            aria-pressed={role === "group" ? active : undefined}
            tabIndex={isTab ? (active ? 0 : -1) : undefined}
            {...hoverProps}
            onClick={() => onChange?.(item.key)}
          >
            {item.icon}
            {item.label !== undefined ? <span>{item.label}</span> : null}
            {item.badge}
          </button>
        );
      })}
    </>
  );

  const shared = {
    id,
    role,
    "aria-label": ariaLabel,
    className,
    onKeyDown: handleKeyDown,
    onPointerLeave: () => setHoverKey(null),
  };

  if (as === "nav") {
    return (
      <nav ref={containerRef as Ref<HTMLElement>} {...shared}>
        {content}
      </nav>
    );
  }
  return (
    <div ref={containerRef as Ref<HTMLDivElement>} {...shared}>
      {content}
    </div>
  );
}
