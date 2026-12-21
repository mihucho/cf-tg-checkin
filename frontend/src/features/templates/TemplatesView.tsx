/** 任务模板库页签内容：分类筛选 + 搜索 + 卡片列表（内置 / 我的 / 导入） */
import { useEffect, useMemo, useState } from "react";
import { refreshState } from "@/app/actions";
import { withLoading } from "@/app/feedback";
import { filterIconName, Icon } from "@/app/icons";
import type { TemplatePackage } from "@/app/types";
import { Banner, EmptyState } from "@/components/PagePrimitives";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { SlidingTabs } from "@/components/SlidingTabs";
import {
  copyTemplateToMine,
  openTemplateDetail,
  openTemplateExport,
  openTemplateFlow,
  openTemplateImport,
  openTemplatePickTaskDialog,
  removeTemplateItem,
  templateSourceLabel,
} from "./actions";
import { refreshTemplateLibrary, useTemplateLibrary } from "@/features/tasks/templates";

function matchesQuery(template: TemplatePackage, query: string): boolean {
  if (!query) return true;
  const haystack = [
    template.name,
    template.description,
    template.category,
    template.id,
    template.author,
    ...(template.tags ?? []),
    templateSourceLabel(template.source),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(query);
}

function TemplateCard({ template }: { template: TemplatePackage }) {
  const steps = template.task?.steps?.length ?? 0;
  const variableCount = template.variables?.length ?? 0;
  const tags = template.tags ?? [];
  const isBuiltin = template.source === "builtin";
  return (
    <article className="card card-pad tpl-card" role="listitem">
      <header className="tpl-card-head">
        <div className="stack-xs">
          <h3 className="card-title">{template.name}</h3>
          <div className="chips">
            <span className="tag">{template.category || "通用"}</span>
            <span className="tag">{templateSourceLabel(template.source)}</span>
          </div>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="icon" type="button" aria-label={`模板「${template.name}」的更多操作`}>
              <Icon name="more" size={16} strokeWidth={2.2} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent aria-label={`模板「${template.name}」的操作`}>
            <DropdownMenuItem onSelect={() => openTemplateDetail(template)}>
              <Icon name="info" size={15} />
              <span className="menu-item-label">查看详情</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openTemplateExport(template)}>
              <Icon name="download" size={15} />
              <span className="menu-item-label">导出 JSON</span>
            </DropdownMenuItem>
            {isBuiltin ? (
              <DropdownMenuItem onSelect={() => void copyTemplateToMine(template)}>
                <Icon name="copy" size={15} />
                <span className="menu-item-label">复制为我的模板</span>
              </DropdownMenuItem>
            ) : null}
            {!isBuiltin ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem danger onSelect={() => void removeTemplateItem(template)}>
                  <Icon name="trash" size={15} />
                  <span className="menu-item-label">删除模板</span>
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </header>
      <p className="card-desc">{template.description || "这个模板还没有说明。"}</p>
      <div className="chips">
        <span className="muted small">{`${steps} 个步骤`}</span>
        {variableCount ? <span className="muted small">{`${variableCount} 个变量`}</span> : null}
        <span className="muted small">{`版本 ${template.version || "1.0.0"}`}</span>
      </div>
      {tags.length ? (
        <div className="chips">
          {tags.slice(0, 4).map((tag) => (
            <span className="tag" key={tag}>
              {tag}
            </span>
          ))}
        </div>
      ) : null}
      <div className="chips tpl-card-actions">
        <Button size="sm" type="button" onClick={() => openTemplateDetail(template)}>
          <Icon name="info" size={14} />
          <span>详情</span>
        </Button>
        <Button
          size="sm"
          variant="primary"
          type="button"
          onClick={(event) => {
            const button = event.currentTarget;
            void withLoading(button, () => openTemplateFlow(template));
          }}
        >
          <Icon name="play" size={14} />
          <span>使用模板</span>
        </Button>
      </div>
    </article>
  );
}

export function TemplatesView() {
  const library = useTemplateLibrary();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");

  useEffect(() => {
    void refreshTemplateLibrary();
  }, []);

  const all = useMemo(
    () => [...library.catalog, ...library.mine],
    [library.catalog, library.mine],
  );

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const template of all) {
      const name = (template.category || "通用").trim();
      if (name) set.add(name);
    }
    return [...set].sort((a, b) => a.localeCompare(b, "zh"));
  }, [all]);

  const activeCategory = category && categories.includes(category) ? category : "";
  const trimmed = query.trim().toLowerCase();
  const visible = all.filter(
    (template) =>
      (!activeCategory || (template.category || "通用") === activeCategory) &&
      matchesQuery(template, trimmed),
  );

  const clearFilters = () => {
    setQuery("");
    setCategory("");
  };

  return (
    <div className="stack-sm tpl-view">
      <div className="tpl-filter-card">
        <div className="tpl-filter-row">
          <SlidingTabs
            activeKey={activeCategory || "__all__"}
            className="lg-seg tpl-category-tabs"
            indicatorClassName="lg-seg-indicator"
            itemClassName="lg-seg-btn"
            activeItemClassName="is-active"
            role="tablist"
            ariaLabel="按分类筛选"
            items={[
              { key: "__all__", label: "全部", icon: <Icon name="layers" size={13} /> },
              ...categories.map((name) => ({
                key: name,
                label: name,
                icon: <Icon name={filterIconName(name, name)} size={13} />,
              })),
            ]}
            onChange={(key) => setCategory(key === "__all__" ? "" : key)}
          />
          <div className="tpl-filter-right">
            <div className="chips tpl-toolbar-actions">
              <Button size="sm" type="button" onClick={() => openTemplateImport()}>
                <Icon name="upload" size={15} />
                <span>导入模板</span>
              </Button>
              <Button size="sm" type="button" onClick={() => openTemplatePickTaskDialog()}>
                <Icon name="plus" size={15} />
                <span>从任务存为模板</span>
              </Button>
              <Button
                size="sm"
                type="button"
                loading={library.loading}
                onClick={() =>
                  void Promise.all([refreshTemplateLibrary(true), refreshState({ silent: true })])
                }
              >
                <Icon name="refresh" size={15} />
                <span>刷新</span>
              </Button>
            </div>
            <Input
              icon={<Icon name="search" size={15} />}
              wrapClassName="tpl-search"
              id="template-search"
              type="search"
              placeholder="搜索模板名、说明或标签"
              aria-label="搜索模板"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        </div>
      </div>

      {library.error ? (
        <Banner kind="warn">
          <strong>{library.error}</strong>
          <p>检查网络后重试；只影响模板列表，不影响任务执行。</p>
        </Banner>
      ) : null}

      {activeCategory || trimmed ? (
        <p className="hint">
          {[
            activeCategory ? `分类「${activeCategory}」` : "",
            trimmed ? `搜索「${query.trim()}」` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      ) : null}

      {visible.length ? (
        <div className="tpl-grid" role="list">
          {visible.map((template) => (
            <TemplateCard key={`${template.source || "mine"}-${template.id}`} template={template} />
          ))}
        </div>
      ) : library.loaded ? (
        <div className="card card-pad">
          <EmptyState
            iconName="list"
            title={all.length ? "没有匹配的模板" : "还没有模板"}
            text={
              all.length
                ? "换个关键字或分类，或者把筛选清掉。"
                : "可以导入模板 JSON，或者把一个任务存为模板。"
            }
            actions={
              all.length
                ? [
                    <Button key="clear" type="button" onClick={clearFilters}>
                      <Icon name="x" size={15} />
                      <span>清空筛选</span>
                    </Button>,
                  ]
                : [
                    <Button key="import" variant="primary" type="button" onClick={() => openTemplateImport()}>
                      <Icon name="upload" size={15} />
                      <span>导入模板</span>
                    </Button>,
                  ]
            }
          />
        </div>
      ) : (
        <div className="card card-pad">
          <p className="hint">正在读取模板…</p>
        </div>
      )}
    </div>
  );
}
