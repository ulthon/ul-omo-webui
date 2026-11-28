// 发送方式（2026-11-28）：meta_kv composer.sendMode 的两个入口共用一条持久化路径——
// 设置页「发送方式」分区（正门）与桌面输入区发送钮旁下拉（捷径）。PUT /api/settings
// 落库成功后才写 ui store（失败不半更新），错误经全局 toast（401 静默，TipsSection 同款）。
// 判定与键位语义在 lib/shortcuts；手机档回车恒换行，不消费此档。
import { ApiError, api } from "@/lib/api";
import type { MessageKey } from "@/i18n/i18n";
import { apiErrorMessage } from "@/i18n/errors";
import type { SendMode } from "@/lib/shortcuts";
import { SEND_MODE_KV, useUiStore } from "@/stores/ui";

export const SEND_MODE_OPTIONS: ReadonlyArray<{ value: SendMode; labelKey: MessageKey }> = [
  { value: "ctrl-enter", labelKey: "login.topbar.sendModeCtrlEnter" },
  { value: "enter", labelKey: "login.topbar.sendModeEnter" },
];

/** 桌面输入框占位符的发送提示词条（随档位）；手机档不拼此提示（回车恒换行） */
export function sendModePlaceholderKey(mode: SendMode): MessageKey {
  return mode === "enter" ? "composer.sendHintEnter" : "composer.sendHintCtrlEnter";
}

/** 改档即存：成功返回 true 并同步 ui store；失败推全局错误 toast 返回 false（401 静默） */
export async function persistSendMode(mode: SendMode): Promise<boolean> {
  if (mode === useUiStore.getState().sendMode) return true;
  try {
    await api.putSettings({ [SEND_MODE_KV]: mode });
    useUiStore.getState().setSendMode(mode);
    return true;
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      useUiStore.getState().pushGlobalError(apiErrorMessage(err, "login.topbar.sendModeSaveFailed"));
    }
    return false;
  }
}
