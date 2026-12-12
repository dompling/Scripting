// 最小 TCP 客户端状态机。
//
// 只做「一条连接」：主动打开（SYN → SYN-ACK → ACK），收发数据，正常关闭。
// 不做：被动打开、选项协商、SACK、窗口缩放、拥塞控制、快速重传。
//
// 隧道 MTU 是 16000，一条连接一次通常就一两个包，慢启动那套用不上。
// 但重传是必须的：包丢了没人告诉我们，只能超时重发。
//
// 上层只看到 `read/write/close`，和原生 `VPNRSDConnection` 形状一致。

import {
  IPPROTO_TCP,
  TCP_ACK,
  TCP_FIN,
  TCP_PSH,
  TCP_RST,
  TCP_SYN,
  decodeIPv6,
  decodeTcp,
  encodeIPv6,
  encodeTcp,
  verifyTcp,
} from "./ipv6";

export interface TcpLogger {
  (message: string): void;
}

export interface TcpOptions {
  /** 本端地址，来自 CDTunnel 的 clientParameters.address。 */
  localAddress: Uint8Array;
  /** 对端地址，来自 CDTunnel 的 serverAddress。 */
  remoteAddress: Uint8Array;
  localPort?: number;
  remotePort: number;
  /** 把一段 IPv6 包发给对端。 */
  send: (packet: Uint8Array) => void;
  log?: TcpLogger;
  /** 建立连接的总超时。 */
  connectTimeoutMs?: number;
  /** 单次重传等待；指数退避到上限。 */
  retransmitMs?: number;
  maxRetransmits?: number;
  /** 接收窗口；我们从不真正阻塞，给满即可。 */
  window?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_RETRANSMIT_MS = 400;
const DEFAULT_MAX_RETRANSMITS = 8;
const DEFAULT_WINDOW = 65535;

/** 状态机所处阶段。 */
type TcpState = "closed" | "syn-sent" | "established" | "fin-wait" | "closed-by-peer";

/**
 * 一条隧道内的 TCP 连接。
 *
 * 生命周期：构造 → `connect()` → `read()`/`write()` → `close()`。
 */
export class TunnelTcpConnection {
  private readonly localAddress: Uint8Array;
  private readonly remoteAddress: Uint8Array;
  private readonly localPort: number;
  private readonly remotePort: number;
  private readonly sendRaw: (packet: Uint8Array) => void;
  private readonly log: TcpLogger;
  private readonly connectTimeoutMs: number;
  private readonly retransmitMs: number;
  private readonly maxRetransmits: number;
  private readonly window: number;

  private state: TcpState = "closed";
  /** 下一个要发的序号。 */
  private sendNext = 0;
  /** 最早一个未被确认的序号。 */
  private sendUnack = 0;
  /** 下一个期望收到的序号。 */
  private receiveNext = 0;

  /** 已收到但还没被 read() 取走的数据。 */
  private readonly incoming: Uint8Array[] = [];
  private incomingBytes = 0;
  /** 挂起的 read()，有新数据或关闭时唤醒。 */
  private waiter: (() => void) | null = null;

  private error: Error | null = null;
  private peerClosed = false;
  private closed = false;
  /** 已收到但前面的缺口还没补上的段，按起始序号索引。 */
  private readonly outOfOrder = new Map<number, Uint8Array>();
  private outOfOrderBytes = 0;

  constructor(options: TcpOptions) {
    this.localAddress = options.localAddress;
    this.remoteAddress = options.remoteAddress;
    this.localPort = options.localPort ?? randomEphemeralPort();
    this.remotePort = options.remotePort;
    this.sendRaw = options.send;
    this.log = options.log ?? (() => {});
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.retransmitMs = options.retransmitMs ?? DEFAULT_RETRANSMIT_MS;
    this.maxRetransmits = options.maxRetransmits ?? DEFAULT_MAX_RETRANSMITS;
    this.window = options.window ?? DEFAULT_WINDOW;
  }

  get localPortNumber(): number {
    return this.localPort;
  }

  // ── 建立连接 ─────────────────────────────────────────────────────────────

  /** 主动打开。成功返回时状态是 established。 */
  async connect(): Promise<void> {
    this.sendNext = randomInitialSeq();
    this.sendUnack = this.sendNext;

    let attempt = 0;
    let delay = this.retransmitMs;
    const deadline = Date.now() + this.connectTimeoutMs;

    this.state = "syn-sent";
    this.transmit(TCP_SYN, new Uint8Array(0));

    for (;;) {
      const ready = await this.waitForHandshake(Math.min(delay, Math.max(1, deadline - Date.now())));
      if (ready === "established") return;
      if (ready === "error") throw this.error ?? new Error("tcp: 连接失败");

      attempt++;
      if (attempt > this.maxRetransmits || Date.now() >= deadline) {
        throw new Error(`tcp: 连接 ${this.remotePort} 超时（已重试 ${attempt} 次）`);
      }
      // 重发 SYN。SYN 占一个序号，所以 sendNext 已经推进过，这里要退回。
      this.sendNext = this.sendUnack;
      this.transmit(TCP_SYN, new Uint8Array(0));
      delay = Math.min(delay * 2, 4000);
      this.log(`tcp: SYN 重传 #${attempt}`);
    }
  }

  /** 等握手完成；返回 "established" / "timeout" / "error"。 */
  private waitForHandshake(ms: number): Promise<"established" | "timeout" | "error"> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: "established" | "timeout" | "error") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.waiter === wake) this.waiter = null;
        resolve(value);
      };
      const wake = () => {
        if (this.error) finish("error");
        else if (this.state === "established") finish("established");
      };
      const timer = setTimeout(() => finish("timeout"), Math.max(1, ms));
      this.waiter = wake;
      // 可能在挂上 waiter 之前就已经完成了
      wake();
    });
  }

  // ── 收发 ─────────────────────────────────────────────────────────────────

  /** 读至多 max 字节；对端关闭且缓冲为空时返回 null。 */
  async read(max = 16384): Promise<Uint8Array | null> {
    for (;;) {
      if (this.incomingBytes > 0) {
        return this.take(Math.min(max, this.incomingBytes));
      }
      if (this.error) throw this.error;
      if (this.peerClosed || this.closed) return null;

      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
      this.waiter = null;
    }
  }

  /** 发送一段数据。内部按 MSS 切分并逐段等 ACK。 */
  async write(data: Uint8Array): Promise<void> {
    if (this.error) throw this.error;
    if (this.state !== "established") throw new Error("tcp: 连接尚未建立");

    const mss = 1400;
    for (let offset = 0; offset < data.length; offset += mss) {
      const chunk = data.subarray(offset, Math.min(offset + mss, data.length));
      await this.sendData(chunk);
    }
  }

  /** 发一段数据并等它被确认。 */
  private async sendData(chunk: Uint8Array): Promise<void> {
    // transmit() 会按载荷长度推进 sendNext，这里不再手动加。
    this.transmit(TCP_ACK | TCP_PSH, chunk);

    let attempt = 0;
    let delay = this.retransmitMs;
    const deadline = Date.now() + this.connectTimeoutMs;

    while (this.sendUnack !== this.sendNext) {
      const ready = await this.waitForAck(Math.min(delay, Math.max(1, deadline - Date.now())));
      if (ready === "acked") return;
      if (ready === "error") throw this.error ?? new Error("tcp: 发送失败");

      attempt++;
      if (attempt > this.maxRetransmits || Date.now() >= deadline) {
        throw new Error("tcp: 数据发送超时");
      }
      // 重发从 sendUnack 起的全部未确认数据
      const unsent = this.sendNext - this.sendUnack;
      if (unsent <= 0) return;
      const resent = chunk.subarray(chunk.length - unsent);
      this.sendNext = this.sendUnack;
      this.transmit(TCP_ACK | TCP_PSH, resent);
      delay = Math.min(delay * 2, 4000);
      this.log(`tcp: 数据重传 #${attempt}（${resent.length}B）`);
    }
  }

  private waitForAck(ms: number): Promise<"acked" | "timeout" | "error"> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: "acked" | "timeout" | "error") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.waiter === wake) this.waiter = null;
        resolve(value);
      };
      const wake = () => {
        if (this.error) finish("error");
        else if (this.sendUnack === this.sendNext) finish("acked");
      };
      const timer = setTimeout(() => finish("timeout"), Math.max(1, ms));
      this.waiter = wake;
      wake();
    });
  }

  /** 正常关闭：发 FIN，等对端确认。 */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.state === "established") {
      // transmit() 已经把 FIN 的序号算进去了。
      this.transmit(TCP_FIN | TCP_ACK, new Uint8Array(0));
      this.state = "fin-wait";
    }
    // 不等待 FIN-ACK：上层已经不再需要这条连接，等只会拖慢收尾。
    this.wake();
  }

  // ── 收包 ─────────────────────────────────────────────────────────────────

  /**
   * 喂一个 IPv6 包。不是本连接的包会被忽略。
   *
   * 返回 true 表示这个包属于本连接（调用方不必再分发）。
   */
  handlePacket(packet: Uint8Array): boolean {
    const ip = decodeIPv6(packet);
    if (ip === null || ip.nextHeader !== IPPROTO_TCP) return false;

    const segment = decodeTcp(ip.payload);
    if (segment === null) return false;
    if (segment.sourcePort !== this.remotePort || segment.destinationPort !== this.localPort) return false;

    // 校验和不对就当没收到——和真实内核行为一致，交给重传处理。
    if (!verifyTcp(ip.payload, ip.source, ip.destination)) {
      this.log("tcp: 丢弃校验和错误的段");
      return true;
    }

    this.onSegment(segment);
    return true;
  }

  private onSegment(segment: {
    seq: number; ack: number; flags: number; window: number; payload: Uint8Array;
  }): void {
    // RST：连接被对端直接拒掉
    if (segment.flags & TCP_RST) {
      this.error = new Error(`tcp: 对端重置了连接（端口 ${this.remotePort}）`);
      this.wake();
      return;
    }

    // SYN-ACK：完成三次握手
    if (this.state === "syn-sent" && (segment.flags & TCP_SYN) && (segment.flags & TCP_ACK)) {
      if (segment.ack !== this.sendNext) {
        this.log(`tcp: SYN-ACK 的 ack=${segment.ack} 与期望 ${this.sendNext} 不符`);
        return;
      }
      this.receiveNext = (segment.seq + 1) >>> 0;
      this.sendUnack = this.sendNext;
      // 第三次握手：ACK。不占序号。
      this.transmit(TCP_ACK, new Uint8Array(0));
      this.state = "established";
      this.log(`tcp: 连接已建立（本端 ${this.localPort} → ${this.remotePort}）`);
      this.wake();
      return;
    }

    if (this.state !== "established" && this.state !== "fin-wait") return;

    // 处理确认号，推进未确认边界
    if (segment.flags & TCP_ACK) {
      if (isAfter(segment.ack, this.sendUnack) || segment.ack === this.sendUnack) {
        this.sendUnack = segment.ack;
      }
    }

    // 处理载荷
    if (segment.payload.length > 0) {
      if (segment.seq === this.receiveNext) {
        this.pushData(segment.payload);
        this.receiveNext = (this.receiveNext + segment.payload.length) >>> 0;
        // 收完这一段后，看看有没有之前攒下的乱序段可以接上。
        this.drainOutOfOrder();
        this.transmit(TCP_ACK, new Uint8Array(0));
      } else if (isAfter(this.receiveNext, segment.seq)) {
        // 重复段，忽略（已经收过）
        this.transmit(TCP_ACK, new Uint8Array(0));
      } else {
        // 乱序：先攒着，等缺口补上再接。隧道里乱序只发生在「一段被拆成多个包」时。
        this.stashOutOfOrder(segment.seq, segment.payload);
        this.transmit(TCP_ACK, new Uint8Array(0));
      }
    }

    // FIN
    if (segment.flags & TCP_FIN) {
      this.receiveNext = (this.receiveNext + 1) >>> 0;
      this.transmit(TCP_ACK, new Uint8Array(0));
      this.peerClosed = true;
      this.state = "closed-by-peer";
      this.log("tcp: 对端关闭了连接");
    }

    this.wake();
  }

  // ── 内部 ─────────────────────────────────────────────────────────────────

  private transmit(flags: number, payload: Uint8Array): void {
    const segment = encodeTcp(
      {
        sourcePort: this.localPort,
        destinationPort: this.remotePort,
        seq: this.sendNext,
        ack: this.receiveNext,
        flags,
        window: this.window,
        payload,
      },
      this.localAddress,
      this.remoteAddress,
    );
    const packet = encodeIPv6({
      source: this.localAddress,
      destination: this.remoteAddress,
      nextHeader: IPPROTO_TCP,
      payload: segment,
    });
    // SYN 和 FIN 各占一个序号，数据按长度推进。
    const advance = (flags & (TCP_SYN | TCP_FIN)) ? 1 : payload.length;
    this.sendNext = (this.sendNext + advance) >>> 0;
    this.sendRaw(packet);
  }

  private pushData(bytes: Uint8Array): void {
    this.incoming.push(bytes);
    this.incomingBytes += bytes.length;
  }

  /** 缓存一个乱序段；上限防止内存被恶意/异常流量撑爆。 */
  private stashOutOfOrder(seq: number, payload: Uint8Array): void {
    if (this.outOfOrderBytes + payload.length > 1 << 20) return;
    // 同一 seq 重复到达时保留第一份
    if (this.outOfOrder.has(seq)) return;
    this.outOfOrder.set(seq, payload);
    this.outOfOrderBytes += payload.length;
  }

  /** 缺口补上后，把能接上的乱序段依次消费掉。 */
  private drainOutOfOrder(): void {
    for (;;) {
      const next = this.outOfOrder.get(this.receiveNext);
      if (next === undefined) return;
      this.outOfOrder.delete(this.receiveNext);
      this.outOfOrderBytes -= next.length;
      this.pushData(next);
      this.receiveNext = (this.receiveNext + next.length) >>> 0;
    }
  }

  private take(count: number): Uint8Array {
    const out = new Uint8Array(count);
    let filled = 0;
    while (filled < count) {
      const head = this.incoming[0];
      const need = count - filled;
      if (head.length <= need) {
        out.set(head, filled);
        filled += head.length;
        this.incoming.shift();
      } else {
        out.set(head.subarray(0, need), filled);
        this.incoming[0] = head.subarray(need);
        filled += need;
      }
    }
    this.incomingBytes -= count;
    return out;
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }
}

/** 序号比较：a 是否在 b 之后（考虑 32 位回绕）。 */
function isAfter(a: number, b: number): boolean {
  return ((a - b) >>> 0) < 0x80000000 && a !== b;
}

function randomInitialSeq(): number {
  const bytes = new Uint8Array(4);
  const crypto: any = (globalThis as any).Crypto;
  if (crypto?.randomBytes) {
    bytes.set(crypto.randomBytes(4));
  } else {
    const nodeCrypto: any = require("node:crypto");
    nodeCrypto.randomFillSync(bytes);
  }
  return ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
}

function randomEphemeralPort(): number {
  const bytes = new Uint8Array(2);
  const nodeCrypto: any = require("node:crypto");
  nodeCrypto.randomFillSync(bytes);
  return 49152 + (((bytes[0] << 8) | bytes[1]) % 16000);
}
