// 纯 TypeScript 的 RSD 隧道，形状与原生 `VPN.localDevVPN.openRSDTunnel` 的返回值一致。
//
// 原生接口在部分 Scripting 构建里不存在（`VPN` 全局整个缺失），这条路自己把四层拼起来：
//
//   node:net ──TCP──▶ TLS 1.2 PSK ──CDTunnel──▶ IPv6 + TCP ──▶ RSD
//
// 上层（`lib/rsd/device.ts`）只用到 getState / connect / close，
// 所以照着这三个方法实现即可，其余代码不用改。
import { concat, u16be, type Bytes } from "../util"
import { formatIPv6, parseIPv6 } from "./ipv6"
import { TunnelTcpConnection } from "./tcpstack"
import { connectPsk, type TlsConnection } from "./tls12/handshake"
import { trace } from "../debug/trace"

/** 与原生 `VPNRSDTunnel` 对齐的最小形状。 */
export interface BuiltTunnel {
  getState(): Promise<{ state: string, rsdPort?: number, serverAddress?: string }>
  connect(options: { port: number }): Promise<{
    read(max: number): Promise<Bytes | null>
    write(data: Bytes): Promise<void>
    close(): Promise<void>
  }>
  close(): Promise<void>
}

export interface OpenBuiltTunnelOptions {
  /** 设备的回环反射地址，例如 10.7.0.1。 */
  host: string
  /** pair-verify 之后由 createListener 返回的端口。 */
  port: number
  /** 32 字节 PSK，来自 pair-verify。 */
  preSharedKey: Bytes
  timeoutMs?: number
}

/** 这个运行时有没有原生隧道接口。没有就该走 `openBuiltTunnel`。 */
export function hasNativeTunnel(): boolean {
  const vpn: any = (globalThis as any).VPN
  const ds: any = (globalThis as any).DeviceServices
  const native = ds?.openRSDTunnel ?? vpn?.localDevVPN?.openRSDTunnel
  return typeof native === "function"
}

/** CDTunnel 帧：magic(8) + u16 BE 长度 + JSON。 */
function cdtunnelFrame(payload: unknown): Bytes {
  const json = new TextEncoder().encode(JSON.stringify(payload))
  return concat(new TextEncoder().encode("CDTunnel"), u16be(json.length), json)
}

/** 从一条 TLS 连接上等一个完整的 CDTunnel 帧。 */
async function readCdtunnelFrame(tls: TlsConnection, timeoutMs: number): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs
  let buffer: Bytes = new Uint8Array(0)

  for (;;) {
    // 已有足够字节就直接解析。
    if (buffer.length >= 10) {
      const magic = new TextDecoder().decode(buffer.subarray(0, 8))
      if (magic !== "CDTunnel") throw new Error(`CDTunnel: 帧头不对 ${JSON.stringify(magic)}`)
      const length = (buffer[8] << 8) | buffer[9]
      if (buffer.length >= 10 + length) {
        const json = new TextDecoder().decode(buffer.subarray(10, 10 + length))
        return JSON.parse(json) as Record<string, unknown>
      }
    }
    if (Date.now() > deadline) throw new Error("CDTunnel: 等响应超时")

    const chunk = await tls.read()
    if (chunk === null) throw new Error("CDTunnel: 连接在收到响应前关闭")
    buffer = concat(buffer, chunk)
  }
}

/**
 * 打开一条自建隧道。
 *
 * 返回的对象在形状上顶替原生 `VPNRSDTunnel`，上层无需区分两者。
 */
export async function openBuiltTunnel(options: OpenBuiltTunnelOptions): Promise<BuiltTunnel> {
  const log = (message: string) => trace("tunnel", message)
  const timeoutMs = options.timeoutMs ?? 20_000
  const net = require("node:net") as typeof import("node:net")

  // ── 1. 连到设备开的 listener 端口 ────────────────────────────────────────
  const socket = net.createConnection({ host: options.host, port: options.port })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`连接 ${options.host}:${options.port} 超时`)), timeoutMs)
    socket.once("connect", () => { clearTimeout(timer); resolve() })
    socket.once("error", (error: Error) => { clearTimeout(timer); reject(error) })
  })
  log(`TCP 已连 ${options.host}:${options.port}`)

  // ── 2. TLS 1.2 PSK ───────────────────────────────────────────────────────
  // identity 必须是空串：发别的会被设备以 alert 115 (unknown_psk_identity) 拒绝。
  const tls = await connectPsk({
    socket: socket as any,
    psk: options.preSharedKey,
    identity: "",
    timeoutMs,
    log,
  })
  log("TLS 1.2 PSK 握手完成")

  // ── 3. CDTunnel 握手 ─────────────────────────────────────────────────────
  tls.sendApplicationData(cdtunnelFrame({ type: "clientHandshakeRequest", mtu: 16000 }))
  const reply = await readCdtunnelFrame(tls, timeoutMs)

  if (reply.type !== "serverHandshakeResponse") {
    throw new Error(`CDTunnel: 意外的响应类型 ${String(reply.type)}`)
  }

  const clientParameters = reply.clientParameters as { address?: string } | undefined
  const localAddressText = clientParameters?.address
  const serverAddressText = reply.serverAddress
  const serverRsdPort = reply.serverRSDPort

  if (typeof localAddressText !== "string" || typeof serverAddressText !== "string" || typeof serverRsdPort !== "number") {
    throw new Error(`CDTunnel: 响应缺少必要字段 ${JSON.stringify(reply)}`)
  }

  const localAddress = parseIPv6(localAddressText)
  const remoteAddress = parseIPv6(serverAddressText)
  log(`本端 ${formatIPv6(localAddress)}，对端 ${formatIPv6(remoteAddress)}，RSD 端口 ${serverRsdPort}`)

  // ── 4. IPv6 ⇄ TCP 分发 ───────────────────────────────────────────────────
  const connections = new Set<TunnelTcpConnection>()
  let closed = false
  let tlsEnded = false

  const dispatch = (packet: Bytes): void => {
    for (const connection of connections) {
      if (connection.handlePacket(packet)) return
    }
  }

  const pump = async (): Promise<void> => {
    for (;;) {
      if (closed) return
      let chunk: Bytes | null
      try {
        chunk = await tls.read()
      } catch (error) {
        log(`读取失败 ${error instanceof Error ? error.message : String(error)}`)
        tlsEnded = true
        return
      }
      if (chunk === null) {
        log("对端关闭")
        tlsEnded = true
        return
      }
      dispatch(chunk)
    }
  }
  void pump()

  const sendPacket = (packet: Bytes): void => {
    if (closed || tlsEnded) return
    try {
      tls.sendApplicationData(packet)
    } catch (error) {
      log(`发送失败 ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // ── 5. 对外接口 ──────────────────────────────────────────────────────────
  return {
    async getState() {
      return {
        state: closed || tlsEnded ? "closed" : "open",
        rsdPort: serverRsdPort,
        serverAddress: formatIPv6(remoteAddress),
      }
    },

    async connect({ port }: { port: number }) {
      if (closed || tlsEnded) throw new Error("隧道已关闭")

      const connection = new TunnelTcpConnection({
        localAddress,
        remoteAddress,
        remotePort: port,
        send: sendPacket,
        log,
        connectTimeoutMs: timeoutMs,
      })
      connections.add(connection)
      try {
        await connection.connect()
      } catch (error) {
        connections.delete(connection)
        throw error
      }

      return {
        read: (max: number) => connection.read(max),
        write: (data: Bytes) => connection.write(data),
        close: async () => {
          connections.delete(connection)
          await connection.close()
        },
      }
    },

    async close() {
      if (closed) return
      closed = true
      for (const connection of connections) {
        await connection.close().catch(() => undefined)
      }
      connections.clear()
      try { tls.close() } catch { /* 已关闭 */ }
      try { socket.destroy() } catch { /* 已关闭 */ }
      log("已关闭")
    },
  }
}
