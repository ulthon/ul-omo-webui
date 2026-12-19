// 会话分支树全屏层（session-branching todo 7）：createPortal + fixed inset-0 遮罩，Esc / 点遮罩关闭
// （复刻 image-lightbox.tsx 骨架）。内容 = GET /api/sessions/:id/tree 轻量树（服务端已截 160 字预览，
// 全文绝不下发）。压缩事件（store compacting 位）置位/结束后树数据失效重拉。
// 分支体验第三批 T1（2026-12-18）：列表抽成共用组件；T6：搜索框与筛选档；有搜索词时 Esc 先清空再放行关闭。
// task-10 缺陷 G：卡片层 stopPropagation（卡内非按钮点击不再关浮层）；生产 onSwitchLeaf 由 chat-view
// 注入共享入口 switchSibling（单一代码路径），缺省 fallback 仅为测试 DI 缝。
// 第三轮对齐命令行版 /tree（2026-12-19）：内容 = 一棵可折叠的树（BranchSegmentsList，段行 + 展开逐轮），
// 节点级点击 = CLI Enter 规则（自己消息撤回回填、助手条目停该条）；键盘：↑/↓ 在段行与逐轮行间移动
// （移 DOM 焦点，Enter 由按钮原生触发），[ 折叠所在段或跳到上一段，] 展开所在段或跳到下一段，
// Ctrl+O 循环筛选档（命令行版同款；preventDefault 压掉浏览器"打开文件"）。浮层自己的按键走 window
// 捕获阶段监听：搜索框聚焦时对非 Esc 键 stopPropagation 不影响。Alt+←/→ 仍是聊天区的切兄弟分支。
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ListTree, X } from "lucide-react";
import { api } from "@/lib/api";
import type { SessionTreeNode, SessionTreePayload } from "@/lib/api";
import { useT } from "@/i18n/i18n";
import { useMessagesStore } from "@/stores/messages";
import { useUiStore } from "@/stores/ui";
import { BranchSegmentsList } from "./branch-segments-list";
import { TreeFilterTabs, TreeSearchBox } from "./session-tree-controls";
import { TREE_FILTER_ORDER, type TreeFilterMode } from "./session-tree-rows";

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
 *  注入 pager 同款回调（缺陷 G 单一代码路径），此处仅测试 DI 缝。意图（R1/R3）：user → select
 *  （撤回回填，命令行版 /tree 回车语义）；非用户条目 → resume + raw（叶停该条） */
  onSwitchLeaf?: (entryId: string, intent: "select" | "resume", raw?: boolean) => void;
}) {
  const t = useT();
  const [payload, setPayload] = useState<SessionTreePayload | null>(null);
  const [state, setState] = useState<"loading" | "done" | "error">("loading");
  // 压缩事件（F14）：store compacting 位置位/结束后树数据失效重拉（浮层开着时）；
  // 关着重开走挂载拉取，无需缓存层
  const compacting = useMessagesStore((s) => s.bySession[sessionId]?.compacting ?? false);
  // T6：搜索与筛选（浮层壳本地态；搜索过滤段行，筛选档作用于展开后的逐轮行）
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<TreeFilterMode>("all");
  const searchRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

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

  // 键盘导航（命令行版 /tree 同款，2026-12-19）：可聚焦行 = 段行主体 + 展开后的逐轮行按钮
  const rowSelector = '[data-testid="branch-segment-end"], [data-testid="session-tree-node"] > button';
  useEffect(() => {
    const rows = () => Array.from(rootRef.current?.querySelectorAll<HTMLElement>(rowSelector) ?? []);
    const segmentOf = (el: Element | null) => el?.closest('li[data-testid="branch-segment"]') ?? null;
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.metaKey) return; // Alt+←/→ 是聊天区切兄弟分支
      const list = rows();
      if (list.length === 0) return;
      const active = document.activeElement as HTMLElement | null;
      const inSearch = active === searchRef.current || active?.tagName === "INPUT";
      const idx = active ? list.indexOf(active) : -1;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const next = idx < 0 ? (e.key === "ArrowDown" ? 0 : list.length - 1) : (idx + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length;
        list[next]?.focus();
        list[next]?.scrollIntoView?.({ block: "nearest" });
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === "o" || e.key === "O")) {
        e.preventDefault(); // 压掉浏览器"打开文件"
        setMode((m) => TREE_FILTER_ORDER[(TREE_FILTER_ORDER.indexOf(m) + 1) % TREE_FILTER_ORDER.length]);
        return;
      }
      if (inSearch) return; // 搜索框里的 [ ] 是要输入的字符
      if (e.key === "[" || e.key === "]") {
        const seg = segmentOf(active);
        if (!seg) return;
        const id = seg.getAttribute("data-segment-id") ?? "";
        const expanded = seg.querySelector('[data-testid="branch-segment-toggle"]')?.getAttribute("aria-expanded") === "true";
        if (e.key === "]" && !expanded) {
          useUiStore.getState().toggleTreeExpanded(sessionId, id);
          return;
        }
        if (e.key === "[" && expanded) {
          useUiStore.getState().toggleTreeExpanded(sessionId, id);
          return;
        }
        // 已是目标状态：跳到上/下一段的段行
        const ends = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[data-testid="branch-segment-end"]') ?? []);
        const cur = ends.findIndex((el) => segmentOf(el) === seg);
        const target = e.key === "[" ? ends[cur - 1] : ends[cur + 1];
        target?.focus();
        target?.scrollIntoView?.({ block: "nearest" });
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [sessionId]);

  // 出口：生产路径由 chat-view 注入共享入口 switchSibling；缺省仅测试 DI 缝，直连 store。
  // 意图随角色（R1）：自己发的消息 select = 叶退到该条之前 + 原文回填（编辑重发同链，原文
  // 回填由调用方 refillAfterWithdraw 承担）；助手/工具结果条目 resume + raw = 叶停该条（CLI Enter）。
  const deliver = useCallback(
    (id: string, intent: "select" | "resume", raw?: boolean) => {
      if (onSwitchLeaf) {
        // raw 只在非 select 路径传（保持节点级点击的两参调用形状不变）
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
  // 节点级点击（展开后的逐轮列表）= 命令行版 /tree 的 Enter 规则（2026-12-19 对齐）
  const switchLeaf = useCallback(
    (node: SessionTreeNode) => {
      if (node.role === "user") deliver(node.id, "select");
      else deliver(node.id, "resume", true);
      onClose();
    },
    [deliver, onClose],
  );
  // 段行两个落点（P2）：主体 = 段末（叶段即分支终点，分叉段即分叉节点）；「分叉点」小钮 = 首轮之前那条。
  // 都是切视图（resume + raw 直达，不经 resolveBranchLeaf）
  const pickSegment = useCallback(
    (target: SessionTreeNode) => {
      deliver(target.id, "resume", true);
      onClose();
    },
    [deliver, onClose],
  );

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("chat.tree.title")}
      data-testid="session-tree-overlay"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
      onClick={onClose}
    >
      {/* 点卡内不关浮层（缺陷 G ②：image-lightbox.tsx 骨架同款卡片层 stopPropagation） */}
      <div
        ref={rootRef}
        className="flex max-h-full w-full max-w-2xl flex-col rounded-xl border bg-background shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center gap-2 border-b px-4 py-3">
          <ListTree className="size-5 text-muted-foreground" aria-hidden />
          <h2 className="text-sm font-medium">{t("chat.tree.title")}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("chat.tree.close")}
            className="ml-auto flex size-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted"
          >
            <X className="size-5" />
          </button>
        </div>
        <div className="flex shrink-0 flex-col gap-2 border-b px-4 py-2">
          <TreeSearchBox value={query} onChange={setQuery} inputRef={searchRef} testId="session-tree-search" />
          <TreeFilterTabs value={mode} onChange={setMode} />
        </div>
        <BranchSegmentsList
          sessionId={sessionId}
          payload={payload}
          state={state}
          query={query}
          mode={mode}
          onPickEnd={pickSegment}
          onPickStart={pickSegment}
          onPickNode={switchLeaf}
        />
      </div>
    </div>,
    document.body,
  );
}
