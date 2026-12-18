/**
 * 分支切换共享入口（分支体验第三批 T3b，2026-12-18）：‹n/m› 切换器、树浮层、右栏「分支」
 * 页签、键盘 Alt+←/→ 全部经此切兄弟——单一动作、单一拒绝反馈与落地提示。
 *
 * 内部 = 原 chat-view onSwitchSibling 实现：resolveBranchLeaf（子树最深 assistant，无
 * assistant 回退子树末条；切视图 ≠ 进编辑，task-10 缺陷 E-1）→ store.switchLeaf(resume)
 * 并注入 api deps（store 不引 lib/api 的注入纪律不动，测试缝不变）→ ok 出落地 toast。
 * 拒绝路径的反馈（前置门 toast / 引擎拒绝错误卡）收口在 store，此处不重复。
 */
import { api, type WireEntry } from "@/lib/api";
import { diag } from "@/lib/diag";
import { resolveBranchLeaf } from "@/components/chat/branch-path-data";
import { useMessagesStore, type SwitchLeafResult, type SwitchLeafSurface } from "@/stores/messages";
import { useUiStore } from "@/stores/ui";
import { t } from "@/i18n/i18n";

/** 切换来源（A2 留痕 surface 取值子集；menu/overlay-fallback 为消息菜单与浮层兜底链专用） */
export type BranchSwitchSurface = Extract<SwitchLeafSurface, "tree" | "pager" | "panel" | "keys">;

/**
 * 切到 entryId 所在分支（视图落到该分支叶）。
 * @param entries 已加载条目（resolveBranchLeaf 的解析源）；缺省取 store 槽内条目
 */
export async function switchSibling(
  sessionId: string,
  entryId: string,
  surface: BranchSwitchSurface,
  entries?: WireEntry[],
): Promise<SwitchLeafResult> {
  diag.info("ui", "click", { track: "branch.switch", detail: surface, entry: entryId.slice(0, 8) });
  const slot = useMessagesStore.getState().bySession[sessionId];
  const leaf = resolveBranchLeaf(entries ?? slot?.entries ?? [], entryId) ?? entryId;
  const res = await useMessagesStore.getState().switchLeaf(
    sessionId,
    leaf,
    {
      navigate: (body) => api.navigate(sessionId, body),
      fetchWindow: (o) => api.listMessages(sessionId, o),
    },
    "resume",
    surface,
  );
  if (res.ok) useUiStore.getState().showToast(t("chat.tree.switched"));
  return res;
}
