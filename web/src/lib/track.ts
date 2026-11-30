// 点击埋点（2026-11-29）：约定 + 全局监听，走既有 diag 通道落本地日志，不上报任何外部服务。
// - 约定：元素标 data-track="区域.动作"（必填，非空短名），可选 data-track-detail="枚举"
//   （同一动作的分支，如 add-project.submit 的 add/create/open）；只记名字与枚举，不记文本内容。
// - 监听：document 捕获阶段一次安装（shell 启动），点到带标记的元素或其带标记祖先即
//   diag.info("ui","click",{track, detail, vw})，随批量上报落服务端日志（模块 fe.ui），
//   诊断页「点击统计」按名字聚合（GET /api/diagnostics/click-stats）。
// - 级别：info——用户把日志级别调到 warn/error 时本地不记，与其它 info 点位同语义。
import { diag } from "./diag";

export interface TrackedHit {
  track: string;
  detail?: string;
}

/** 命中判定：从事件目标向上找最近的 data-track 祖先；名字空白视为未标记 */
export function trackTarget(target: EventTarget | null): TrackedHit | null {
  if (typeof Element === "undefined" || !(target instanceof Element)) return null;
  const el = target.closest("[data-track]");
  if (!(el instanceof Element)) return null;
  const track = el.getAttribute("data-track")?.trim();
  if (!track) return null;
  const detail = el.getAttribute("data-track-detail")?.trim();
  return detail ? { track, detail } : { track };
}

/** 档位标记（手机 lg 以下 = m，桌面 = d），与侧栏断点同口径 */
function viewport(): "m" | "d" {
  try {
    return window.matchMedia("(max-width: 1023.98px)").matches ? "m" : "d";
  } catch {
    return "d";
  }
}

export function onClickTracked(e: Event): void {
  const hit = trackTarget(e.target);
  if (!hit) return;
  diag.info("ui", "click", { track: hit.track, ...(hit.detail ? { detail: hit.detail } : {}), vw: viewport() });
}

let uninstall: (() => void) | null = null;

/** 安装全局监听（幂等：重复调用返回同一卸载函数） */
export function installClickTracking(): () => void {
  if (uninstall) return uninstall;
  document.addEventListener("click", onClickTracked, true);
  uninstall = () => {
    document.removeEventListener("click", onClickTracked, true);
    uninstall = null;
  };
  return uninstall;
}
