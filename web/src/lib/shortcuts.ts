// 快捷键注册表（docs08-r7 任务 12）：键位显示串与描述词条键的唯一事实来源。
// 帮助对话框（shortcuts-dialog.tsx）按此渲染；主要 handler（shell 的模型快捷键：
// Ctrl+P 收藏循环 / Ctrl+L 选择弹层，及帮助触发、composer 的发送判定）经下方谓词
// 共用同一判定——组件内不得复制键串，只允许引用注册表。触发键显示串不本地化
// （descKey 词条在 i18n zh/en 双语齐键）。
import type { MessageKey } from "@/i18n/i18n";

/** 谓词入参最小结构：原生与 React 合成键盘事件都满足（结构化，不做类型耦合） */
export interface ShortcutTriggerLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** Ctrl/Cmd+P 正向循环切换收藏模型（shell useModelShortcuts，r9 2026-10-26 批次
 * 对齐 native 键位；原 Ctrl+P 开弹层改由 Ctrl+L 承担）。Shift 变体归反向谓词，
 * 两谓词经 !shiftKey / shiftKey 互斥，一次按键不双触发。 */
export function isModelCycleForward(e: ShortcutTriggerLike): boolean {
  return (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "p";
}

/** Shift+Ctrl/Cmd+P 反向循环切换收藏模型（shell useModelShortcuts）。带 Shift 时
 * key 为大写 "P"，判定统一走 toLowerCase。 */
export function isModelCycleBackward(e: ShortcutTriggerLike): boolean {
  return e.shiftKey && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p";
}

/** Ctrl/Cmd+L 打开模型选择（shell useModelShortcuts）：与浏览器默认（地址栏聚焦）
 * 冲突，调用方负责 preventDefault。 */
export function isModelPickerTrigger(e: ShortcutTriggerLike): boolean {
  return (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l";
}

/** ? 或 Ctrl/Cmd+K 打开快捷键帮助（shell useShortcutsHelp）。
 * 带修饰键的 ? 一律让路（Windows AltGr+? 产生 ctrlKey+altKey，绝不可吞打字）。 */
export function isHelpTrigger(e: ShortcutTriggerLike): boolean {
  if (e.ctrlKey || e.metaKey) return !e.altKey && e.key.toLowerCase() === "k";
  if (e.altKey) return false;
  return e.key === "?";
}

/** 帮助触发之后、发送之前（分支体验第三批 T7，2026-12-18）：Alt+←/→ 切到最近分叉点
 *  的上一个/下一个兄弟分支（方向判定与 pager 一致）。带 Ctrl/Cmd 或 Shift 一律不认
 *  （Alt+Shift+← 等留给输入法/系统）。 */
export function isBranchSwitchTrigger(e: ShortcutTriggerLike): "prev" | "next" | null {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null;
  if (e.key === "ArrowLeft") return "prev";
  if (e.key === "ArrowRight") return "next";
  return null;
}
/** 发送方式档位（2026-11-28 发送方式可设置；kv 存储与解析见 stores/ui SEND_MODE_KV）：
 * ctrl-enter = 仅 Ctrl/⌘+Enter 发送，回车与 Shift+Enter 换行（缺省）；
 * enter = 回车发送，Shift+Enter 换行。 */
export type SendMode = "ctrl-enter" | "enter";

/** 发送判定（composer onKeyDown 主发送分支）：两档下 Ctrl/⌘+Enter 都发送（Shift 随意，
 * 带 Alt 一律让路给 Windows AltGr），习惯 Ctrl 的用户切到回车档不被拦；仅 enter 档认
 * 纯回车，Shift+Enter 两档都留给换行。手机档（<640 断点）由调用方整体绕开本判定：
 * 软键盘回车一律换行，只靠发送钮。 */
export function isSendKey(e: ShortcutTriggerLike, mode: SendMode): boolean {
  if (e.key !== "Enter") return false;
  if ((e.ctrlKey || e.metaKey) && !e.altKey) return true;
  return mode === "enter" && !e.shiftKey;
}

/** 发送 / 换行键位显示串（随发送方式档位）：帮助面板徽标与发送钮提示的唯一来源，组件不拼串 */
export function sendKeyLabels(mode: SendMode): string[] {
  return mode === "enter" ? ["Enter"] : ["Ctrl+Enter", "⌘Enter"];
}

export function newlineKeyLabels(mode: SendMode): string[] {
  return mode === "enter" ? ["Shift+Enter"] : ["Enter", "Shift+Enter"];
}

/** 快捷键条目：id 稳定（testid/测试锚点）；keys 为等价触发组合，一串一徽标 */
export interface ShortcutEntry {
  id: string;
  keys: string[];
  descKey: MessageKey;
}

export interface ShortcutGroup {
  id: string;
  titleKey: MessageKey;
  entries: ShortcutEntry[];
}

/** 全部现有快捷键，按来源 handler 分组（grep keydown 全量枚举核对，双向一致）：
 * - global：shell.tsx（Ctrl+P/Shift+Ctrl+P 收藏循环、Ctrl+L 模型选择）+ 帮助触发（?/Ctrl+K）
 * - composer：composer.tsx onKeyDown（发送键随发送方式档位、换行、@ 文件引用）
 * - history：composer.tsx 历史翻阅分支（↑ 调出/翻旧、↓ 翻新、Esc 退出）
 * - slash：composer.tsx 斜杠下拉域（/ 打开、↑/↓ 高亮、Enter 选择、Esc 关闭回退）
 * - overlay：Esc 关闭类（anchored-panel/right-rail/image-lightbox/radix 弹层）
 * 输入区分组的发送/换行两条键位随发送方式档位出（shortcutGroups(mode)），其余分组静态。 */
const GLOBAL_GROUP: ShortcutGroup = {
  id: "global",
  titleKey: "shortcuts.group.global",
  entries: [
    {
      id: "model-cycle",
      keys: ["Ctrl+P", "Shift+Ctrl+P", "⌘P", "Shift+⌘P"],
      descKey: "shortcuts.desc.modelCycle",
    },
    { id: "model-picker", keys: ["Ctrl+L", "⌘L"], descKey: "shortcuts.desc.modelPicker" },
    { id: "shortcuts-help", keys: ["?", "Ctrl+K", "⌘K"], descKey: "shortcuts.desc.shortcutsHelp" },
    // 分支体验第三批 T7（2026-12-18）：聊天区分支切换键位（监听在 chat-view，谓词 isBranchSwitchTrigger）
    { id: "branch-prev", keys: ["Alt+←"], descKey: "shortcuts.desc.branchPrev" },
    { id: "branch-next", keys: ["Alt+→"], descKey: "shortcuts.desc.branchNext" },
  ],
};

const HISTORY_GROUP: ShortcutGroup = {
  id: "history",
  titleKey: "shortcuts.group.history",
  entries: [
    { id: "history-older", keys: ["↑"], descKey: "shortcuts.desc.historyOlder" },
    { id: "history-newer", keys: ["↓"], descKey: "shortcuts.desc.historyNewer" },
    { id: "history-exit", keys: ["Esc"], descKey: "shortcuts.desc.historyExit" },
  ],
};

const SLASH_GROUP: ShortcutGroup = {
  id: "slash",
  titleKey: "shortcuts.group.slash",
  entries: [
    { id: "slash-open", keys: ["/"], descKey: "shortcuts.desc.slashOpen" },
    { id: "slash-nav", keys: ["↑", "↓"], descKey: "shortcuts.desc.slashNav" },
    { id: "slash-select", keys: ["Enter"], descKey: "shortcuts.desc.slashSelect" },
    { id: "slash-close", keys: ["Esc"], descKey: "shortcuts.desc.slashClose" },
  ],
};

const OVERLAY_GROUP: ShortcutGroup = {
  id: "overlay",
  titleKey: "shortcuts.group.overlay",
  entries: [{ id: "overlay-close", keys: ["Esc"], descKey: "shortcuts.desc.overlayClose" }],
};

/** 按发送方式档位出完整注册表：输入区分组的发送/换行两条随档位换键位，其余分组原样 */
export function shortcutGroups(mode: SendMode): readonly ShortcutGroup[] {
  return [
    GLOBAL_GROUP,
    {
      id: "composer",
      titleKey: "shortcuts.group.composer",
      entries: [
        { id: "send", keys: sendKeyLabels(mode), descKey: "shortcuts.desc.send" },
        { id: "newline", keys: newlineKeyLabels(mode), descKey: "shortcuts.desc.newline" },
        { id: "file-ref", keys: ["@"], descKey: "shortcuts.desc.fileRef" },
      ],
    },
    HISTORY_GROUP,
    SLASH_GROUP,
    OVERLAY_GROUP,
  ];
}

/** 缺省档位（ctrl-enter）下的注册表静态视图：单测双向核对等无档位上下文的消费方用 */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = shortcutGroups("ctrl-enter");
