// 压缩模拟器扩展（验证工具，不进产品代码，不装进正式代理目录）。
//
// 用途：不调模型地复现"压缩进行中"——刷新后进行行是否恢复、电脑/手机两档的进行行与进度文字
// 长什么样、引擎死亡后名单是否清掉。压缩界面的问题反复出现过，每次靠真实压缩赌时长不可靠。
//
// 原理：引擎传给扩展的上下文带三个正式接口（senpi types.d.ts 的 ExtensionContext）：
//   beginCompaction({reason}) → AbortSignal
//   updateCompaction({reason, signal, delta? | text?})
//   endCompaction({reason, signal, aborted?, errorMessage?})
// 发出的 compaction_start / compaction_progress / compaction_end 帧与真实压缩同形态、走同一
// 条事件通道，信封身份真实（会话文件路径、路由句柄、durable 会话 id 都由引擎自己带）。
//
// 用法：
//   1. 把本文件放进隔离实例代理目录的 extensions/ 下（例如 /tmp/<dir>/agent/extensions/），
//      不要放进 ~/.omo/agent/extensions/。
//   2. 起隔离实例（独立的数据、会话、配置目录），登记项目后用定位接口让引擎绑定会话：
//        POST /api/sessions/<id>/navigate {"entryId":"<leafId>","intent":"select"}
//      引擎打开会话时加载本扩展，开始轮询 <agentDir>/compaction-sim/。
//   3. 触发：
//        echo '{"reason":"overflow"}' > <agentDir>/compaction-sim/start        溢出类（无进度帧）
//        echo '{"reason":"extension","progress":true}' > …/start               扩展类（每 600ms 一条进度帧）
//        reason 也可以是 threshold / pre_prompt / manual
//        touch <agentDir>/compaction-sim/stop                                  结束（按中止结束）
//      start、stop 文件读到即删；痕迹写同目录 sim.log。
//   4. 引擎每会话一个进程，同一触发目录会被所有已启动的引擎各自响应——验证时只开一个会话。
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

export default function compactionSim(pi) {
  pi.on("session_start", (_event, ctx) => {
    const dir = join(ctx.agentDir, "compaction-sim");
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      // 目录已存在
    }
    const log = (message) => {
      try {
        appendFileSync(join(dir, "sim.log"), `${new Date().toISOString()} pid=${process.pid} ${message}\n`);
      } catch {
        // 日志写不进去不影响模拟
      }
    };
    const startFile = join(dir, "start");
    const stopFile = join(dir, "stop");
    let running = null;

    log("watching");
    const timer = setInterval(() => {
      try {
        if (running === null && existsSync(startFile)) {
          const spec = JSON.parse(readFileSync(startFile, "utf8") || "{}");
          rmSync(startFile, { force: true });
          const reason = typeof spec.reason === "string" ? spec.reason : "overflow";
          const signal = ctx.beginCompaction?.({ reason });
          if (!signal) {
            log(`begin failed reason=${reason} no-signal`);
            return;
          }
          running = { signal, reason, tick: null };
          log(`begin reason=${reason} progress=${Boolean(spec.progress)}`);
          if (spec.progress) {
            let n = 0;
            running.tick = setInterval(() => {
              n += 1;
              ctx.updateCompaction?.({ reason, signal, delta: `正在归纳第 ${n} 段对话，保留关键结论与文件路径…\n` });
            }, 600);
            running.tick.unref?.();
          }
        }
        if (running !== null && existsSync(stopFile)) {
          rmSync(stopFile, { force: true });
          const { signal, reason, tick } = running;
          running = null;
          if (tick) clearInterval(tick);
          ctx.endCompaction?.({ reason, signal, aborted: true });
          log(`end reason=${reason}`);
        }
      } catch (error) {
        log(`error ${error instanceof Error ? error.message : String(error)}`);
      }
    }, 250);
    timer.unref?.();
    // 引擎在会话关闭时会检查扩展遗留的句柄：定时器必须在这里收掉
    pi.on("session_shutdown", () => {
      clearInterval(timer);
      if (running?.tick) clearInterval(running.tick);
      running = null;
    });
  });
}
