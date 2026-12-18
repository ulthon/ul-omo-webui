/**
 * 分支切换共享入口（分支体验第三批 T3b，2026-12-18）：‹n/m› 切换器、树浮层、右栏「分支」
 * 页签、键盘 Alt+←/→ 全部经此切兄弟——单一动作、单一拒绝反馈与落地提示。
 *
 * 意图由调用点显式决定（2026-12-18 第二轮 R1，审查修订）：缺省 resume = 切视图
 * （resolveBranchLeaf：子树最深 assistant，无 assistant 回退子树末条；切视图 ≠ 进编辑，
 * task-10 缺陷 E-1）→ store.switchLeaf(resume) 并注入 api deps（store 不引 lib/api 的注入
 * 纪律不动，测试缝不变）→ ok 出落地 toast。树浮层/右栏页签点**自己发的消息**传
 * intent="select"：引擎把叶退到这条之前并回传原文（命令行版 /tree 按回车的语义），原文
 * 经服务端草稿单源回填输入框（putDraft + bumpDraftRefill，与编辑重发同链）。切换器、
 * 键盘、分支视图段行传的是分叉点 user 消息 id，必须仍走 resume——所以分流不能藏在
 * 本模块里按角色自动判，只能由调用点传意图。拒绝路径的反馈（前置门 toast / 引擎拒绝
 * 错误卡）收口在 store，此处不重复。
 */
import { api, type WireEntry, type WireMessage } from "@/lib/api";
import { diag } from "@/lib/diag";
import { resolveBranchLeaf } from "@/components/chat/branch-path-data";
import { messageRawText } from "@/components/chat/message-actions-data";
import { useMessagesStore, type SwitchLeafResult, type SwitchLeafSurface } from "@/stores/messages";
import { useUiStore } from "@/stores/ui";
import { t } from "@/i18n/i18n";

/** 切换来源（A2 留痕 surface 取值子集；menu/overlay-fallback 为消息菜单与浮层兜底链专用） */
export type BranchSwitchSurface = Extract<SwitchLeafSurface, "tree" | "pager" | "panel" | "keys">;

export interface SwitchSiblingOptions {
  /** 缺省 resume（切视图）；select = 退到该条之前并把原文回填输入框（仅树/页签点自己消息用） */
  intent?: "select" | "resume";
  /** 直达：resume 不经 resolveBranchLeaf 解析、目标就是 entryId 本身（分支视图段行：
 *  段末子树含子段，解析会落到最深子分支末端而非该段末尾） */
  raw?: boolean;
}

/**
 * 切到 entryId 所在分支（视图落到该分支叶）；intent="select" 时叶退到 entryId 之前并回填原文。
 * @param entries 已加载条目（resolveBranchLeaf 的解析源与 editorText 缺席时的原文回退源）；缺省取 store 槽内条目
 */
export async function switchSibling(
  sessionId: string,
  entryId: string,
  surface: BranchSwitchSurface,
  entries?: WireEntry[],
  opts: SwitchSiblingOptions = {},
): Promise<SwitchLeafResult> {
  const intent = opts.intent ?? "resume";
  diag.info("ui", "click", { track: "branch.switch", detail: surface, entry: entryId.slice(0, 8), intent });
  const slot = useMessagesStore.getState().bySession[sessionId];
  const loaded = entries ?? slot?.entries ?? [];
  // select 以该条本身为目标（引擎语义：叶移父位 + 回传原文）；resume 解析到该分支叶；
  // raw 直达：段行点到段末原始 id，不解析
  const leaf = intent === "select" || opts.raw ? entryId : (resolveBranchLeaf(loaded, entryId) ?? entryId);
  const res = await useMessagesStore.getState().switchLeaf(
    sessionId,
    leaf,
    {
      navigate: (body) => api.navigate(sessionId, body),
      fetchWindow: (o) => api.listMessages(sessionId, o),
    },
    intent,
    surface,
  );
  if (res.ok) {
    if (intent === "resume") {
      useUiStore.getState().showToast(t("chat.tree.switched"));
    } else {
      await refillAfterWithdraw(sessionId, entryId, res.editorText, loaded);
    }
  }
  return res;
}

/**
 * 撤回后的原文回填：输入框非空时不写服务端草稿、不发信号（提示原因）；原文取引擎回传的
 * editorText，缺席时从已加载条目取该条原文，都无则只提示撤回。
 */
async function refillAfterWithdraw(
  sessionId: string,
  entryId: string,
  editorText: string | undefined,
  entries: WireEntry[],
): Promise<void> {
  const ui = useUiStore.getState();
  if (ui.composerHasText[sessionId]) {
    ui.showToast(t("chat.tree.withdrawnNoRefill"));
    return;
  }
  let text = editorText;
  if (!text) {
    const message = entries.find((e) => e.id === entryId)?.message as WireMessage | undefined;
    if (message) text = messageRawText(message);
  }
  if (!text) {
    ui.showToast(t("chat.tree.withdrawn"));
    return;
  }
  await api.putDraft(sessionId, text);
  useUiStore.getState().bumpDraftRefill(sessionId);
  useUiStore.getState().showToast(t("chat.tree.withdrawnRefilled"));
}
