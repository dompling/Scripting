// TLS 1.2 的密码学零件：PRF、HMAC、CBC 记录层。
//
// 为什么手写：`node:tls` 在这个运行时里是「证书 TLS 客户端子集」，文档明确拒绝 PSK、
// 拒绝自定义 SecureContext、拒绝服务端。所以 `TLS_PSK_WITH_AES_256_CBC_SHA384`
// 只能自己实现，不能借用系统栈。
//
// 这里的实现只覆盖 RSD 隧道需要的那一个套件，不做通用化：
//   - 密钥交换：PSK（RFC 4279），无证书、无签名
//   - 加密：AES-256-CBC，显式 IV
//   - 完整性：HMAC-SHA384，MAC-then-Encrypt
//   - PRF：P_SHA384
import type { Bytes } from "../../util"
import { concat } from "../../util"

const nodeCrypto: any = require("node:crypto")
const nodeBuffer: any = require("node:buffer")

function toBuf(bytes: Bytes): any {
  return nodeBuffer.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function toBytes(buf: any): Bytes {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

/** HMAC 的裸输出。TLS 里到处都是它，单独抽出来便于对拍。 */
export function hmac(hash: "sha384" | "sha256", key: Bytes, data: Bytes): Bytes {
  return toBytes(nodeCrypto.createHmac(hash, toBuf(key)).update(toBuf(data)).digest())
}

/**
 * P_hash：TLS 1.2 的 PRF 骨架。
 *
 *   A(0) = seed
 *   A(i) = HMAC(secret, A(i-1))
 *   P_hash = HMAC(secret, A(1) + seed) || HMAC(secret, A(2) + seed) || ...
 *
 * 注意 A(1) = HMAC(secret, A(0)) = HMAC(secret, seed)，所以第一轮取 A(1) 时
 * 不能把 seed 当输入再用一次。
 */
export function pHash(hash: "sha384" | "sha256", secret: Bytes, seed: Bytes, length: number): Bytes {
  const parts: Bytes[] = []
  let produced = 0
  let a = hmac(hash, secret, seed) // A(1)
  while (produced < length) {
    const block = hmac(hash, secret, concat(a, seed))
    parts.push(block)
    produced += block.length
    a = hmac(hash, secret, a) // A(i+1)
  }
  return concat(...parts).subarray(0, length)
}

/** 本模块支持的哈希。TLS 1.2 里 PRF 哈希由套件决定。 */
export type PrfHash = "sha256" | "sha384"

/**
 * TLS 1.2 PRF：label 拼在 seed 前面，再交给 P_hash。
 *
 * 哈希选择由**套件**决定，不是看 MAC：
 *   - `TLS_PSK_WITH_AES_256_CBC_SHA384`（0x00AF，RFC 5487）→ PRF = SHA-384
 *   - 其余大多数 CBC 套件（含 `TLS_PSK_WITH_AES_128_CBC_SHA`）→ PRF = SHA-256
 * 选错了服务端会报 bad_record_mac。
 */
export function prf(secret: Bytes, label: string, seed: Bytes, length: number, hash: PrfHash = "sha256"): Bytes {
  const labelBytes = new TextEncoder().encode(label)
  return pHash(hash, secret, concat(labelBytes, seed), length)
}

/** 从 master secret 展开 key_block。顺序由 RFC 5246 6.3 固定。 */
export interface KeyBlock {
  clientMac: Bytes
  serverMac: Bytes
  clientWrite: Bytes
  serverWrite: Bytes
  clientIv: Bytes
  serverIv: Bytes
}

export function deriveKeyBlock(masterSecret: Bytes, serverRandom: Bytes, clientRandom: Bytes, hash: PrfHash = "sha256"): KeyBlock {
  // SHA-384 套件的 MAC 是 48 字节，AES-256 的密钥是 32 字节。
  // TLS 1.2 的 CBC 套件用显式 IV，key_block 里不派生 IV，这里保留空值以贴合结构。
  const macLen = hash === "sha384" ? 48 : 32
  const keyLen = 32
  const ivLen = 0
  const total = 2 * (macLen + keyLen + ivLen)
  const kb = prf(masterSecret, "key expansion", concat(serverRandom, clientRandom), total, hash)

  let at = 0
  const take = (n: number): Bytes => {
    const out = kb.subarray(at, at + n)
    at += n
    return out
  }
  return {
    clientMac: take(macLen),
    serverMac: take(macLen),
    clientWrite: take(keyLen),
    serverWrite: take(keyLen),
    clientIv: take(ivLen),
    serverIv: take(ivLen),
  }
}

/**
 * RFC 4279 的 premaster secret。
 *
 * 关键：纯 PSK 模式下 **premaster 不是 PSK 本身**，而是
 *
 *   struct { opaque other_secret<0..2^16-1>; opaque psk<0..2^16-1>; }
 *
 * 其中 `other_secret` 是 N 个零字节（N = PSK 长度）。
 * 直接把 PSK 当 premaster 会得到一个能算出 key 但服务端不认的结果，
 * 表现为 Finished 报 bad_record_mac。
 */
export function premasterFromPsk(psk: Bytes): Bytes {
  const n = psk.length
  const zeros = new Uint8Array(n)
  return concat(
    new Uint8Array([(n >> 8) & 0xff, n & 0xff]), zeros,
    new Uint8Array([(n >> 8) & 0xff, n & 0xff]), psk,
  )
}

/** master secret 从 premaster 展开。 */
export function masterFromPremaster(premaster: Bytes, serverRandom: Bytes, clientRandom: Bytes, hash: PrfHash = "sha256"): Bytes {
  return prf(premaster, "master secret", concat(clientRandom, serverRandom), 48, hash)
}

/** 保留旧名，供只想要 PSK 直通的场景使用。 */
export function masterFromPsk(psk: Bytes, serverRandom: Bytes, clientRandom: Bytes): Bytes {
  return masterFromPremaster(psk, serverRandom, clientRandom)
}

export interface RecordCipher {
  /** 加密一条记录的内容（不含 5 字节记录头）。 */
  seal(contentType: number, plaintext: Bytes, seq: bigint): Bytes
  /** 解密一条记录的内容，返回明文与内容类型。 */
  open(contentType: number, fragment: Bytes, seq: bigint): { type: number, plaintext: Bytes }
}
/**
 * TLS 1.2 CBC 记录保护。
 *
 * MAC-then-Encrypt：先对 (seq || type || version || length || plaintext) 做 HMAC，
 * 追加在明文后面，再整段做 CBC 加密。IV 是每记录随机生成并明文前置（显式 IV）。
 */
export function recordCipher(key: Bytes, macKey: Bytes, hash: PrfHash = "sha256"): RecordCipher {
  const VERSION = new Uint8Array([0x03, 0x03]) // TLS 1.2
  const BLOCK = 16

  function macInput(seq: bigint, type: number, plaintextLen: number): Bytes {
    const seqBytes = new Uint8Array(8)
    let v = seq
    for (let i = 7; i >= 0; i--) { seqBytes[i] = Number(v & 0xffn); v >>= 8n }
    return concat(seqBytes, new Uint8Array([type]), VERSION,
      new Uint8Array([(plaintextLen >> 8) & 0xff, plaintextLen & 0xff]))
  }

  return {
    seal(contentType: number, plaintext: Bytes, seq: bigint): Bytes {
      const mac = hmac(hash, macKey, concat(macInput(seq, contentType, plaintext.length), plaintext))
      const withMac = concat(plaintext, mac)

      // PKCS#7 填充：至少 1 字节，补到块边界。
      const padLen = BLOCK - ((withMac.length + 1) % BLOCK)
      const pad = new Uint8Array(padLen + 1)
      pad.fill(padLen)
      const padded = concat(withMac, pad)

      const iv = new Uint8Array(16)
      nodeCrypto.randomFillSync(toBuf(iv))
      // 本运行时会**忽略** createCipheriv 的 autoPadding 选项（实测仍补一整块），
      // 只有 setAutoPadding(false) 方法有效。PKCS#7 已在上面手工完成。
      const cipher = nodeCrypto.createCipheriv("aes-256-cbc", toBuf(key), toBuf(iv))
      cipher.setAutoPadding(false)
      const body = concat(toBytes(cipher.update(toBuf(padded))), toBytes(cipher.final()))
      return concat(iv, body)
    },

    open(contentType: number, fragment: Bytes, seq: bigint): { type: number, plaintext: Bytes } {
      if (fragment.length < 16 + BLOCK) throw new Error(`tls: record too short (${fragment.length})`)
      const iv = fragment.subarray(0, 16)
      const body = fragment.subarray(16)
      const decipher = nodeCrypto.createDecipheriv("aes-256-cbc", toBuf(key), toBuf(iv))
      decipher.setAutoPadding(false)
      let padded: Bytes
      try {
        padded = concat(toBytes(decipher.update(toBuf(body))), toBytes(decipher.final()))
      } catch (error) {
        throw new Error(`tls: record decrypt failed: ${error instanceof Error ? error.message : String(error)}`)
      }

      const padLen = padded[padded.length - 1]
      if (padLen + 1 > padded.length) throw new Error("tls: bad padding")
      const macLen = hash === "sha384" ? 48 : 32
      const withMac = padded.subarray(0, padded.length - (padLen + 1))
      if (withMac.length < macLen) throw new Error("tls: record shorter than its MAC")
      const plaintext = withMac.subarray(0, withMac.length - macLen)
      const mac = withMac.subarray(withMac.length - macLen)
      const expected = hmac(hash, macKey, concat(macInput(seq, contentType, plaintext.length), plaintext))
      if (!nodeCrypto.timingSafeEqual(toBuf(mac), toBuf(expected))) {
        throw new Error("tls: record MAC mismatch")
      }
      return { type: contentType, plaintext }
    },
  }
}
