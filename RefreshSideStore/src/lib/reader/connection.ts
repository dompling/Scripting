// Shared by scans and diagnostics: a refused default port is not proof that the tunnel is down.
import { PairStore } from "../rpp/pairstore"
import { validateAuthTag } from "../rpp/siphash"
import { fromUtf8 } from "../util/bytes"
import { openDeviceLink, PostVerifyTunnelError, type DeviceLink } from "../rsd/device"
import { probeTcp } from "../rsd/probe"
import { trace } from "../debug/trace"

export type ConnectionLog = (message: string) => void
export interface ReaderConnection { link: DeviceLink; host: string; port: number }
const SCAN_START = 49152
const SCAN_END = 51200
const SCAN_BATCH = 16
const SCAN_BATCH_DELAY_MS = 50
const MAX_FAKE_OPEN_SCAN = 24
const MAX_OPEN_HANDSHAKES = 12
const MAX_CONSECUTIVE_PEER_CLOSED = 5

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isIpv4(raw: string): boolean {
  const parts = raw.split(".")
  return parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)
}

function isLoopbackAddr(raw: string): boolean {
  return raw === "::1" || raw.startsWith("127.") || raw === "0.0.0.0"
}

export function reflectedIPv4(raw: string): string {
  const host = raw.trim()
  const parts = host.split(".")
  const normalized = parts.map(Number).join(".")
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255) ||
      Number(parts[0]) === 127 || normalized === "0.0.0.0") {
    throw new Error("设备反射 IP 必须是有效的数字 IPv4 地址（例如 10.7.0.1），不能使用本机回环地址。")
  }
  return normalized
}

function validPort(port: number): boolean { return Number.isInteger(port) && port > 0 && port <= 65535 }

interface BonjourCandidate {
  port: number
  addresses: string[]
  loopbackOnly: boolean
}

/** browse reports service identities; only resolve provides ports/TXT records. */
async function bonjourDiscover(deviceIrk: Uint8Array | null, log: ConnectionLog): Promise<BonjourCandidate[]> {
  const api = (globalThis as any).Bonjour
  if (!api?.browse || !api?.resolve) { log("Bonjour 不可用，使用端口扫描"); return [] }
  const found = new Map<number, BonjourCandidate>()
  const resolving = new Set<string>()
  let browser: any = null
  let ended = false
  let finish = () => {}
  const complete = new Promise<void>(resolve => { finish = resolve })
  const timer = setTimeout(finish, 4000)
  try {
    browser = api.browse({
      type: "_remotepairing._tcp", includePeerToPeer: true,
      onFound: (service: { name: string }) => {
        if (ended || resolving.has(service.name) || resolving.size >= 16) return
        resolving.add(service.name)
        void api.resolve(service, { timeout: 2500, includePeerToPeer: true }).then((result: any) => {
          if (ended || !validPort(result.port)) return
          const txt = result.txtRecord ?? {}
          const text = (value: unknown) => typeof value === "string" ? value : value instanceof Uint8Array ? fromUtf8(value) : ""
          const tag = text(txt.authTag).trim()
          let irkMatched = false
          if (tag && deviceIrk) {
            try {
              if (!validateAuthTag(deviceIrk, text(txt.identifier) || service.name, tag)) {
                log("跳过身份不匹配的 Bonjour 配对服务")
                return
              }
              irkMatched = true
            } catch { return }
          }
          const rawAddresses: string[] = Array.isArray(result.addresses)
            ? result.addresses.map((item: any) => typeof item?.address === "string" ? item.address : "").filter(Boolean)
            : []
          const ipv4Targets = Array.from(new Set(
            rawAddresses.filter(addr => !addr.includes("%") && isIpv4(addr) && !isLoopbackAddr(addr)),
          ))
          const loopbackOnly = rawAddresses.length > 0 && rawAddresses.every(addr => isLoopbackAddr(addr.split("%")[0]))
          found.set(result.port, { port: result.port, addresses: ipv4Targets, loopbackOnly })
          log(`Bonjour 解析到配对端口：${result.port}${ipv4Targets.length ? `（地址：${ipv4Targets.join(", ")}）` : ""}`)
          if (loopbackOnly) {
            log(`提示：Bonjour 公告仅绑定回环（${rawAddresses.join(", ")}），若反射失败请开关一次飞行模式或 Wi-Fi`)
          }
          // Paired IRK verified: no need to wait out the full discovery window.
          if (irkMatched) finish()
        }).catch(() => {})
      },
      onError: () => finish(),
    })
    await complete
  } catch (error) {
    log(`Bonjour 发现失败，继续扫描：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    ended = true
    clearTimeout(timer)
    try { browser?.stop() } catch {}
  }
  return Array.from(found.values())
}

/** External VPN owns the route. Enabling LocalDevVPN must not start/replace that VPN. */
export async function prepareReaderVPN(log: ConnectionLog): Promise<void> {
  const api = (globalThis as any).VPN?.localDevVPN
  if (!api?.getState) { log("无法读取 LocalDevVPN 状态，继续验证实际连接"); return }
  try {
    const state = await api.getState()
    log(`LocalDevVPN：${state.effectiveStatus ?? "未知"}；Scripting VPN：${state.vpnStatus ?? "未知"}`)
    if (!state.enabled) {
      await api.setEnabled(true, { expectedState: state.expectedState })
      log("已启用 LocalDevVPN 功能开关（保留当前 VPN 路由）")
    }
  } catch (error) {
    // A concurrent VPN configuration change must not block an otherwise usable proxy route.
    log(`LocalDevVPN 状态检查未完成，继续验证实际连接：${error instanceof Error ? error.message : String(error)}`)
  }
}

function isPeerClosedError(message: string): boolean {
  return message.includes("the peer closed the connection") || message.includes("ECONNRESET") || message.includes("EPIPE")
}

export async function connectReader(host: string, preferredPort: number, log: ConnectionLog = () => {}): Promise<ReaderConnection> {
  const address = reflectedIPv4(host)
  trace("connect", `enter host=${host}->${address} preferredPort=${preferredPort}`)
  const pair = new PairStore()
  const hasIrk = pair.hasDeviceIrk()
  trace("connect", `hasDeviceIrk=${hasIrk}`)
  if (!hasIrk) {
    trace("connect", "ABORT: 无配对记录，未发出任何网络请求")
    throw new Error("没有 RPP 配对记录。请先完成设备配对，或从文件/剪贴板导入已有配对记录。")
  }
  await prepareReaderVPN(log)
  trace("connect", "prepareReaderVPN done")
  const tried = new Set<string>()
  const failures: string[] = []
  const codes = new Map<string, number>()
  let reachable = 0

  async function attempt(targetHost: string, port: number, probe = true): Promise<{ connection: ReaderConnection | null; peerClosed: boolean }> {
    const key = `${targetHost}:${port}`
    if (tried.has(key)) return { connection: null, peerClosed: false }
    tried.add(key)
    if (probe) {
      const result = await probeTcp(targetHost, port, 1200)
      trace("probe", `${targetHost}:${port} open=${result.open} code=${result.code ?? "-"}`)
      if (!result.open) {
        const code = result.code ?? "UNKNOWN"
        codes.set(code, (codes.get(code) ?? 0) + 1)
        log(`${targetHost}:${port} 不可达（${code}）`)
        return { connection: null, peerClosed: false }
      }
    }
    reachable++
    log(`${targetHost}:${port} 可连接，校验配对记录并建立 RSD 隧道…`)
    trace("attempt", `openDeviceLink start ${targetHost}:${port}`)
    try {
      const link = await openDeviceLink({ address: targetHost, remotedPort: port, stepTimeoutMs: 11000, onStep: log })
      trace("attempt", `openDeviceLink OK services=${link.handshake.services.size}`)
      log(`RSD 连接成功：${link.handshake.services.size} 项服务`)
      return { connection: { link, host: targetHost, port }, peerClosed: false }
    } catch (error) {
      trace("attempt", `openDeviceLink FAIL ${error instanceof Error ? error.name + ": " + error.message : String(error)}`)
      if ((typeof PostVerifyTunnelError === "function" && error instanceof PostVerifyTunnelError) ||
          (error instanceof Error && error.name === "PostVerifyTunnelError")) {
        log(`端口 ${port} 已通过 pair-verify，但建立 RSD 隧道失败：${error.message}`)
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      failures.push(`${targetHost}:${port}: ${message}`)
      log(`端口 ${port} 握手失败：${message}`)
      return { connection: null, peerClosed: isPeerClosedError(message) }
    }
  }

  const quick = Array.from(new Set([preferredPort, 62554, 49152].filter(validPort)))
  log(`快速候选端口：${quick.join(", ")}`)
  for (const port of quick) {
    const result = await attempt(address, port)
    if (result.connection) return result.connection
  }

  log("快速端口不可用，正在解析 Bonjour 配对服务…")
  const discovered = await bonjourDiscover(pair.load()?.deviceAltIrk ?? null, log)
  for (const item of discovered) {
    const hosts = [address, ...item.addresses.filter(addr => addr !== address)]
    for (const targetHost of hosts) {
      const result = await attempt(targetHost, item.port)
      if (result.connection) return result.connection
    }
  }

  log(`候选端口未连接，限速扫描 ${address}:${SCAN_START}–${SCAN_END}…`)
  const open: number[] = []
  let abortedByFakeOpen = false
  for (let base = SCAN_START; base <= SCAN_END; base += SCAN_BATCH) {
    const batch: Promise<void>[] = []
    for (let port = base; port < base + SCAN_BATCH && port <= SCAN_END; port++) {
      if (tried.has(`${address}:${port}`)) continue
      batch.push(probeTcp(address, port, 250).then(result => {
        if (result.open) open.push(port)
        else {
          tried.add(`${address}:${port}`)
          const code = result.code ?? "UNKNOWN"
          codes.set(code, (codes.get(code) ?? 0) + 1)
        }
      }))
    }
    await Promise.all(batch)
    if (open.length >= MAX_FAKE_OPEN_SCAN) {
      abortedByFakeOpen = true
      log(`检测到 ${open.length} 个端口“可连接”（代理 VIF 会应答任意端口），端口扫描在回环下无意义，中止`)
      break
    }
    if ((base - SCAN_START) % (SCAN_BATCH * 16) === 0) {
      log(`端口扫描进度：${Math.min(base + SCAN_BATCH - 1, SCAN_END) - SCAN_START + 1}/${SCAN_END - SCAN_START + 1}`)
    }
    if (base + SCAN_BATCH <= SCAN_END) await sleep(SCAN_BATCH_DELAY_MS)
  }

  if (abortedByFakeOpen) {
    throw new Error(
      `对 ${address} 扫描时出现大量连续“可连接”端口（已中止，避免无意义地扫完整个区间）。\n` +
      "回环环境下这是预期现象：代理的虚拟网卡会对任何端口先应 TCP 握手，\n" +
      "所以「能连上」并不等于「那里真的有服务」，端口扫描本身在这里就没什么意义。\n" +
      "配对端口不用扫：RemotePairing 的端口能从 Bonjour 发现，或者直接走 49152。\n" +
      "如果确实要手动找：重启一次 Surge 让虚拟网卡重读配置，然后再试。",
    )
  }

  log(`扫描完成，发现开放端口：${open.join(", ") || "无"}`)
  const candidates = open.sort((a, b) => a - b).slice(0, MAX_OPEN_HANDSHAKES)
  let consecutiveClosed = 0
  for (const port of candidates) {
    const result = await attempt(address, port, false)
    if (result.connection) return result.connection
    consecutiveClosed = result.peerClosed ? consecutiveClosed + 1 : 0
    if (consecutiveClosed >= MAX_CONSECUTIVE_PEER_CLOSED) {
      throw new Error(
        `连续 ${consecutiveClosed} 个开放端口在 pair-verify 阶段被瞬间断开（the peer closed the connection），已中止。\n` +
        `通常是因为代理对 ${address} 完成了 TCP 假握手但实际回环未通或被限流。\n` +
        "建议重启一次 Surge、确认 10.7.0.1 回环模块已开启，并开关一次 Wi-Fi 或飞行模式后重试。",
      )
    }
  }

  const summary = Array.from(codes, ([code, count]) => `${code} × ${count}`).join("；")
  const advice = reachable > 0
    ? "端口可达，但配对或 RSD 握手失败。请核对配对记录是否属于这台设备；系统更新后可能需要重新配对。"
    : "未发现可用配对端口。请检查 VPN/Surge 的反射 IP、隧道状态和开发者模式；切换网络后可重新检测。"
  throw new Error(`未能建立只读 RSD 会话。已扫描 ${address}:${SCAN_START}–${SCAN_END}。\n${advice}\n${summary}\n${failures.slice(-3).join("；").slice(0, 1200)}`)
}
