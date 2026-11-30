// 应用引导（会话根架构 W3 任务 11 空态化）：拉项目列表 + 设置 kv 预载即止——
// 不自动打开项目、不选中会话（URL ?session= 恢复由 shell 承担）；模型列表按需于
// 首次选中时加载（冷启动教训）；项目切换由 sessions store 的 select 内聚承担。
import { api, ApiError } from "@/lib/api";
import { diag } from "@/lib/diag";
import type { EngineDefaultModel, ModelInfo } from "@/lib/api";
import {
  PROJECT_ORDER_KV,
  PROJECT_SORT_KV,
  SESSION_ORDER_KV,
  SESSION_SORT_KV,
  parseManualProjectOrder,
  parseProjectSort,
  parseSessionSort,
} from "@/components/session-list/global-list-data";
import { PASTE_IMAGE_MODE_KV, SEND_MODE_KV, OVERVIEW_NOTES_COUNT_KV, parseOverviewNotesCount, SITE_NAME_KV, THINKING_EXPANDED_KV, TAG_DISPLAY_MODE_KV, TIPS_ENABLED_KV, parsePasteImageMode, parseSendMode, parseTagDisplayMode, parseThinkingExpanded, parseTipsEnabled, useUiStore, FILE_ATTACHMENT_MAX_MB_KV, IMAGE_INLINE_MAX_MB_KV, TEXT_PASTE_MAX_MB_KV, DEFAULT_FILE_ATTACHMENT_MAX_MB, DEFAULT_IMAGE_INLINE_MAX_MB, DEFAULT_TEXT_PASTE_MAX_MB, parseUploadLimitMb } from "@/stores/ui";
import { LANGUAGE_KV, parseLocale, useLocaleStore } from "@/i18n/i18n";

/** 模型加载请求序号（docs08-r5 任务 2 竞态守卫）：单调递增 token，快速切换项目时
 * 迟到的旧项目响应（含失败）直接丢弃，不覆盖新项目选中态。 */
let modelsLoadSeq = 0;

/** 新会话模型回退链后两档（docs08-r5 任务 2）：引擎默认（defaults）> 列表首项；
 * 返回 null = 无可选（无 defaults 且列表空）。仅作展示选中，不回写 meta
 * （引擎默认不冒充用户选择）。导出供单测。 */
export function resolveModelFallback(
  defaults: EngineDefaultModel | null | undefined,
  models: ModelInfo[],
): { model: string; thinkingLevel: string | null } | null {
  if (defaults) {
    return { model: `${defaults.provider}/${defaults.model}`, thinkingLevel: defaults.thinkingLevel };
  }
  if (models.length > 0) {
    return { model: `${models[0].provider}/${models[0].id}`, thinkingLevel: null };
  }
  return null;
}

/** 拉取项目模型列表并应用展示回退（会话 select 内聚切换与新建会话路径共用）：
 * 无选中模型时按回退链补位——项目偏好（调用方先行置入）> 引擎默认 > 列表首项；
 * 思考档同链（项目偏好已置入时不覆盖，否则取 defaults.thinkingLevel，缺省 null）。
 * 仅作展示默认，不回写 meta（避免把默认值冒充用户选择） */
export async function loadProjectModels(path: string): Promise<void> {
  const token = ++modelsLoadSeq;
  try {
    const { models, favorites, favoriteLevels, defaults, promptPresets } = await api.listModels(path);
    if (token !== modelsLoadSeq) return; // 迟到响应直接丢弃（竞态守卫）
    const cur = useUiStore.getState();
    cur.setModels(models, promptPresets);
    cur.setFavoriteModels(favorites ?? [], favoriteLevels ?? {});
    if (!cur.selectedModel) {
      const fallback = resolveModelFallback(defaults, models);
      if (fallback) cur.setSelectedModel(fallback.model);
    }
    if (!cur.selectedThinkingLevel && defaults?.thinkingLevel) {
      cur.setSelectedThinkingLevel(defaults.thinkingLevel);
      // 来源分级日志（2026-11-10 思考档排查）：回退链首次设定引擎默认档位（init，
      // 不选会话时无会话上下文记 unknown）
      diag.info("thinking-level", "init", { value: defaults.thinkingLevel, session: "unknown" });
    }
  } catch (err) {
    if (token !== modelsLoadSeq) return; // 迟到的失败同丢弃，不清掉新项目已加载列表
    if (!(err instanceof ApiError && err.status === 401)) {
      // 加载失败是"未知"而非"确认为空"：resetModels 不标记 modelsLoaded，发送防呆不误伤
      // 2026-11-30：失败原因留痕——此前本分支静默，远端"下拉无匹配模型 + 按钮仍可点"
      // （= 本分支清空）时前端零线索；st/code 与请求层 api req 行同源，project 定位项目
      diag.warn("models", "load_failed", {
        project: path,
        st: err instanceof ApiError ? err.status : 0,
        code: err instanceof ApiError ? err.code : err instanceof Error ? err.name : "unknown",
      });
      useUiStore.getState().resetModels();
    }
  }
}

/** 登录后主布局初始引导：项目列表 + 设置 kv 预载；空态收束（不自动打开项目/不选会话） */
export async function bootstrap(): Promise<void> {
  const ui = useUiStore.getState();
  const projectsRes = await api.listProjects();
  ui.setProjects(projectsRes.projects);

  // 外链入口配置（todo 26）+ 侧栏项目排序档（C16 todo 9）：kv 键 external-git-url /
  // external-files-url 与 sidebar.projectSort / sidebar.projectOrder。拉取失败不阻塞主
  // 流程（入口缺失、排序回退 activity 均无害，设置弹层保存后会更新 store）。
  try {
    const { settings } = await api.getSettings();
    const ui = useUiStore.getState();
    ui.setExternalLinks({
      gitUrl: settings["external-git-url"]?.trim() || null,
      filesUrl: settings["external-files-url"]?.trim() || null,
    });
    ui.setProjectSort(parseProjectSort(settings[PROJECT_SORT_KV]));
    // 手动顺序仅档位为 manual 时消费；kv 缺失/非法 JSON/非数组回退空数组（activity 语义兜底）
    ui.setProjectOrder(parseManualProjectOrder(settings[PROJECT_ORDER_KV]) ?? []);
    // 会话排序三模式（2026-11-09）：档位缺失/非法回退 auto；手动顺序同项目口径回退空数组
    ui.setSessionSort(parseSessionSort(settings[SESSION_SORT_KV]));
    ui.setSessionOrder(parseManualProjectOrder(settings[SESSION_ORDER_KV]) ?? []);
    // 思考块默认展开（docs08-r5 任务 13）：键缺失/非 "true" 一律回退 false（缺省折叠）
    ui.setThinkingDefaultExpanded(parseThinkingExpanded(settings[THINKING_EXPANDED_KV]));
    // 标签全局展示模式（todo 20 v2）：键缺失/非 "grid" 回退 text（缺省文字）
    ui.setTagDisplayMode(parseTagDisplayMode(settings[TAG_DISPLAY_MODE_KV]));
    // 用法提示开关（docs08 2026-10-22 批次任务 25）：键缺失/非 "false" 一律开启（缺省开）
    ui.setTipsEnabled(parseTipsEnabled(settings[TIPS_ENABLED_KV]));
    // 粘贴图片发送方式（任务 20，#29 改档）：键缺失/非法值回退 attach（优先不进模型）
    ui.setPasteImageMode(parsePasteImageMode(settings[PASTE_IMAGE_MODE_KV]));
    // 发送方式（2026-11-28）：键缺失/非 "enter" 回退 ctrl-enter（缺省回车不发）
    ui.setSendMode(parseSendMode(settings[SEND_MODE_KV]));
    // 上传上限三档（2026-11-20 设置页可调批）：键缺失/非法回退缺省 10/5/1；服务端
    // 同 kv 强制，前端预检值与此同源（composer 消费）
    ui.setUploadLimits({
      fileAttachmentMaxMb: parseUploadLimitMb(settings[FILE_ATTACHMENT_MAX_MB_KV], DEFAULT_FILE_ATTACHMENT_MAX_MB),
      imageInlineMaxMb: parseUploadLimitMb(settings[IMAGE_INLINE_MAX_MB_KV], DEFAULT_IMAGE_INLINE_MAX_MB),
      textPasteMaxMb: parseUploadLimitMb(settings[TEXT_PASTE_MAX_MB_KV], DEFAULT_TEXT_PASTE_MAX_MB),
    });
    // 站点名覆盖（小修 A）：键缺失/空串回退 null（顶栏 resolveSiteName 退 env 注入默认）
    ui.setSiteName(settings[SITE_NAME_KV]?.trim() || null);
    // 总览笔记显示条数（平铺直编批）：键缺失/非法回退 3
    ui.setOverviewNotesCount(parseOverviewNotesCount(settings[OVERVIEW_NOTES_COUNT_KV]));
    // 界面语言（任务2）：kv 为准——键存在且合法才 setLocale（同步 document.lang 并回写
    // localStorage 镜像）；键缺失/非法值不动当前语言（保留 localStorage/navigator 先行值）
    const kvLocale = parseLocale(settings[LANGUAGE_KV]);
    if (kvLocale) useLocaleStore.getState().setLocale(kvLocale);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      // 静默：无外链配置时入口不渲染，属预期形态
    }
  }
  // 空态收束（W3 任务 11）：不自动打开最新项目、不选中会话——侧栏进入后自行聚合刷新，
  // 会话由用户点选（select 内聚承担项目切换与偏好应用），URL ?session= 恢复仍由 shell 承担。
}
