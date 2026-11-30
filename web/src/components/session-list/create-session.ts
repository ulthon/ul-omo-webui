// 新建会话与"打开项目最近会话"（2026-11-29 添加项目弹框改版抽出）：侧栏"新建会话"与
// 添加项目后的自动开启共用同一实现，避免两处各写一份偏好先行/冷启动重试/占位行逻辑。
import { api, ApiError } from "@/lib/api";
import { diag } from "@/lib/diag";
import { loadProjectModels } from "@/lib/bootstrap";
import { useUiStore } from "@/stores/ui";
import { useSessionsStore } from "@/stores/sessions";
import { t as tSnap } from "@/i18n/i18n";
import { apiErrorMessage } from "@/i18n/errors";
import { latestSession } from "./global-list-data";

/**
 * 新建会话：目标项目偏好先行 + await 模型解析完成再 POST（落点即目标，创建后的项目切换由
 * select 内聚承担）。引擎冷启动窗口（r11 todo 4）：首次请求可能撞 engine_not_ready（503）——
 * 持锁 2500ms 后自动重试一次（只试一次避免死循环），重试仍失败才走错误 toast。
 * 锁在 store（creatingSessions，按项目）：入口处同步加锁（已在锁中直接返回，防重复创建），
 * 成功或最终失败清除；侧栏工具条钮/分组 "+" 读同一把锁做禁用与转圈。
 */
export async function createSessionInProject(project: string): Promise<void> {
  const store = useSessionsStore.getState();
  if (store.creatingSessions[project]) return;
  store.markCreating(project);
  const attempt = async (isFirst: boolean) => {
    let retryScheduled = false;
    try {
      const ui = useUiStore.getState();
      // 偏好先行（模型 + 思考档，与会话 select 内聚同口径）；随后 await 模型解析完成再建会话
      // （docs08-r5 任务 2：回退链 项目偏好 > 引擎默认 > 列表首项 落定后才发请求，
      // 请求携带解析所得 model 与 thinkingLevel——未解析完不建，避免落回引擎隐式默认）。
      const meta = ui.projects.find((p) => p.projectPath === project);
      ui.setSelectedModel(meta?.preferredModel ?? null);
      const prevLevel = ui.selectedThinkingLevel;
      const nextLevel = meta?.preferredThinkingLevel ?? null;
      ui.setSelectedThinkingLevel(nextLevel);
      // 来源分级日志（2026-11-10 思考档排查）：建会话链程序化对齐项目偏好档位
      // （init，会话尚未创建记 unknown；同值不重记）
      if (prevLevel !== nextLevel) {
        diag.info("thinking-level", "init", { value: nextLevel ?? "unknown", session: "unknown" });
      }
      // 思考档三链 B：程序化落定后清手选标记（与 applyProjectDecision 同口径）
      ui.clearUserPickedThinking();
      await loadProjectModels(project);
      const { selectedModel, selectedThinkingLevel } = useUiStore.getState();
      const tCreate = performance.now();
      const res = await api.createSession({
        project,
        model: selectedModel ?? undefined,
        thinkingLevel: selectedThinkingLevel ?? undefined,
      });
      // 采集增强批：新建会话耗时（点击→回执；列表占位与可发送由后续 select/messages 行补全链路）
      diag.info("perf", "create", {
        project: project.slice(-32),
        createMs: Math.round(performance.now() - tCreate),
      });
      // 空会话不落盘（引擎实证）——先 upsert 占位行，发送首条消息落盘后刷新即以真实数据替换
      const now = new Date().toISOString();
      useSessionsStore.getState().upsertSession(project, {
        id: res.session.id,
        path: res.session.sessionPath,
        project,
        title: tSnap("sessionList.list.untitledTitle"),
        name: null,
        renamedTitle: null,
        parentSessionPath: null,
        created: now,
        modified: now,
        messageCount: 0,
        firstMessage: "",
        pinned: false,
        archivedAt: null,
        unreadCount: 0,
        lastRead: null,
        active: null,
      });
      // B1：仅 durable=false 的回执 id 是未落盘别名（客户端无法从 id 本身区分，local-
      // 前缀仅消息条目）——记入别名集合，select 时清 ?session= 参数（刷新命中占位 id
      // 必落错误态）。durable=true 的回执 id 即磁盘真实 id，选中即写入 URL；此后首条
      // 发送不会换 key（adoptSessionId 只服务 durable=false 路径）。
      if (!res.session.durable) {
        useSessionsStore.getState().markAliasId(res.session.id);
      } else {
        // durable=true 路径（task 19h）：行仅 upsert 本地副本，记入整替保护集合，
        // 直到服务端列表按 id/path 带回真实行——否则探询刷新冲掉后实时路径补不回
        useSessionsStore.getState().markPendingId(res.session.id);
      }
      useSessionsStore.getState().select(res.session.id);
      // F-1（docs08-r4 验证波 F3）：手机档抽屉内新建会话后自动收起（与 selectSession 同一
      // 关闭路径；桌面侧栏常驻，drawerOpen 无视觉效果，写 false 无害且与现状一致）
      useUiStore.getState().setDrawerOpen(false);
      useUiStore.getState().showToast(tSnap("sessionList.list.createdToast"));
    } catch (err) {
      if (isFirst && err instanceof ApiError && err.code === "engine_not_ready") {
        // 首次 engine_not_ready：保持锁，延时重试一次（重试失败则走 toast 释放锁）
        retryScheduled = true;
        setTimeout(() => {
          void attempt(false);
        }, 2500);
        return;
      }
      useUiStore.getState().pushGlobalError(apiErrorMessage(err, "sessionList.list.createFailed"));
    } finally {
      // 排程了重试则不在此释放：锁由重试自身的完成路径（本 finally，isFirst=false）
      // 释放；未排程重试时立即释放（正常完成或非引擎错误的 toast 路径）
      if (!isFirst || !retryScheduled) useSessionsStore.getState().clearCreating(project);
    }
  };
  await attempt(true);
}

/**
 * 打开项目（添加项目后自动开启）：有会话打开最近一个（未归档、按真实活跃），没有就新建。
 * 会话列表直取该项目（不受侧栏搜索/归档筛选影响），写入 store 后再 select——select 的
 * 项目切换依赖目标行在 byProject 中；列表拉取失败时记错误并仍尝试新建。
 */
export async function openProjectWithLatestSession(project: string): Promise<void> {
  try {
    const res = await api.listSessions({ project, archived: "false" });
    useSessionsStore.getState().setSessions(project, res.sessions);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      useUiStore.getState().pushGlobalError(apiErrorMessage(err, "common.lib.sessionListLoadFailed"));
    }
  }
  const latest = latestSession(useSessionsStore.getState().byProject[project] ?? []);
  if (latest) {
    useSessionsStore.getState().select(latest.id);
    useUiStore.getState().setDrawerOpen(false);
    return;
  }
  await createSessionInProject(project);
}
