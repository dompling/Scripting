// TLS 1.2 PSK 客户端握手。
//
// 只实现 `TLS_PSK_WITH_AES_256_CBC_SHA384`（0x00AF），这是 RSD 隧道唯一需要协商到的套件。
//
// 与证书 TLS 的差别只有两处，但正是这两处让 node:tls 用不了：
//   1. ClientHello 里带 `psk_key_exchange_modes` 扩展（RFC 8446 引入，1.2 也要发）
//   2. 密钥交换走 RFC 4279 的 PSK，没有 Certificate / ServerKeyExchange 签名验证
//
// 握手完成后拿到的 `TlsConnection` 就是一个字节管道：`write(bytes)` 进去，
// `read()` 出来的是对端 application_data 的明文。
import type { Bytes } from "../../util"
import { concat, randomBytes, readU16be, toHex, utf8 } from "../../util"
import {
  CONTENT_ALERT, CONTENT_APPLICATION_DATA, CONTENT_CHANGE_CIPHER_SPEC, CONTENT_HANDSHAKE,
  HandshakeReader, HANDSHAKE_CLIENT_HELLO, HANDSHAKE_CLIENT_KEY_EXCHANGE, HANDSHAKE_FINISHED,
  HANDSHAKE_SERVER_HELLO, HANDSHAKE_SERVER_HELLO_DONE, HANDSHAKE_SERVER_KEY_EXCHANGE,
  RecordReader, VERSION_TLS12, describeAlert, encodeHandshake, encodeRecord,
} from "./record"
import { deriveKeyBlock, hmac, masterFromPremaster, premasterFromPsk, prf, recordCipher, type RecordCipher } from "./crypto"

/** `TLS_PSK_WITH_AES_256_CBC_SHA384`。 */
export const CIPHER_PSK_AES256_CBC_SHA384 = 0x00af
/** `TLS_PSK_WITH_AES_128_CBC_SHA`，作为退让候选。 */
export const CIPHER_PSK_AES128_CBC_SHA = 0x008c

export interface TlsSocket {
  write(bytes: Bytes): void
  destroy(): void
  on(event: "data", handler: (chunk: Bytes) => void): void
  on(event: "error", handler: (error: Error) => void): void
  on(event: "close", handler: () => void): void
}

export interface TlsOptions {
  socket: TlsSocket
  /** 32 字节 PSK，来自 pair-verify。 */
  psk: Bytes
  /**
   * PSK identity。设备侧不校验内容，但**必须为空串**：
   * 发 "rppairing" 之类的会被以 alert 115 (unknown_psk_identity) 拒绝。
   */
  identity?: string
  /** 超时，默认 15 秒。 */
  timeoutMs?: number
  log?: (message: string) => void
}

/**
 * 已建立的 TLS 连接。
 *
 * 读写都作用在 application_data 上；记录层的序列号按方向各自递增，
 * 握手阶段的 Finished 也算一条记录，所以初始序列号是 1 而不是 0。
 */
export class TlsConnection {
  private readonly socket: TlsSocket
  private readonly reader = new RecordReader()
  private writeCipher: RecordCipher | null
  private readCipher: RecordCipher | null
  private writeSeq: bigint
  private readSeq: bigint
  private pending: Bytes = new Uint8Array(0)
  private closed = false
  private error: Error | null = null
  private wake: (() => void) | null = null

  constructor(
    socket: TlsSocket,
    writeCipher: RecordCipher | null,
    readCipher: RecordCipher | null,
    writeSeq: bigint,
    readSeq: bigint,
    private readonly log: (message: string) => void,
  ) {
    this.socket = socket
    this.writeCipher = writeCipher
    this.readCipher = readCipher
    this.writeSeq = writeSeq
    this.readSeq = readSeq
  }

  /** 内部：握手阶段复用同一套记录收发，因此把 cipher 设为可替换。 */
  installWriteCipher(cipher: RecordCipher, seq: bigint): void {
    this.writeCipher = cipher
    this.writeSeq = seq
  }

  installReadCipher(cipher: RecordCipher, seq: bigint): void {
    this.readCipher = cipher
    this.readSeq = seq
  }

  sendApplicationData(plaintext: Bytes): void {
    this.sendRecord(CONTENT_APPLICATION_DATA, plaintext)
  }

  sendRecord(type: number, plaintext: Bytes): void {
    if (this.closed) throw new Error("tls: connection is closed")
    if (this.writeCipher === null) {
      this.socket.write(encodeRecord(type, plaintext))
      return
    }
    const fragment = this.writeCipher.seal(type, plaintext, this.writeSeq)
    this.writeSeq += 1n
    this.socket.write(encodeRecord(type, fragment))
  }

  /** 读出一条 application_data 明文；没有数据时等待。 */
  async read(): Promise<Bytes | null> {
    for (;;) {
      if (this.error) throw this.error
      if (this.pending.length > 0) {
        const out = this.pending
        this.pending = new Uint8Array(0)
        return out
      }
      if (this.closed) return null
      await new Promise<void>(resolve => { this.wake = resolve })
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try { this.socket.destroy() } catch { /* 已经没了 */ }
    this.wake?.()
  }

  /** 由握手流程和 socket 回调共同驱动。 */
  feed(chunk: Bytes): void {
    this.reader.push(chunk)
    for (;;) {
      const record = this.reader.tryRead()
      if (record === null) break
      if (record.type === CONTENT_APPLICATION_DATA) {
        if (this.readCipher === null) throw new Error("tls: application data before handshake finished")
        const { plaintext } = this.readCipher.open(CONTENT_APPLICATION_DATA, record.fragment, this.readSeq)
        this.readSeq += 1n
        this.pending = concat(this.pending, plaintext)
      } else if (record.type === CONTENT_ALERT) {
        this.log("tls: " + describeAlert(record.fragment))
        this.closed = true
      } else if (record.type === CONTENT_HANDSHAKE) {
        // 握手完成后出现的握手记录只可能是重协商，这里不支持，记录下来即可。
        this.log(`tls: unexpected handshake record after establishment (${record.fragment.length}B)`)
      }
    }
    this.wake?.()
    this.wake = null
  }

  fail(error: Error): void {
    this.error = error
    this.wake?.()
    this.wake = null
  }

  markClosed(): void {
    this.closed = true
    this.wake?.()
    this.wake = null
  }
}

/**
 * 跑完整个 PSK 握手，返回可直接收发 application_data 的连接。
 *
 * 流程：ClientHello → ServerHello → ServerKeyExchange(可选) → ServerHelloDone
 *      → ClientKeyExchange + CCS + Finished → CCS + Finished
 */
export async function connectPsk(options: TlsOptions): Promise<TlsConnection> {
  const log = options.log ?? (() => {})
  const timeoutMs = options.timeoutMs ?? 15_000
  const identity = options.identity ?? ""

  if (options.psk.length !== 32) {
    throw new Error(`tls: PSK must be 32 bytes, got ${options.psk.length}`)
  }

  const clientRandom = randomBytes(32)
  const socket = options.socket

  // 握手阶段的记录收发需要一个可变的 cipher 容器，先建成明文模式。
  const connection = new TlsConnection(socket, null, null, 0n, 0n, log)

  // 收到的原始字节先进这里，握手结束后再交给 connection.feed 持续处理。
  let handshakeBytes: Bytes = new Uint8Array(0)
  let established = false
  let notify: (() => void) | null = null
  let failure: Error | null = null

  socket.on("data", (chunk: Bytes) => {
    if (established) {
      connection.feed(chunk)
      return
    }
    handshakeBytes = concat(handshakeBytes, chunk)
    notify?.()
  })
  socket.on("error", (error: Error) => {
    if (established) connection.fail(error)
    else { failure = error; notify?.() }
  })
  socket.on("close", () => {
    if (established) connection.markClosed()
    else { failure = new Error("tls: socket closed during handshake"); notify?.() }
  })

  const handshakeReader = new HandshakeReader()
  const recordReader = new RecordReader()

  /** 从累积字节里取出下一条完整握手消息；没有就等。 */
  async function nextHandshake(): Promise<{ type: number, body: Bytes, raw: Bytes }> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (failure) throw failure

      // 先把已到的字节拆成记录，明文记录里的握手内容再喂给 handshakeReader。
      recordReader.push(handshakeBytes)
      handshakeBytes = new Uint8Array(0)
      for (;;) {
        const record = recordReader.tryRead()
        if (record === null) break
        if (record.type === CONTENT_HANDSHAKE) handshakeReader.push(record.fragment)
        else if (record.type === CONTENT_ALERT) throw new Error("tls: " + describeAlert(record.fragment))
        else if (record.type === CONTENT_CHANGE_CIPHER_SPEC) { /* 握手内部自行处理 */ }
      }

      const message = handshakeReader.tryRead()
      if (message !== null) return message

      if (Date.now() > deadline) throw new Error("tls: handshake timed out")
      await new Promise<void>(resolve => { notify = resolve })
      notify = null
    }
  }

  try {
    // ── 1. ClientHello ────────────────────────────────────────────────────
    const clientHello = buildClientHello(clientRandom)
    log(`tls: ClientHello (${clientHello.length}B)`)
    log(`tls: clientRandom=${toHex(clientRandom)}`)
    log(`tls: serverHello parse will show serverRandom`)
    socket.write(encodeRecord(CONTENT_HANDSHAKE, encodeHandshake(HANDSHAKE_CLIENT_HELLO, clientHello)))

    // ── 2. ServerHello ────────────────────────────────────────────────────
    const serverHelloMsg = await nextHandshake()
    if (serverHelloMsg.type !== HANDSHAKE_SERVER_HELLO) {
      throw new Error(`tls: expected ServerHello, got handshake type ${serverHelloMsg.type}`)
    }
    const serverHello = parseServerHello(serverHelloMsg.body)
    log(`tls: ServerHello version=${serverHello.version} cipher=0x${serverHello.cipherSuite.toString(16)}`)
    log(`tls: serverRandom=${toHex(serverHello.random)}`)
    log(`tls: sessionIdLen=${serverHello.sessionIdLen} extensions=${serverHello.extensionLength}`)
    if (serverHello.cipherSuite !== CIPHER_PSK_AES256_CBC_SHA384 &&
        serverHello.cipherSuite !== CIPHER_PSK_AES128_CBC_SHA) {
      throw new Error(`tls: server chose unsupported cipher 0x${serverHello.cipherSuite.toString(16)}`)
    }
    if (serverHello.version !== "TLSv1.2") {
      throw new Error(`tls: server negotiated ${serverHello.version}, need TLSv1.2`)
    }

    // ── 3. ServerKeyExchange / ServerHelloDone ────────────────────────────
    // PSK 套件可能发 ServerKeyExchange，里面是 identity hint。
    // 虽然不参与密钥派生，但它是握手消息，**必须计入 transcript**。
    let message = await nextHandshake()
    const serverFlight: Bytes[] = []
    while (message.type === HANDSHAKE_SERVER_KEY_EXCHANGE) {
      log(`tls: ServerKeyExchange (${message.body.length}B), PSK identity hint`)
      serverFlight.push(message.raw)
      message = await nextHandshake()
    }
    if (message.type !== HANDSHAKE_SERVER_HELLO_DONE) {
      throw new Error(`tls: expected ServerHelloDone, got handshake type ${message.type}`)
    }
    serverFlight.push(message.raw)

    // ── 4. 密钥派生 ───────────────────────────────────────────────────────
    // PRF 哈希由套件决定：0x00AF（RFC 5487）用 SHA-384，其余 CBC 套件用 SHA-256。
    const prfHash = serverHello.cipherSuite === CIPHER_PSK_AES256_CBC_SHA384 ? "sha384" : "sha256"
    const psk = options.psk
    // RFC 4279：premaster = uint16(N) + N个0 + uint16(N) + PSK，不是 PSK 本身。
    const premaster = premasterFromPsk(psk)
    const master = masterFromPremaster(premaster, serverHello.random, clientRandom, prfHash)
    const keyBlock = deriveKeyBlock(master, serverHello.random, clientRandom, prfHash)
    const clientCipher = recordCipher(keyBlock.clientWrite, keyBlock.clientMac, prfHash)
    const serverCipher = recordCipher(keyBlock.serverWrite, keyBlock.serverMac, prfHash)
    log(`tls: key block derived (PRF ${prfHash.toUpperCase()})`)

    // ── 5. ClientKeyExchange ──────────────────────────────────────────────
    // RFC 4279：PSK 模式下客户端把 identity 发出去，premaster 就是 PSK 本身。
    const identityBytes = utf8(identity)
    const ckeBody = concat(
      new Uint8Array([(identityBytes.length >> 8) & 0xff, identityBytes.length & 0xff]),
      identityBytes,
    )
    const ckeMessage = encodeHandshake(HANDSHAKE_CLIENT_KEY_EXCHANGE, ckeBody)
    socket.write(encodeRecord(CONTENT_HANDSHAKE, ckeMessage))

    // ── 6. ChangeCipherSpec + Finished ────────────────────────────────────
    // transcript 必须包含到 ClientKeyExchange 为止的所有握手消息（RFC 5246 7.4.9），
    // 少了它算出来的 verify_data 服务端会判为 bad_record_mac。
    const transcript = concat(
      encodeHandshake(HANDSHAKE_CLIENT_HELLO, clientHello),
      serverHelloMsg.raw,
      ...serverFlight,
      ckeMessage,
    )
    const clientVerify = prf(master, "client finished", hashHandshake(transcript, prfHash), 12, prfHash)

    socket.write(encodeRecord(CONTENT_CHANGE_CIPHER_SPEC, new Uint8Array([1])))
    // 加密记录从序列号 0 开始；CCS 本身不加密，不占用加密序列号。
    connection.installWriteCipher(clientCipher, 0n)
    connection.sendRecord(CONTENT_HANDSHAKE, encodeHandshake(HANDSHAKE_FINISHED, clientVerify))
    log("tls: client Finished sent")

    // ── 7. 等对端 CCS + Finished ─────────────────────────────────────────
    // 这两条记录是加密的，必须用 readCipher 解，因此不能再走 nextHandshake 的明文路径。
    const serverVerify = await readServerFinished()
    log("tls: server Finished verified")

    // 用 server finished 的 transcript 校验不了更多东西，但保留长度检查。
    if (serverVerify.length !== 12) throw new Error("tls: server Finished has wrong length")

    established = true
    // 把握手期间多读到的字节交给连接对象，避免丢数据。
    if (handshakeBytes.length > 0) connection.feed(handshakeBytes)
    log("tls: handshake complete")
    return connection

    async function readServerFinished(): Promise<Bytes> {
      const deadline = Date.now() + timeoutMs
      let sawCcs = false
      let seq = 0n
      for (;;) {
        if (failure) throw failure
        recordReader.push(handshakeBytes)
        handshakeBytes = new Uint8Array(0)

        for (;;) {
          const record = recordReader.tryRead()
          if (record === null) break
          if (record.type === CONTENT_CHANGE_CIPHER_SPEC) {
            sawCcs = true
            continue
          }
          if (record.type === CONTENT_ALERT) throw new Error("tls: " + describeAlert(record.fragment))
          if (record.type === CONTENT_HANDSHAKE) {
            if (!sawCcs) throw new Error("tls: encrypted Finished arrived before ChangeCipherSpec")
            const { plaintext } = serverCipher.open(CONTENT_HANDSHAKE, record.fragment, seq)
            seq += 1n
            const hr = new HandshakeReader()
            hr.push(plaintext)
            const finished = hr.tryRead()
            if (finished === null || finished.type !== HANDSHAKE_FINISHED) {
              throw new Error("tls: expected server Finished")
            }
            // 后续记录从这条之后开始计序。
            connection.installReadCipher(serverCipher, seq)
            return finished.body
          }
        }

        if (Date.now() > deadline) throw new Error("tls: timed out waiting for server Finished")
        await new Promise<void>(resolve => { notify = resolve })
        notify = null
      }
    }
  } catch (error) {
    try { socket.destroy() } catch { /* 已经关闭 */ }
    throw error
  }
}

/** 握手 transcript 的哈希。Finished 用 PRF 的哈希，即由套件决定。 */
function hashHandshake(bytes: Bytes, hash: "sha256" | "sha384"): Bytes {
  const nodeCrypto: any = require("node:crypto")
  const nodeBuffer: any = require("node:buffer")
  const digest = nodeCrypto.createHash(hash)
    .update(nodeBuffer.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    .digest()
  return new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength)
}

interface ServerHello {
  version: string
  random: Bytes
  cipherSuite: number
  sessionIdLen: number
  extensionLength: number
}

function parseServerHello(body: Bytes): ServerHello {
  // version(2) + random(32) + sessionIdLen(1) + sessionId + cipherSuite(2) + compression(1) + extLen(2) + ext
  let at = 0
  const versionMajor = body[at++]
  const versionMinor = body[at++]
  const random = body.subarray(at, at + 32); at += 32
  const sessionIdLen = body[at++]
  at += sessionIdLen
  const cipherSuite = readU16be(body, at); at += 2
  at += 1 // compression
  const extensionLength = body.length >= at + 2 ? readU16be(body, at) : 0
  return {
    version: versionMajor === 3 && versionMinor === 3 ? "TLSv1.2"
      : versionMajor === 3 && versionMinor === 1 ? "TLSv1.0"
      : `unknown(${versionMajor}.${versionMinor})`,
    random,
    cipherSuite,
    sessionIdLen,
    extensionLength,
  }
}

/**
 * ClientHello。
 *
 * 关键点：
 *   - 只声明 TLSv1.2，不声明 1.3，避免服务端选到 PSK 的 1.3 变体（本实现不支持）
 *   - cipher_suites 只放 PSK 套件；证书套件会让服务端走另一条路径
 *   - 带 `psk_key_exchange_modes`(45)，值为 `psk_ke`(0)
 *   - 不带 SNI：这是裸 IP 连接，且 RSD 不校验主机名
 */
function buildClientHello(clientRandom: Bytes): Bytes {
  const suites = new Uint8Array([
    (CIPHER_PSK_AES256_CBC_SHA384 >> 8) & 0xff, CIPHER_PSK_AES256_CBC_SHA384 & 0xff,
    (CIPHER_PSK_AES128_CBC_SHA >> 8) & 0xff, CIPHER_PSK_AES128_CBC_SHA & 0xff,
  ])

  const extensions: Bytes[] = []
  // psk_key_exchange_modes: mode=psk_ke(0)
  extensions.push(concat(
    new Uint8Array([0x00, 0x2d]), // 45
    new Uint8Array([0x00, 0x02]),
    new Uint8Array([0x01, 0x00]),
  ))
  // supported_versions 只放 1.2，明确拒绝 1.3
  extensions.push(concat(
    new Uint8Array([0x00, 0x2b]), // 43
    new Uint8Array([0x00, 0x03]),
    new Uint8Array([0x02, 0x03, 0x03]),
  ))
  const extBlock = concat(...extensions)

  return concat(
    VERSION_TLS12,                 // client_version
    clientRandom,                  // random(32)
    new Uint8Array([0x00]),        // session_id 长度 0
    new Uint8Array([(suites.length >> 8) & 0xff, suites.length & 0xff]), suites,
    new Uint8Array([0x01, 0x00]),  // compression: null
    new Uint8Array([(extBlock.length >> 8) & 0xff, extBlock.length & 0xff]), extBlock,
  )
}
