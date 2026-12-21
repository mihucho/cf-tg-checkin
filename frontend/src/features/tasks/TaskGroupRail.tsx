import { filterIconName, Icon } from "@/app/icons";
import { Button } from "@/components/ui/button";
import { SlidingTabs } from "@/components/SlidingTabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { TaskGroupItem } from "./group";

interface TaskGroupRailProps {
  groups: TaskGroupItem[];
  activeKey: string;
  onSelect: (key: string) => void;
  onRename: (item: TaskGroupItem) => void;
}

/** 任务分组：横向胶囊筛选，未分组不可改名 */
export function TaskGroupRail({ groups, activeKey, onSelect, onRename }: TaskGroupRailProps) {
  return (
    <SlidingTabs
      activeKey={activeKey || "all"}
      className="lg-seg tk-group-seg"
      indicatorClassName="lg-seg-indicator"
      role="tablist"
      ariaLabel="任务分组"
      items={groups.map((item) => ({
        key: item.key || "all",
        label: item.label,
        icon: <Icon name={filterIconName(item.key, item.label)} size={13} />,
        badge: <span className="tk-gpill-count num">{String(item.count)}</span>,
      }))}
      renderItem={(item, { active, ref, hoverProps }) => {
        const isAll = item.key === "all";
        const group = groups.find((entry) => (entry.key || "all") === item.key);
        return (
          <span ref={ref} {...hoverProps} className={`lg-seg-item${active ? " is-active" : ""}`}>
            <Button
              variant="bare"
              type="button"
              className={`lg-seg-btn${active ? " is-active" : ""}`}
              aria-pressed={active}
              onClick={() => onSelect(isAll ? "" : item.key)}
            >
              {item.icon}
              <span className="cell-trunc">{item.label}</span>
              {item.badge}
            </Button>
            {isAll || !group ? null : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="bare"
                    type="button"
                    className="tk-gpill-rename"
                    aria-label={`重命名「${group.label}」`}
                    onClick={() => onRename(group)}
                  >
                    <Icon name="pencil" size={12} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{`重命名「${group.label}」`}</TooltipContent>
              </Tooltip>
            )}
          </span>
        );
      }}
    />
  );
}
