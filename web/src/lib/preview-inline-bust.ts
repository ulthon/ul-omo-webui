// 预览内联地址的防页内缓存参数（2026-12-21）：同页内同地址的图片 / 音视频 / PDF 会被浏览器页内内存缓存按地址
// 复用（服务端缓存头管不着，实测 no-store 照样复用），文件被替换后同地址再打开还是旧字节。口径（用户定）：
// 平时一律吃缓存，只有用户在预览处主动点「刷新」才给这一个文件换新地址重新下载，之后再打开又用新地址吃缓存。
// 一张表按目标身份记"当前该带的参数值"，预览弹框 / 右栏面板预览 / 悬停小窗三处共用，同一文件处处同步；
// 没记录 = 不带参数（首次加载后同地址吃缓存）。只存在内存里：整页刷新后页内缓存本来也就没了。
import { targetKeyOf, type FileTarget } from "@/lib/file-target";

const busts = new Map<string, string>();

/** 该文件内联地址当前该带的参数值；undefined = 不带 */
export function inlineBustOf(target: FileTarget): string | undefined {
  return busts.get(targetKeyOf(target));
}

/** 刷新：给该文件换一个新的参数值（时间戳），之后各处都用它 */
export function bustInline(target: FileTarget): string {
  const value = String(Date.now());
  busts.set(targetKeyOf(target), value);
  return value;
}

/** 测试隔离用：清空表 */
export function resetInlineBusts(): void {
  busts.clear();
}
