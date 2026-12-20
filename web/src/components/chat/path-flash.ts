// 右栏「定位到消息」后的路径着色（2026-12-20）：跳到的消息里把被定位的那条路径链接点亮几秒，
// 一条消息里多个路径时一眼看出定位的是哪个。做法与导航栏高亮同款：data 属性挂在链接元素上
// （React 不管理这个属性，重渲染不会抹掉），样式在 index.css（[data-path-flash]）。
// 虚拟行由 virtualizer 异步重挂，rAF 轮询至多 40 帧等条目出现在 DOM；连点先清上一次。
import { targetKeyOf, resolveFileTarget, type FileTarget } from "@/lib/file-target";
import { detectPath } from "./path-detect";

/** 着色持续时长（ms）：比气泡高亮（2.5s）长一截，留够找到链接的时间 */
export const PATH_FLASH_MS = 4000;
const MAX_TRIES = 40;

let prev: { els: HTMLElement[]; timer: number } | null = null;

export function clearPathFlash(): void {
  if (prev === null) return;
  window.clearTimeout(prev.timer);
  for (const el of prev.els) delete el.dataset.pathFlash;
  prev = null;
}

/** 在 root 下找 entryId 这条消息里对应 target 的路径链接并点亮；按目标键（resolveFileTarget）
 *  对号，链接原始写法与右栏显示完全一致时也兜底命中。条目 40 帧内没出现（工具卡片收起等）就放弃 */
export function flashPathInEntry(root: HTMLElement | null, entryId: string, target: FileTarget, display: string, project: string | null): void {
  clearPathFlash();
  if (root === null) return;
  const key = targetKeyOf(target);
  let tries = 0;
  const tryFlash = () => {
    tries++;
    const entry = root.querySelector<HTMLElement>(`[data-entry-key="${CSS.escape(entryId)}"]`);
    if (entry === null) {
      if (tries < MAX_TRIES) requestAnimationFrame(tryFlash);
      return;
    }
    const links = Array.from(entry.querySelectorAll<HTMLElement>("[data-file-path]"));
    let hits = links.filter((el) => {
      const raw = el.getAttribute("data-file-path") ?? "";
      const resolved = resolveFileTarget(raw, detectPath(raw)?.kind ?? "absolute", project);
      return resolved !== null && targetKeyOf(resolved) === key;
    });
    if (hits.length === 0) hits = links.filter((el) => (el.getAttribute("data-file-path") ?? "") === display);
    if (hits.length === 0) return;
    for (const el of hits) el.dataset.pathFlash = "";
    prev = {
      els: hits,
      timer: window.setTimeout(clearPathFlash, PATH_FLASH_MS),
    };
  };
  tryFlash();
}
