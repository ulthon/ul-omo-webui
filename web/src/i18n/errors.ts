// server ApiError code → 词典键全量映射（任务11）。
// 码清单采集：rg 'ApiError\(' server/src 全量字面量构造点提取（2026-10-20 实测 distinct
// 60 个，含 routes-project.ts 两处多行构造的 invalid_preferred_thinking_level 与
// invalid_permission_preset；编排口径 59 与实测差 1，以本清单与扫描测试为准）。
// 故意不入映射（未命中一律回退 err.message 原文，绝不显示键名）：
// - EngineAdapterError 直达码（http.ts toErrorResponse 原样序列化 code）：
//   bad_options / export_failed / media_not_found / no_active_session / not_started /
//   open_failed / timeout / unsupported
// - 客户端自造码（lib/api.ts）：network / unauthorized / unknown；服务端兜底码 internal
import { t } from "./i18n";
import type { MessageKey } from "./i18n";

/** ApiError code → errors.* 词典键；键集由 tests/i18n-errors.test.ts 对 server 扫描锁定 */
export const ERROR_CODE_KEYS: Record<string, MessageKey> = {
  already_compacted: "errors.alreadyCompacted",
  already_processing: "errors.alreadyProcessing",
  attachment_escape: "errors.attachmentEscape",
  attachment_expired: "errors.attachmentExpired",
  attachment_missing: "errors.attachmentMissing",
  attachment_not_found: "errors.attachmentNotFound",
  attachment_too_large: "errors.attachmentTooLarge",
  compact_unsupported: "errors.compactUnsupported",
  compact_timeout: "errors.compactTimeout",
  content_too_large: "errors.contentTooLarge",
  cursor_invalid: "errors.cursorInvalid",
  cli_missing: "errors.cliMissing",
  auth_provider_not_found: "errors.authProviderNotFound",
  engine_not_ready: "errors.engineNotReady",
  fork_cancelled: "errors.forkCancelled",
  fork_failed: "errors.forkFailed",
  git_error: "errors.gitError",
  image_attachment_failed: "errors.imageAttachmentFailed",
  invalid_archived: "errors.invalidArchived",
  invalid_attachments: "errors.invalidAttachments",
  invalid_chips: "errors.invalidChips",
  invalid_api_key: "errors.invalidApiKey",
  extension_not_found: "errors.extensionNotFound",
  invalid_content: "errors.invalidContent",
  invalid_deleted: "errors.invalidDeleted",
  invalid_due: "errors.invalidDue",
  invalid_entry: "errors.invalidEntry",
  invalid_event: "errors.invalidEvent",
  invalid_enabled: "errors.invalidEnabled",
  invalid_kind: "errors.invalidKind",
  invalid_source: "errors.invalidSource",
  invalid_every: "errors.invalidEvery",
  invalid_hidden: "errors.invalidHidden",
  invalid_images: "errors.invalidImages",
  invalid_json: "errors.invalidJson",
  // 保留说明（F2 F-3 复核）：web 客户端已不再发送最近打开时间字段（W3 会话根架构移除），
  // 但 server PATCH /api/projects/meta 仍验收该字段（API 兼容面，routes.test.ts「PATCH 拆分
  // 语义」用例覆盖），i18n-errors 门禁要求映射键集与 server 活扫严格一致——此键不可删。
  invalid_last_opened_at: "errors.invalidLastOpenedAt",
  invalid_limit: "errors.invalidLimit",
  invalid_model: "errors.invalidModel",
  invalid_name: "errors.invalidName",
  invalid_old_path: "errors.invalidOldPath",
  invalid_path: "errors.invalidPath",
  invalid_permission_preset: "errors.invalidPermissionPreset",
  invalid_pinned: "errors.invalidPinned",
  invalid_position: "errors.invalidPosition",
  invalid_preferred_model: "errors.invalidPreferredModel",
  invalid_preferred_thinking_level: "errors.invalidPreferredThinkingLevel",
  invalid_prompt: "errors.invalidPrompt",
  invalid_project: "errors.invalidProject",
  // #33 多会话并行批次（项目根校验）：新增两码
  invalid_purge: "errors.invalidPurge",
  invalid_renamed_title: "errors.invalidRenamedTitle",
  invalid_request: "errors.invalidRequest",
  invalid_ids: "errors.invalidIds",
  duplicate_ids: "errors.duplicateIds",
  invalid_scope: "errors.invalidScope",
  invalid_session: "errors.invalidSession",
  invalid_session_ids: "errors.invalidSessionIds",
  invalid_settings: "errors.invalidSettings",
  invalid_snippets: "errors.invalidSnippets",
  invalid_streaming_behavior: "errors.invalidStreamingBehavior",
  invalid_tags: "errors.invalidTags",
  invalid_text: "errors.invalidText",
  invalid_thinking_level: "errors.invalidThinkingLevel",
  invalid_title: "errors.invalidTitle",
  memory_escape: "errors.memoryEscape",
  mkdir_failed: "errors.mkdirFailed",
  mkdir_forbidden: "errors.mkdirForbidden",
  no_project: "errors.noProject",
  not_a_directory: "errors.notADirectory",
  not_a_file: "errors.notAFile",
  not_a_git_repo: "errors.notAGitRepo",
  not_found: "errors.notFound",
  not_registered: "errors.notRegistered",
  note_attachment_not_found: "errors.noteAttachmentNotFound",
  note_not_found: "errors.noteNotFound",
  nothing_to_compact: "errors.nothingToCompact",
  old_store_not_found: "errors.oldStoreNotFound",
  path_escape: "errors.pathEscape",
  plan_not_bound: "errors.planNotBound",
  plan_completed: "errors.planCompleted",
  // 会话小夹心批次（session-polish 任务 1：prompt 等待超时映射新增 1 码）
  prompt_timeout: "errors.promptTimeout",
  project_not_found: "errors.projectNotFound",
  project_not_registered: "errors.projectNotRegistered",
  // 引擎进程管理（2026-11-04 批次 routes-engines stop 新增 1 码）
  unknown_project: "errors.unknownProject",
  // 多会话并行批次（T5 定向停单会话引擎网关新增 1 码）
  unknown_session: "errors.unknownSession",
  // 会话树网关（session-branching todo 3 routes-session 新增 3 码；task-10 缺陷 C 修复
  // 再增 1 码：stale_leaf 引擎 CAS 拒绝 409，data.leafId 附引擎当前真叶供校准重试）
  invalid_intent: "errors.invalidIntent",
  invalid_leaf: "errors.invalidLeaf",
  // A1（2026-12-17）：navigate 请求体 retriedStale 非布尔
  invalid_retried_stale: "errors.invalidRetriedStale",
  tree_unsupported: "errors.treeUnsupported",
  stale_leaf: "errors.staleLeaf",
  // 分支切换第二批 C2（2026-12-17）：启动期持有的导航被排队 prompt 抢占（prompt 优先）
  superseded: "errors.superseded",
  // 读文件端点 maxBytes 参数越界（2026-12-18 悬停小窗预览）
  invalid_max_bytes: "errors.invalidMaxBytes",
  purge_requires_deleted: "errors.purgeRequiresDeleted",
  rebind_conflict: "errors.rebindConflict",
  schedule_limit: "errors.scheduleLimit",
  schedule_runner_unavailable: "errors.scheduleRunnerUnavailable",
  session_not_found: "errors.sessionNotFound",
  session_not_persisted: "errors.sessionNotPersisted",
  // 多会话并行批次（引擎重开退避耗尽映射新增 1 码）
  session_reopen_failed: "errors.sessionReopenFailed",
  snippet_conflict: "errors.snippetConflict",
  tag_conflict: "errors.tagConflict",
  tag_mount_conflict: "errors.tagMountConflict",
  title_gen_failed: "errors.titleGenFailed",
  title_gen_unavailable: "errors.titleGenUnavailable",
  unauthorized: "errors.unauthorized",
  version_not_found: "errors.versionNotFound",
  // 内置文件管理（routes-fs-write 新增 7 码）
  copy_failed: "errors.copyFailed",
  engine_busy: "errors.engineBusy",
  exists: "errors.exists",
  target_exists: "errors.targetExists",
  kind_mismatch: "errors.kindMismatch",
  root_not_deletable: "errors.rootNotDeletable",
  insufficient_storage: "errors.insufficientStorage",
  // 内置文件管理（routes-fs-write 任务 5 新增 1 码）
  upload_too_large: "errors.uploadTooLarge",
  // 内置文件管理（routes-fs-write 任务 9 新增 1 码）
  file_changed: "errors.fileChanged",
  // 模型发现（docs08-2026-10-22 批次任务 23 后端新增 10 码）
  discover_bad_listing: "errors.discoverBadListing",
  discover_upstream_failed: "errors.discoverUpstreamFailed",
  invalid_baseurl: "errors.invalidBaseurl",
  invalid_import: "errors.invalidImport",
  invalid_provider: "errors.invalidProvider",
  models_invalid: "errors.modelsInvalid",
  models_unreadable: "errors.modelsUnreadable",
  models_write_failed: "errors.modelsWriteFailed",
  provider_not_compatible: "errors.providerNotCompatible",
  provider_not_found: "errors.providerNotFound",
};

/** ApiError 形状最小结构（结构化判定，不 import lib/api，避免 i18n ↔ api 模块环） */
interface ErrorWithCode {
  code?: unknown;
}

/** 错误 toast/行内文案统一入口（任务11）：
 * - err 为带 string code 的 Error（客户端 ApiError 形状）且 code 命中映射 → 当前语言词典文案；
 * - 未命中映射 → 保留 err.message 服务端原文（未知 code 绝不回退为键名）；
 * - 其余（无 code 的纯 Error、非 Error 抛出值、message 为空）→ 兜底键文案 t(fallbackKey)。
 * t() 为快照取词，供 toast/事件回调等非 React 场景；组件内语言切换重渲染由调用方
 * 后续触发的新 toast 自然吸收。 */
export function apiErrorMessage(err: unknown, fallbackKey: MessageKey): string {
  if (err instanceof Error) {
    const code = (err as Error & ErrorWithCode).code;
    if (typeof code === "string") {
      const mapped = ERROR_CODE_KEYS[code];
      if (mapped) return t(mapped);
      if (err.message) return err.message;
    }
  }
  return t(fallbackKey);
}
