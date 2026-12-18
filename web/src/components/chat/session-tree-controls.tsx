// 树视图控件（分支体验第二轮 R2 / V2，2026-12-18）：浮层与右栏页签标题栏共用的两组小件——
// 「分支视图 / 全部节点」模式切换与搜索框。样式同形（浮层既有搜索框抽出来），testId 由调用点
// 定以便既有浮层测试的 data-testid 不变。
import { Search } from "lucide-react";
import { useT } from "@/i18n/i18n";
import type { TreeViewMode } from "@/stores/ui";

export function TreeViewToggle({
  value,
  onChange,
}: {
  /** 当前模式；树数据未到时传 null（缺省模式取决于有没有分叉，数据到了才定，两钮都不高亮以免闪一下） */
  value: TreeViewMode | null;
  onChange: (mode: TreeViewMode) => void;
}) {
  const t = useT();
  const options: Array<{ id: TreeViewMode; label: string }> = [
    { id: "segments", label: t("chat.tree.viewSegments") },
    { id: "nodes", label: t("chat.tree.viewNodes") },
  ];
  return (
    <div className="flex shrink-0 items-center gap-1" role="tablist" aria-label={t("chat.tree.title")}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="tab"
          aria-selected={value === o.id}
          data-testid={`session-tree-view-${o.id}`}
          onClick={() => onChange(o.id)}
          className={`rounded-md border px-2 py-1 text-xs transition-colors ${
            value === o.id ? "border-primary bg-muted text-foreground" : "border-transparent text-muted-foreground hover:bg-muted"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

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
        // 浮层壳的「先清空搜索再关」靠它（2026-12-18 验收实测被全量 stopPropagation 吞掉）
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
