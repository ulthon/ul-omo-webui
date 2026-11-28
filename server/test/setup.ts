/**
 * vitest 全局 setup：就绪试写门禁（docs08-2026-10-23-24-batch 任务 7）默认关。
 * 存量套件因此与 main 行为完全一致（门禁的开关语义由 process-manager.test.ts
 * 显式驱动）；也避免存量用例的 fake 引擎在默认 agentDir 下触发探针写盘。
 */
process.env.SENPI_ENGINE_PROBE_GATE = "0"

/**
 * 测试进程不往正式日志文件落盘（2026-11-28）：源码形态下 DATA_DIR 解析到 server/data，
 * 默认 logger 单例与运行中的服务写同一个按天日志文件——测试跑一次就往里注入成批假数据
 * （[compact]/[engine]/5xx 等，fake timers 还会把时间戳写到未来），排障时与真实流量
 * 混在一起无法区分。setupFiles 先于测试文件求值，config.ts 读开关时已生效；stderr 与
 * 环形缓冲照常，各测试自建的 ObsLogger 不受影响。
 */
process.env.UL_OMO_WEBUI_LOG_FILE = "0"
