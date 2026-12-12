// IPv6 + TCP 报文编解码，以及校验和。
//
// 隧道里跑的是裸 IP 包：TLS 的 application_data 载荷直接就是一个 IPv6 包，
// 里面的 TCP 段要自己拼。这一层只做「字节 ↔ 结构」，不持有状态，方便单测。
//
// 两个必须记住的细节：
//   1. TCP 校验和必须用 IPv6 伪首部（源/目的地址 + 长度 + 下一头部），
//      算错不会报错，只会被对端静默丢弃——表现为超时，很难查。
//   2. 长度字段一律是大端。

export const IPPROTO_TCP = 6;
export const IPV6_HEADER_LEN = 40;
export const TCP_HEADER_LEN = 20;

/** TCP 控制位。 */
export const TCP_FIN = 0x01;
export const TCP_SYN = 0x02;
export const TCP_RST = 0x04;
export const TCP_PSH = 0x08;
export const TCP_ACK = 0x10;

// ── 校验和 ─────────────────────────────────────────────────────────────────

/** 互联网校验和：16 位一补码求和再取反。返回 0 表示校验通过（对完整报文）。 */
export function checksum(data: Uint8Array): number {
  let sum = 0;
  const even = data.length & ~1;
  for (let i = 0; i < even; i += 2) {
    sum += (data[i] << 8) | data[i + 1];
  }
  // 奇数长度时最后补一个 0 字节
  if (data.length & 1) sum += data[data.length - 1] << 8;

  while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
  return (~sum) & 0xffff;
}

// ── 地址 ───────────────────────────────────────────────────────────────────

/** 把 `fd14:d6f9:64ca::2` 这类文本地址解析成 16 字节。 */
export function parseIPv6(text: string): Uint8Array {
  const out = new Uint8Array(16);
  const halves = text.split("::");
  if (halves.length > 2) throw new Error(`IPv6 地址不合法：${text}`);

  const parseGroups = (part: string): number[] => {
    if (part === "") return [];
    return part.split(":").map((group) => {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) throw new Error(`IPv6 地址不合法：${text}`);
      return parseInt(group, 16);
    });
  };

  const head = parseGroups(halves[0]);
  const tail = halves.length === 2 ? parseGroups(halves[1]) : [];

  if (halves.length === 1) {
    if (head.length !== 8) throw new Error(`IPv6 地址不合法：${text}`);
  } else if (head.length + tail.length > 7) {
    // `::` 至少要省略一个组；恰好 8 组时不该出现 `::`
    throw new Error(`IPv6 地址不合法：${text}`);
  }

  for (let i = 0; i < head.length; i++) {
    out[i * 2] = head[i] >> 8;
    out[i * 2 + 1] = head[i] & 0xff;
  }
  for (let i = 0; i < tail.length; i++) {
    const at = 16 - (tail.length - i) * 2;
    out[at] = tail[i] >> 8;
    out[at + 1] = tail[i] & 0xff;
  }
  return out;
}

/** 16 字节地址转回文本，用于日志。 */
export function formatIPv6(bytes: Uint8Array): string {
  if (bytes.length !== 16) throw new Error("IPv6 地址必须是 16 字节");
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  // 压缩最长的连续全零段，便于阅读
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== "0") { i++; continue; }
    let j = i;
    while (j < 8 && groups[j] === "0") j++;
    if (j - i > bestLen) { bestStart = i; bestLen = j - i; }
    i = j;
  }
  if (bestLen < 2) return groups.join(":");
  const head = groups.slice(0, bestStart).join(":");
  const tail = groups.slice(bestStart + bestLen).join(":");
  return `${head}::${tail}`;
}

export function equalIPv6(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ── IPv6 头 ────────────────────────────────────────────────────────────────

export interface IPv6Packet {
  source: Uint8Array;
  destination: Uint8Array;
  /** 下一头部号；TCP 是 6。 */
  nextHeader: number;
  payload: Uint8Array;
}

/** 拼一个 IPv6 头。隧道 MTU 是 16000，这里不做分片。 */
export function encodeIPv6(packet: IPv6Packet): Uint8Array {
  const out = new Uint8Array(IPV6_HEADER_LEN + packet.payload.length);
  out[0] = 0x60;                        // version 6
  out[1] = 0;                           // traffic class 低 4 位 + flow label 高 4 位
  out[2] = 0;
  out[3] = 0;
  // payload length 只算头之后的字节
  out[4] = (packet.payload.length >> 8) & 0xff;
  out[5] = packet.payload.length & 0xff;
  out[6] = packet.nextHeader;
  out[7] = 64;                          // hop limit
  out.set(packet.source, 8);
  out.set(packet.destination, 24);
  out.set(packet.payload, IPV6_HEADER_LEN);
  return out;
}

/** 解析一个 IPv6 包。返回 null 表示不是可处理的包（比如分片）。 */
export function decodeIPv6(bytes: Uint8Array): IPv6Packet | null {
  if (bytes.length < IPV6_HEADER_LEN) return null;
  if ((bytes[0] >> 4) !== 6) return null;

  const payloadLength = (bytes[4] << 8) | bytes[5];
  const nextHeader = bytes[6];
  // 44 = Fragment header；隧道里我们发的包都很小，收到分片说明实现有误
  if (nextHeader === 44) return null;

  const end = Math.min(bytes.length, IPV6_HEADER_LEN + payloadLength);
  return {
    source: bytes.subarray(8, 24),
    destination: bytes.subarray(24, 40),
    nextHeader,
    payload: bytes.subarray(IPV6_HEADER_LEN, end),
  };
}

// ── TCP 段 ─────────────────────────────────────────────────────────────────

export interface TcpSegment {
  sourcePort: number;
  destinationPort: number;
  seq: number;
  ack: number;
  /** 控制位组合。 */
  flags: number;
  window: number;
  payload: Uint8Array;
}

/** IPv6 伪首部：源 16 + 目的 16 + 长度 4 + 零 3 + 下一头部 1。 */
function pseudoHeader(source: Uint8Array, destination: Uint8Array, length: number): Uint8Array {
  const out = new Uint8Array(40);
  out.set(source, 0);
  out.set(destination, 16);
  out[32] = (length >>> 24) & 0xff;
  out[33] = (length >>> 16) & 0xff;
  out[34] = (length >>> 8) & 0xff;
  out[35] = length & 0xff;
  // 36..38 保持 0
  out[39] = IPPROTO_TCP;
  return out;
}

/** 拼 TCP 段并算好校验和。 */
export function encodeTcp(
  segment: TcpSegment,
  source: Uint8Array,
  destination: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(TCP_HEADER_LEN + segment.payload.length);
  out[0] = (segment.sourcePort >> 8) & 0xff;
  out[1] = segment.sourcePort & 0xff;
  out[2] = (segment.destinationPort >> 8) & 0xff;
  out[3] = segment.destinationPort & 0xff;
  out[4] = (segment.seq >>> 24) & 0xff;
  out[5] = (segment.seq >>> 16) & 0xff;
  out[6] = (segment.seq >>> 8) & 0xff;
  out[7] = segment.seq & 0xff;
  out[8] = (segment.ack >>> 24) & 0xff;
  out[9] = (segment.ack >>> 16) & 0xff;
  out[10] = (segment.ack >>> 8) & 0xff;
  out[11] = segment.ack & 0xff;
  out[12] = 5 << 4;                     // data offset = 5 个 32 位字，无选项
  out[13] = segment.flags;
  out[14] = (segment.window >> 8) & 0xff;
  out[15] = segment.window & 0xff;
  // 16..17 校验和先留 0
  // 18..19 urgent pointer 留 0
  out.set(segment.payload, TCP_HEADER_LEN);

  const sum = checksum(concatBytes(pseudoHeader(source, destination, out.length), out));
  out[16] = (sum >> 8) & 0xff;
  out[17] = sum & 0xff;
  return out;
}

/** 解析 TCP 段。返回 null 表示长度不够或头部异常。 */
export function decodeTcp(segment: Uint8Array): TcpSegment | null {
  if (segment.length < TCP_HEADER_LEN) return null;
  const headerWords = segment[12] >> 4;
  const headerLength = headerWords * 4;
  if (headerLength < TCP_HEADER_LEN || segment.length < headerLength) return null;

  return {
    sourcePort: (segment[0] << 8) | segment[1],
    destinationPort: (segment[2] << 8) | segment[3],
    seq: ((segment[4] << 24) | (segment[5] << 16) | (segment[6] << 8) | segment[7]) >>> 0,
    ack: ((segment[8] << 24) | (segment[9] << 16) | (segment[10] << 8) | segment[11]) >>> 0,
    flags: segment[13],
    window: (segment[14] << 8) | segment[15],
    payload: segment.subarray(headerLength),
  };
}

/** 校验一个 TCP 段（需连同 IPv6 地址一起算伪首部）。 */
export function verifyTcp(
  segment: Uint8Array,
  source: Uint8Array,
  destination: Uint8Array,
): boolean {
  if (segment.length < TCP_HEADER_LEN) return false;
  const pseudo = pseudoHeader(source, destination, segment.length);
  return checksum(concatBytes(pseudo, segment)) === 0;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}
