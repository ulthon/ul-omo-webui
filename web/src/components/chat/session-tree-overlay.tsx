// 会话分支树全屏层（session-branching todo 7）：createPortal + fixed inset-0 遮罩，
// Esc / 点遮罩关闭（复刻 image-lightbox.tsx 骨架）。内容 = GET /api/sessions/:id/tree
// 轻量树（服务端已截 160 字预览，全文绝不下发）。点击可达节点 → switchLeaf 编排
// （todo 6，F19 全序收口在 store；resume 意图——task-10 缺陷 E-1 切视图语义，
// 叶=目标本身，绝无 select(user) 编辑位陷阱）→ 关闭浮层回消息流。
// 压缩事件（store compacting 位）置位/结束后树数据失效重拉。
// 分支体验第三批 T1（2026-12-18）：扁平行派生、虚拟列表/直铺、叶标记、兄弟排序、行
// 渲染与三态抽成共用组件 session-tree-list（右栏「分支」页签同用），本文件只剩壳
// （遮罩、标题、关闭、取数、压缩重拉、Esc）。T6：搜索框与过滤档；有搜索词时 Esc 先
// 清空再放行关闭。
// task-10 缺陷 G（QA attempt-5 判别实验钉死 overlay 侧）：卡片层 stopPropagation（卡内
// 非按钮点击不再关浮层）；生产 onSwitchLeaf 由 chat-view 注入 pager 同款回调
// （resolveBranchLeaf+switchLeaf resume 单一代码路径），缺省 fallback 仅为测试 DI 缝。
// 2026-11-18 手机端分支树收口 / 2026-12-01 长会话三件（定位到叶、虚拟列表、分叉点
// 排序）：见 session-tree-list.tsx 头注。
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ListTree, X } from "lucide-react";
import { api } from "@/lib/api";
import type { SessionTreeNode, SessionTreePayload } from "@/lib/api";
import { useT } from "@/i18n/i18n";
import { useMessagesStore } from "@/stores/messages";
import { useUiStore, type TreeViewMode } from "@/stores/ui";
import { SessionTreeList } from "./session-tree-list";
import { BranchSegmentsList } from "./branch-segments-list";
import { TreeSearchBox, TreeViewToggle } from "./session-tree-controls";
import { defaultTreeView, type TreeFilterMode } from "./session-tree-rows";

export function SessionTreeOverlay({
  sessionId,
  onClose,
  fetchTree,
  onSwitchLeaf,
}: {
  sessionId: string;
  onClose: () => void;
  /** 注入解耦（switchLeaf deps 同款先例）：测试免 mock api 模块；缺省走真实端点 */
  fetchTree?: () => Promise<SessionTreePayload>;
  /** 缺省接 stores/messages 的 switchLeaf 编排（F19 全序）；生产路径由 chat-view
 *  注入 pager 同款回调（缺陷 G 单一代码路径），此处仅测试 DI 缝。意图随节点角色（R1，
 *  2026-12-18）：user → select（撤回回填，命令行版 /tree 回车语义），其余 resume */
  onSwitchLeaf?: (entryId: string, intent: "select" | "resume", raw?: boolean) => void;
}) {
  const t = useT();
  const [payload, setPayload] = useState<SessionTreePayload | null>(null);
  const [state, setState] = useState<"loading" | "done" | "error">("loading");
  // 分支视图模式（R2）：按会话记在 ui store；没切过按分叉数定缺省
  const rememberedView = useUiStore((s) => s.treeViewBySession[sessionId]);
  const view: TreeViewMode = rememberedView ?? defaultTreeView(payload?.nodes ?? []);
  const chooseView = (mode: TreeViewMode) => useUiStore.getState().setTreeViewMode(sessionId, mode);
  // 压缩事件（F14）：store compacting 位置位/结束后树数据失效重拉（浮层开着时）；
  // 关着重开走挂载拉取，无需缓存层
  const compacting = useMessagesStore((s) => s.bySession[sessionId]?.compacting ?? false);
  // T6：搜索与过滤（浮层壳本地态；组件只按 query/mode 过滤扁平行）
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<TreeFilterMode>("all");
  const searchRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(() => {
    let cancelled = false;
    setState("loading");
    (fetchTree ?? (() => api.getSessionTree(sessionId)))().then(
      (data) => {
        if (cancelled) return;
        setPayload(data);
        setState("done");
      },
      () => {
        if (cancelled) return;
        setState("error");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [fetchTree, sessionId]);

  useEffect(() => load(), [load]);

  // 搜索框自动聚焦（T6）：打开即能输入
  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const firstCompactionRef = useRef(true);
  useEffect(() => {
    if (firstCompactionRef.current) {
      firstCompactionRef.current = false;
      return;
    }
    load();
  }, [compacting, load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Esc 先清空搜索再关浮层（T6）
      if (query.trim().length > 0) {
        setQuery("");
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, query]);

  // 出口：生产路径由 chat-view 注入共享入口 switchSibling；缺省仅测试 DI 缝，直连 store。
  // 意图随角色（R1）：自己发的消息 select = 叶退到该条之前 + 原文回填（编辑重发同链，原文
  // 回填由调用方 refillAfterWithdraw 承担）；AI 回复 resume = 切视图，叶=子树末条。
  const deliver = useCallback(
    (id: string, intent: "select" | "resume", raw?: boolean) => {
      if (onSwitchLeaf) {
        // raw 只在段行点击时传（保持节点级点击的两参调用形状不变）
        if (raw) onSwitchLeaf(id, intent, raw);
        else onSwitchLeaf(id, intent);
        return;
      }
      void useMessagesStore.getState().switchLeaf(
        sessionId,
        id,
        {
          navigate: (body) => api.navigate(sessionId, body),
          fetchWindow: (o) => api.listMessages(sessionId, o),
        },
        intent,
        "overlay-fallback",
      );
    },
    [onSwitchLeaf, sessionId],
  );
  // 节点级点击（树列表与展开后的逐轮列表）：意图随角色
  const switchLeaf = useCallback(
    (node: SessionTreeNode) => {
      deliver(node.id, node.role === "user" ? "select" : "resume");
      onClose();
    },
    [deliver, onClose],
  );
  // 段行点击（V3）：切到该段末尾 = 段末原始 id 直达 resume（raw 旁路解析），不看角色
  const pickSegment = useCallback(
    (last: SessionTreeNode) => {
      deliver(last.id, "resume", true);
      onClose();
    },
    [deliver, onClose],
  );

  const filters: Array<{ id: TreeFilterMode; label: string }> = [
    { id: "all", label: t("chat.tree.filterAll") },
    { id: "user", label: t("chat.tree.filterUser") },
    { id: "path", label: t("chat.tree.filterPath") },
  ];

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("chat.tree.title")}
      data-testid="session-tree-overlay"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
      onClick={onClose}
    >
      {/* 点卡内不关浮层（缺陷 G ②：image-lightbox.tsx 骨架同款卡片层 stopPropagation——
          旧版缺此行，卡内任意非按钮点击冒泡到遮罩根 onClick=onClose 静默关浮层） */}
      <div
        className="flex max-h-full w-full max-w-2xl flex-col rounded-xl border bg-background shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center gap-2 border-b px-4 py-3">
          <ListTree className="size-5 text-muted-foreground" aria-hidden />
          <h2 className="text-sm font-medium">{t("chat.tree.title")}</h2>
          <TreeViewToggle value={payload ? view : null} onChange={chooseView} />
          <button
            type="button"
            onClick={onClose}
            aria-label={t("chat.tree.close")}
            className="ml-auto flex size-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted"
          >
            <X className="size-5" />
          </button>
        </div>
        <div className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
          <TreeSearchBox value={query} onChange={setQuery} inputRef={searchRef} testId="session-tree-search" />
          {view === "nodes" && (
            <div className="flex shrink-0 items-center gap-1" role="tablist" aria-label={t("chat.tree.filterAll")}>
              {filters.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  role="tab"
                  aria-selected={mode === f.id}
                  data-testid={`session-tree-filter-${f.id}`}
                  onClick={() => setMode(f.id)}
                  className={`rounded-md border px-2 py-1 text-xs transition-colors ${
                    mode === f.id ? "border-primary bg-muted text-foreground" : "border-transparent text-muted-foreground hover:bg-muted"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          )}
        </div>
        {view === "segments" ? (
          <BranchSegmentsList
            payload={payload}
            state={state}
            query={query}
            onPick={pickSegment}
            onPickNode={switchLeaf}
          />
        ) : (
          <SessionTreeList payload={payload} state={state} onPick={switchLeaf} variant="modal" query={query} mode={mode} />
        )}
      </div>
    </div>,
    document.body,
  );
}
