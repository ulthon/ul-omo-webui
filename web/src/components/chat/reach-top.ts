// 任务 16（docs08-2026-10-22-batch）：触顶行为决策纯函数。
// hasMore（尾窗直读/翻页后仍有更早历史）时向上翻页（?before=）；
// 否则保留原游标增量同步（引擎 getEntries since 语义兜底补漏）；两者皆无则不动作。
export interface ReachTopState {
  hasMore: boolean;
  oldestId: string | null;
  cursor: string | null;
}

export type ReachTopAction = { kind: "before"; before: string } | { kind: "cursor"; cursor: string } | null;

export function resolveReachTopAction(state: ReachTopState | undefined): ReachTopAction {
  if (!state) return null;
  if (state.hasMore && state.oldestId) return { kind: "before", before: state.oldestId };
  if (state.cursor) return { kind: "cursor", cursor: state.cursor };
  return null;
}

/** 矮于视口判定容差（px） */
export const SHORT_OF_VIEWPORT_TOLERANCE_PX = 8;

/** 列表矮于视口（2026-12-07 报错重试淹没首载尾窗）：还有更早历史，但已加载内容连同
 *  滚动容器上下内边距都不超过可视高度——容器没有可滚动高度，滚动事件永远不会来，
 *  handleScroll 里的触顶翻页触发器够不着。viewportHeight 为 0（未测量/无布局环境）不判矮。 */
export function isShortOfViewport(contentHeight: number, viewportHeight: number, hasMore: boolean): boolean {
  return hasMore && viewportHeight > 0 && contentHeight <= viewportHeight + SHORT_OF_VIEWPORT_TOLERANCE_PX;
}

/** 一次卡矮里连续自动续拉的页数上限：按服务端名额口径每页至少带回 216 条对话，正常
 *  一页即可滚动；只有字节上限在超大风暴里截停（单页 8MiB 仍无对话）才会连续多页，
 *  封顶后交给顶部按钮手动续拉，避免打开会话时静默下载整个风暴 */
export const MAX_AUTO_LOADS = 3;

/** 自动续拉决策：矮于视口且无在途请求时，每个最旧条目 id 只自动触发一次（请求失败或
 *  没有进展不重试，交手动按钮），连续页数封顶；没有翻页锚（最旧条目 id）不触发 */
export function shouldAutoLoadEarlier(state: {
  short: boolean;
  syncing: boolean;
  oldestId: string | null;
  triedOldestId: string | null | undefined;
  autoLoads: number;
}): boolean {
  if (!state.short || state.syncing || state.oldestId === null) return false;
  if (state.triedOldestId === state.oldestId) return false;
  return state.autoLoads < MAX_AUTO_LOADS;
}
