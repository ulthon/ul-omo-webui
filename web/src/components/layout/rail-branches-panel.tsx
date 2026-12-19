// 右栏「分支」页签面板（分支体验第三批 T2，2026-12-18）：会话树常驻可见、点任意行切到该处、页签
// 保持打开。数据源 = messages store 的树缓存（T3a loadTree 在途共享；切叶落地 / 压缩结束 / 回合结束
// 三处自动失效后本面板重拉）。
// 第三轮对齐命令行版 /tree（2026-12-19）：内容 = 一棵可折叠的树（BranchSegmentsList，缩进封顶 3 级
// 适配 320–384px 栏宽），标题栏 = 搜索框 + 筛选档。段行两个落点都是切视图（resume + raw 直达，
// 不经 resolveBranchLeaf）；展开后节点级点击 = CLI Enter 规则（自己消息撤回回填、助手条目停该条）。
// 展开记忆按会话在 ui store，与浮层共享。
import { useEffect, useState } from "react";
import { api, type SessionTreeNode } from "@/lib/api";
import { useT } from "@/i18n/i18n";
import { useMessagesStore } from "@/stores/messages";
import { switchSibling } from "@/lib/branch-switch";
import type { SessionTreeListState } from "@/components/chat/session-tree-list";
import { BranchSegmentsList } from "@/components/chat/branch-segments-list";
import { TreeFilterTabs, TreeSearchBox } from "@/components/chat/session-tree-controls";
import type { TreeFilterMode } from "@/components/chat/session-tree-rows";

export function RailBranchesPanel({ sessionId }: { sessionId: string | null }) {
  const t = useT();
  const payload = useMessagesStore((s) => (sessionId ? s.treeBySession[sessionId] : undefined));
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<TreeFilterMode>("all");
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
  // 段行两个落点 = 切视图：resume + raw 直达，目标就是段末 / 分叉点本身（不解析到分支终点）
  const pickTarget = (node: SessionTreeNode) => void switchSibling(sessionId, node.id, "panel", undefined, { intent: "resume", raw: true });
  // 节点级点击 = CLI Enter 规则：自己发的消息 select 撤回回填；助手/工具结果条目 resume + raw 停该条
  const pickNode = (node: SessionTreeNode) =>
    void switchSibling(sessionId, node.id, "panel", undefined, {
      intent: node.role === "user" ? "select" : "resume",
      raw: node.role !== "user",
    });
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
        <TreeSearchBox value={query} onChange={setQuery} testId="rail-branches-search" />
        <TreeFilterTabs value={mode} onChange={setMode} testIdPrefix="rail-branches-filter" />
      </div>
      <BranchSegmentsList
        sessionId={sessionId}
        payload={payload ?? null}
        state={state}
        query={query}
        mode={mode}
        onPickEnd={pickTarget}
        onPickStart={pickTarget}
        onPickNode={pickNode}
      />
    </div>
  );
}
