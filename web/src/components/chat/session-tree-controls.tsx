// 树控件（分支体验第二轮 R2 / V2，2026-12-18；第三轮模式合一后只剩搜索框与筛选档，2026-12-19）：
// 浮层与右栏页签标题栏共用的小件。搜索框样式同形（从浮层既有实现抽出来），testId 由调用点定以便
// 既有浮层测试的 data-testid 不变；筛选档四档（全部 / 不含工具 / 只看用户消息 / 只看当前路径），
// 顺序与命令行版 Ctrl+O 循环同款（网页缺标签功能，暂无 labeled-only）。
import { Search } from "lucide-react";
import { useT } from "@/i18n/i18n";
import { TREE_FILTER_ORDER, type TreeFilterMode } from "./session-tree-rows";

export function TreeSearchBox({
  value,
  onChange,
  inputRef,
  testId,
}: {
  value: string;
  onChange: (query: string) => void;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  /** 搜索框 data-testid（浮层沿用 session-tree-search） */
  testId: string;
}) {
  const t = useT();
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md border bg-background px-2 py-1">
      <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        // 输入框内的按键不冒泡到聊天区快捷键（Alt+方向键等），但 Esc 放行到 window：
        // 浮层壳的「先清空搜索再关」靠它（2026-12-18 验收实测被全量 stopPropagation 吞掉）。
        // 浮层自己的方向键/回车/Ctrl+O/[ ] 走 window 捕获阶段监听，不受这里影响
        onKeyDown={(e) => {
          if (e.key !== "Escape") e.stopPropagation();
        }}
        placeholder={t("chat.tree.searchPlaceholder")}
        aria-label={t("chat.tree.searchPlaceholder")}
        data-testid={testId}
        className="min-w-0 flex-1 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
      />
    </div>
  );
}

/** 筛选档按钮组：按 TREE_FILTER_ORDER 排列 */
export function TreeFilterTabs({
  value,
  onChange,
  testIdPrefix = "session-tree-filter",
}: {
  value: TreeFilterMode;
  onChange: (mode: TreeFilterMode) => void;
  testIdPrefix?: string;
}) {
  const t = useT();
  const labels: Record<TreeFilterMode, string> = {
    all: t("chat.tree.filterAll"),
    noTools: t("chat.tree.filterNoTools"),
    user: t("chat.tree.filterUser"),
    path: t("chat.tree.filterPath"),
  };
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1" role="tablist" aria-label={t("chat.tree.filterAll")}>
      {TREE_FILTER_ORDER.map((m) => (
        <button
          key={m}
          type="button"
          role="tab"
          aria-selected={value === m}
          data-testid={`${testIdPrefix}-${m}`}
          onClick={() => onChange(m)}
          className={`rounded-md border px-2 py-1 text-xs transition-colors ${
            value === m ? "border-primary bg-muted text-foreground" : "border-transparent text-muted-foreground hover:bg-muted"
          }`}
        >
          {labels[m]}
        </button>
      ))}
    </div>
  );
}
