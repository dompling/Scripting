// 临时诊断追踪：把隧道建立过程逐步写进 Documents 下的日志文件。
//
// 为什么用同步追加：
//   - 隧道失败往往伴随超时或进程被回收，异步写可能永远落不了盘；
//   - 追加写不打断 socket 时序，不会像 await 那样插入额外事件循环轮次。
//
// 为什么写 Documents：App 运行时和 scripting-ts 的 Storage 作用域不同，
// 但 Documents 是同一个容器，落在这里才能跨上下文读回。
const FILE_NAME = "RefreshSideStore-debug.log"
const MAX_BYTES = 512 * 1024

let enabled = true
let written = 0

function logPath(): string {
  const fm: any = (globalThis as any).FileManager
  return fm.documentsDirectory + FILE_NAME
}

/** 关掉追踪，不删除已有日志。 */
export function traceEnabled(value: boolean): void {
  enabled = value
}

/** 清空日志，用于让一次运行只留一份干净记录。 */
export function traceReset(): void {
  written = 0
  try {
    const fm: any = (globalThis as any).FileManager
    if (fm?.writeAsStringSync) fm.writeAsStringSync(logPath(), "")
  } catch { /* 追踪失败绝不能影响主流程 */ }
}

/** 追加一行。任何异常都被吞掉：诊断不能成为新的故障源。 */
export function trace(scope: string, message: string): void {
  if (!enabled || written > MAX_BYTES) return
  try {
    const fm: any = (globalThis as any).FileManager
    if (!fm?.appendTextSync) return
    const line = `${new Date().toISOString()} [${scope}] ${message}\n`
    fm.appendTextSync(logPath(), line)
    written += line.length
  } catch { /* 同上 */ }
}

/** 记录一次运行的身份：哪个脚本、什么上下文、有没有 VPN 接口。 */
export function traceBoot(extra: Record<string, unknown> = {}): void {
  const ctx = (globalThis as any).__jsc__?.scriptContext
  const ds = (globalThis as any).DeviceServices
  const lines = [
    `context=${ctx?.name ?? "?"}`,
    `script=${(globalThis as any).Script?.name ?? "?"}`,
    `invocation=${(globalThis as any).Script?.invocation?.source ?? "?"}`,
    `app=${(globalThis as any).Device?.appVersion ?? "?"}`,
    `VPN=${typeof (globalThis as any).VPN}`,
    `DeviceServices=${typeof ds}${ds && typeof ds === "object" ? `(${Object.keys(ds).join(",")})` : ""}`,
    ...Object.entries(extra).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`),
  ]
  trace("boot", lines.join(" "))
}
