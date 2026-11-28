// 设置页「发送方式」分区（2026-11-28）：桌面输入区回车行为二选一（meta_kv composer.sendMode，
// 缺省 ctrl-enter）。与桌面发送钮旁下拉共用 lib/send-mode 持久化路径；手机档回车恒换行
// 不读此档。导出供单测。
import { useState } from "react";
import { useUiStore } from "@/stores/ui";
import { useT } from "@/i18n/i18n";
import { SEND_MODE_OPTIONS, persistSendMode } from "@/lib/send-mode";

export function SendModeSection() {
  const sendMode = useUiStore((s) => s.sendMode);
  const [saving, setSaving] = useState(false);

  const t = useT();
  const changeMode = async (mode: typeof sendMode) => {
    if (mode === sendMode || saving) return;
    setSaving(true);
    try {
      await persistSendMode(mode);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-t pt-1" data-testid="send-mode-section">
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{t("login.topbar.sendModeHeading")}</p>
        <p className="text-xs text-muted-foreground">{t("login.topbar.sendModeLabel")}</p>
        <div role="radiogroup" aria-label={t("login.topbar.sendModeLabel")} data-testid="send-mode-group" className="space-y-1">
          {SEND_MODE_OPTIONS.map((opt) => (
            <label
              key={opt.value}
              className="flex min-h-11 items-center gap-2 rounded-md px-1 text-sm hover:bg-accent/50 lg:min-h-7"
              data-testid={`send-mode-radio-${opt.value}`}
            >
              <input
                type="radio"
                name="send-mode"
                value={opt.value}
                checked={sendMode === opt.value}
                disabled={saving}
                onChange={() => void changeMode(opt.value)}
                className="size-4 accent-primary"
              />
              {t(opt.labelKey)}
            </label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{t("login.topbar.sendModeNote")}</p>
      </div>
    </div>
  );
}
