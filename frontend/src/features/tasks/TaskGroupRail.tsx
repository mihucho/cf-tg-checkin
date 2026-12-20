import { Icon } from "@/app/icons";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { TaskGroupItem } from "./group";

interface TaskGroupRailProps {
  groups: TaskGroupItem[];
  activeKey: string;
  onSelect: (key: string) => void;
  onRename: (item: TaskGroupItem) => void;
}

/** 左侧分组栏：始终渲染（未分组常显，可以在这里改名） */
export function TaskGroupRail({ groups, activeKey, onSelect, onRename }: TaskGroupRailProps) {
  return (
    <aside className="group-rail" aria-label="任务分组">
      <div className="group-rail-title">分组</div>
      {groups.map((item) => {
        const isAll = item.key === "";
        return (
          <div key={item.key} className={`group-rail-row${activeKey === item.key ? " is-active" : ""}`}>
            <Button
              variant="bare"
              className="group-rail-item"
              type="button"
              aria-pressed={activeKey === item.key}
              onClick={() => onSelect(item.key)}
            >
              <span className="group-rail-name cell-trunc">{item.label}</span>
              <span className="group-rail-count num">{String(item.count)}</span>
            </Button>
            {isAll ? null : (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="icon"
                    className="group-rail-rename"
                    type="button"
                    aria-label={`重命名「${item.label}」`}
                    onClick={() => onRename(item)}
                  >
                    <Icon name="pencil" size={13} />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{`重命名「${item.label}」`}</TooltipContent>
              </Tooltip>
            )}
          </div>
        );
      })}
    </aside>
  );
}
