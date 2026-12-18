// 右栏「分支」页签面板（分支体验第三批 T2，2026-12-18）：会话树常驻可见、点任意行切到
// 该轮（走 lib/branch-switch 共享入口）、页签保持打开。数据源 = messages store 的树缓存
// （T3a loadTree 在途共享；切叶落地 / 压缩结束 / 回合结束三处自动失效后本面板重拉）。
// 列表复用 session-tree-list 的 panel 变体（缩进封顶 3 级，适配 320–384px 栏宽）。
// 分支视图（2026-12-18 第二轮 R2）：补标题栏（模式切换 + 搜索框，与浮层同形）；分支视图
// 渲染 BranchSegmentsList，段行点击 = 段末原始 id 直达 resume（raw 旁路解析），展开后的
// 节点级点击沿用"点自己消息撤回回填、点回复看分支"。模式记忆按会话记在 ui store。
import { useEffect, useState } from "react";
import { api, type SessionTreeNode } from "@/lib/api";
import { useT } from "@/i18n/i18n";
import { useMessagesStore } from "@/stores/messages";
import { useUiStore, type TreeViewMode } from "@/stores/ui";
import { switchSibling } from "@/lib/branch-switch";
import { SessionTreeList, type SessionTreeListState } from "@/components/chat/session-tree-list";
import { BranchSegmentsList } from "@/components/chat/branch-segments-list";
import { TreeSearchBox, TreeViewToggle } from "@/components/chat/session-tree-controls";
import { defaultTreeView } from "@/components/chat/session-tree-rows";

export function RailBranchesPanel({ sessionId }: { sessionId: string | null }) {
  const t = useT();
  const payload = useMessagesStore((s) => (sessionId ? s.treeBySession[sessionId] : undefined));
  // 分支视图模式（R2）：按会话记在 ui store；没切过按分叉数定缺省
  const rememberedView = useUiStore((s) => (sessionId ? s.treeViewBySession[sessionId] : undefined));
  const view: TreeViewMode = rememberedView ?? defaultTreeView(payload?.nodes ?? []);
  const [query, setQuery] = useState("");
  // 三态派生：缓存命中=done；上次取数失败=error；否则 loading（渲染期派生，effect 内只起请求）
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!sessionId || useMessagesStore.getState().treeBySession[sessionId]) return;
    let cancelled = false;
    useMessagesStore
      .getState()
      .loadTree(sessionId, { fetchTree: (id) => api.getSessionTree(id) })
      .then(
        () => {
          if (!cancelled) setFailed(false);
        },
        () => {
          if (!cancelled) setFailed(true);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [sessionId, payload, attempt]);
  const state: SessionTreeListState = payload ? "done" : failed ? "error" : "loading";
  if (!sessionId) {
    return <div className="p-4 text-sm text-muted-foreground">{t("chat.tree.empty")}</div>;
  }
  // 意图随角色（R1，2026-12-18）：自己发的消息 select 撤回回填，AI 回复 resume 看分支
  const pickNode = (node: SessionTreeNode) =>
    void switchSibling(sessionId, node.id, "panel", undefined, { intent: node.role === "user" ? "select" : "resume" });
  if (state === "error") {
    return (
      <div className="flex flex-col items-start gap-2 p-4 text-sm text-muted-foreground">
        <span>{t("chat.tree.loadFailed")}</span>
        <button
          type="button"
          data-testid="rail-branches-retry"
          onClick={() => {
            useMessagesStore.getState().invalidateTree(sessionId);
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
          className="rounded-md border px-2 py-1 text-xs text-foreground hover:bg-muted"
        >
          {t("chat.tree.retry")}
        </button>
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="rail-branches-panel">
      <div className="flex shrink-0 flex-col gap-2 border-b px-3 py-2">
        <TreeViewToggle value={payload ? view : null} onChange={(mode) => useUiStore.getState().setTreeViewMode(sessionId, mode)} />
        <TreeSearchBox value={query} onChange={setQuery} testId="rail-branches-search" />
      </div>
      {view === "segments" ? (
        <BranchSegmentsList
          payload={payload ?? null}
          state={state}
          query={query}
          onPick={(last) => void switchSibling(sessionId, last.id, "panel", undefined, { intent: "resume", raw: true })}
          onPickNode={pickNode}
        />
      ) : (
        <SessionTreeList payload={payload ?? null} state={state} variant="panel" query={query} onPick={pickNode} />
      )}
    </div>
  );
}
