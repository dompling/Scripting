// TLS 1.2 记录层：5 字节头 + 内容，以及握手消息的编解码。
//
// 记录类型只有四种需要关心：
//   20 change_cipher_spec
//   21 alert
//   22 handshake
//   23 application_data
//
// 握手阶段的消息会跨记录边界，也可能一条记录里塞多条消息，所以读取按「累积字节流再切分」处理。
import type { Bytes } from "../../util"
import { concat, readU16be, u16be } from "../../util"

export const CONTENT_CHANGE_CIPHER_SPEC = 20
export const CONTENT_ALERT = 21
export const CONTENT_HANDSHAKE = 22
export const CONTENT_APPLICATION_DATA = 23

export const VERSION_TLS12 = new Uint8Array([0x03, 0x03])

/** u24 写入。`util` 里没有，且只有 TLS 握手长度用得到。 */
export function u24be(value: number): Bytes {
  return new Uint8Array([(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff])
}

export const HANDSHAKE_CLIENT_HELLO = 1
export const HANDSHAKE_SERVER_HELLO = 2
export const HANDSHAKE_SERVER_KEY_EXCHANGE = 12
export const HANDSHAKE_SERVER_HELLO_DONE = 14
export const HANDSHAKE_CLIENT_KEY_EXCHANGE = 16
export const HANDSHAKE_FINISHED = 20

export interface TlsRecord {
  type: number
  version: Bytes
  fragment: Bytes
}

/** `type(1) + version(2) + length(2) + fragment`。 */
export function encodeRecord(type: number, fragment: Bytes, version: Bytes = VERSION_TLS12): Bytes {
  if (fragment.length > 16384 + 2048) throw new Error(`tls: record too large (${fragment.length})`)
  return concat(new Uint8Array([type]), version,
    u16be(fragment.length), fragment)
}

/** 握手消息：`type(1) + u24 length + body`。 */
export function encodeHandshake(type: number, body: Bytes): Bytes {
  return concat(new Uint8Array([type]), u24be(body.length), body)
}

/** 把 TCP 收到的碎片拼成完整记录。 */
export class RecordReader {
  private buffer: Bytes = new Uint8Array(0)

  push(chunk: Bytes): void {
    this.buffer = concat(this.buffer, chunk)
  }

  get buffered(): number {
    return this.buffer.length
  }

  /** 取出一条完整记录，不足时返回 null。 */
  tryRead(): TlsRecord | null {
    if (this.buffer.length < 5) return null
    const type = this.buffer[0]
    const version = this.buffer.subarray(1, 3)
    const length = readU16be(this.buffer, 3)
    if (this.buffer.length < 5 + length) return null
    const fragment = this.buffer.subarray(5, 5 + length)
    this.buffer = this.buffer.subarray(5 + length)
    return { type, version, fragment }
  }
}

/** 累积握手字节流，按 `type + u24 length` 切出完整消息。 */
export class HandshakeReader {
  private buffer: Bytes = new Uint8Array(0)

  push(bytes: Bytes): void {
    this.buffer = concat(this.buffer, bytes)
  }

  tryRead(): { type: number, body: Bytes, raw: Bytes } | null {
    if (this.buffer.length < 4) return null
    const type = this.buffer[0]
    const length = (this.buffer[1] << 16) | (this.buffer[2] << 8) | this.buffer[3]
    if (this.buffer.length < 4 + length) return null
    const body = this.buffer.subarray(4, 4 + length)
    const raw = this.buffer.subarray(0, 4 + length)
    this.buffer = this.buffer.subarray(4 + length)
    return { type, body, raw }
  }
}

/** 解析 alert 记录，给出人能读的原因。 */
export function describeAlert(fragment: Bytes): string {
  if (fragment.length < 2) return `alert(${fragment.length}B)`
  const level = fragment[0] === 1 ? "warning" : "fatal"
  const names: Record<number, string> = {
    0: "close_notify", 10: "unexpected_message", 20: "bad_record_mac",
    40: "handshake_failure", 42: "bad_certificate", 47: "illegal_parameter",
    48: "unknown_ca", 49: "access_denied", 50: "decode_error",
    51: "decrypt_error", 70: "protocol_version", 71: "insufficient_security",
    80: "internal_error", 90: "user_canceled", 110: "unsupported_extension",
    112: "unrecognized_name", 115: "unknown_psk_identity",
  }
  return `alert ${level} ${fragment[1]} (${names[fragment[1]] ?? "unknown"})`
}
