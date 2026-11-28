// 决策与分类是纯函数（classifyScrollSource 的记账按元素身份，无 DOM 环境用普通对象代元素）；
// createRecordingScrollTo 包装 @tanstack/react-virtual 的 elementScroll。
import { elementScroll } from "@tanstack/react-virtual";

/** scroll 事件的来源（2026-11-28 跟随只认用户输入）：
 *  - program：程序写入的回读——位置对得上最近一次经 scrollToFn 写出的目标（我们的滚锚、
 *    虚拟列表 3.19 的在途命令重对准、行高补偿，含内容变矮的负向补偿），不是用户；
 *  - user：用户输入信号在场（滚动条按住拖动期间）；
 *  - external：其余（滚轮/触摸/回看键另有直接解除通道；这里兜底查找定位、focus 滚动等
 *    没有输入信号的真用户滚动）。*/
export type ScrollSource = "user" | "program" | "external";

/** 滚动事件下的跟随决策（2026-11-25 打开后视角跑上面修复；2026-11-28 改只认用户输入）：
 *  跟随态只由用户输入翻关——滚轮向上/触摸下拖/回看键走直接解除通道
 *  （attachUserScrollDisengage），scroll 事件这里只兜底：用户来源（滚动条按住拖动）或
 *  外部来源（对不上任何程序写入）且位置真的往上走才解除。程序写入的回读永不翻开关——
 *  此前两版「离底即解除」「位置上移即解除」都把虚拟列表的补偿回读当成用户上滚。
 *  贴底恢复跟随只认用户/外部来源把位置带到贴底；贴底微上滚（触控板 <8px）保持输入
 *  信号的解除。纯函数：无时序、不改入参。 */
export type FollowOnScrollInput = {
  follow: boolean;
  atBottom: boolean;
  movedUp: boolean;
  source: ScrollSource;
};
export type FollowOnScrollDecision = { follow: boolean; changed: boolean; repin: boolean };

export function decideFollowOnScroll(input: FollowOnScrollInput): FollowOnScrollDecision {
  if (input.source === "program") return { follow: input.follow, changed: false, repin: false };
  if (input.atBottom) {
    if (input.movedUp) return { follow: input.follow, changed: false, repin: false };
    return { follow: true, changed: !input.follow, repin: false };
  }
  if (!input.follow) return { follow: false, changed: false, repin: false };
  if (input.movedUp) return { follow: false, changed: true, repin: false };
  return { follow: true, changed: false, repin: true };
}

/** 程序写入记账（与虚拟列表 pendingWrite 同口径）：最近一次写到滚动元素的目标位置
 *  （offset + adjustments，含直接 el.scrollTo 的补偿），只对紧随其后的第一个 scroll
 *  事件有效，读完即清。按元素记账（WeakMap），scrollToFn 包装与补偿直写共用。
 *  写入没改变位置就不会有 scroll 事件：账目只活到本帧末（scroll 事件派发先于 rAF 回调），
 *  否则陈旧目标会把之后恰好落在该位置的用户滚动（如滚回底部）误判为程序回读。 */
const pendingWrites = new WeakMap<HTMLElement, number>();

export function recordScrollWrite(el: HTMLElement, target: number): void {
  pendingWrites.set(el, target);
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      if (pendingWrites.get(el) === target) pendingWrites.delete(el);
    });
  }
}

/** scroll 事件来源分类：按住滚动条期间一律用户；有未读写入且位置对得上（含浏览器把越界
 *  目标钳到 maxScroll 的回读）是程序回读；其余外部。maxScroll 由调用方按几何给出。 */
export function classifyScrollSource(
  el: HTMLElement,
  scrollTop: number,
  maxScroll: number,
  userHeld: boolean,
): ScrollSource {
  const target = pendingWrites.get(el);
  pendingWrites.delete(el);
  if (userHeld) return "user";
  if (target === undefined) return "external";
  const clampedAtMax = target >= maxScroll - 1 && Math.abs(scrollTop - maxScroll) <= 1;
  return Math.abs(scrollTop - target) <= 1 || clampedAtMax ? "program" : "external";
}

/** scrollToFn 包装：虚拟列表每次写入（我们的滚锚、在途命令重对准、行高补偿）先记账再转给
 *  elementScroll；作为 useVirtualizer 的 scrollToFn 传入。 */
export function createRecordingScrollTo(base: typeof elementScroll = elementScroll): typeof elementScroll {
  return (offset, options, instance) => {
    const el = instance.scrollElement;
    if (el instanceof HTMLElement) recordScrollWrite(el, offset + (options.adjustments ?? 0));
    base(offset, options, instance);
  };
}

/** 回看键（PageUp/Home/ArrowUp/Shift+Space 都是往回看的滚动键） */
export const USER_DISENGAGE_KEYS: ReadonlySet<string> = new Set(["PageUp", "Home", "ArrowUp"]);

export function isUserDisengageKey(e: Pick<KeyboardEvent, "key" | "shiftKey">): boolean {
  if (USER_DISENGAGE_KEYS.has(e.key)) return true;
  return e.key === " " && e.shiftKey;
}
