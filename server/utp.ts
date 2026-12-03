import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';

export interface PeerTransportSocket {
  readonly destroyed: boolean;
  readonly writable: boolean;
  write(chunk: Buffer | Uint8Array): boolean;
  destroy(): void;
  setTimeout(msecs: number): unknown;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

// ============================================================================
// BEP-29 uTP (Micro Transport Protocol) Minimal Reliable Stream Client over UDP
// ============================================================================

const ST_DATA = 0;
const ST_FIN = 1;
const ST_STATE = 2;
const ST_RESET = 3;
const ST_SYN = 4;

function mod16(n: number): number {
  return ((n % 65536) + 65536) % 65536;
}

/**
 * Signed 16-bit sequence delta (a - b) in modular arithmetic.
 */
function seqDiff(a: number, b: number): number {
  const d = mod16(a - b);
  return d >= 32768 ? d - 65536 : d;
}

class UtpSocket extends EventEmitter implements PeerTransportSocket {
  public destroyed = false;
  public writable = false;

  private udp: dgram.Socket;
  private remoteIp: string;
  private remotePort: number;
  private connIdRecv: number;
  private connIdSend: number;
  private seqNr = 1;
  private ackNr = 0;
  private connected = false;
  private state: 'syn_sent' | 'connected' | 'closed' = 'syn_sent';

  private inOrderExpected = 0;
  private reorderBuf = new Map<number, Buffer>();
  private unacked = new Map<number, { pkt: Buffer; sentAt: number; retries: number }>();

  private connectTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private rtxTimer: NodeJS.Timeout | null = null;
  private idleTimeoutMs = 15000;

  constructor(ip: string, port: number, connectTimeoutMs = 2800) {
    super();
    this.remoteIp = ip;
    this.remotePort = port;
    this.connIdRecv = crypto.randomInt(100, 65000);
    this.connIdSend = mod16(this.connIdRecv + 1);
    this.seqNr = crypto.randomInt(1, 30000);

    this.udp = dgram.createSocket('udp4');
    this.udp.on('error', () => {
      if (!this.destroyed) {
        this.emit('error', new Error('uTP socket error'));
        this.destroy();
      }
    });

    this.udp.on('message', (msg) => this.handlePacket(msg));

    this.connectTimer = setTimeout(() => {
      if (!this.connected && !this.destroyed) {
        this.emit('timeout');
        this.destroy();
      }
    }, connectTimeoutMs);

    this.rtxTimer = setInterval(() => this.checkRetransmits(), 300);

    // Send initial ST_SYN packet (header = 20 bytes)
    const synPkt = this.buildHeader(ST_SYN, this.connIdRecv, this.seqNr, 0, 0);
    this.unacked.set(this.seqNr, { pkt: synPkt, sentAt: Date.now(), retries: 0 });
    this.seqNr = mod16(this.seqNr + 1);
    this.sendRaw(synPkt);
  }

  public setTimeout(msecs: number): this {
    this.idleTimeoutMs = msecs;
    this.resetIdleTimer();
    return this;
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.destroyed || this.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      if (!this.destroyed) {
        this.emit('timeout');
        this.destroy();
      }
    }, this.idleTimeoutMs);
  }

  private microNow(): number {
    return Number((process.hrtime.bigint() / 1000n) & 0xffffffffn);
  }

  private buildHeader(
    type: number,
    connId: number,
    seq: number,
    ack: number,
    timestampDiff: number,
    payload?: Buffer
  ): Buffer {
    const hdr = Buffer.allocUnsafe(20);
    hdr[0] = ((type & 0x0f) << 4) | 0x01; // type + version 1
    hdr[1] = 0; // extension = none
    hdr.writeUInt16BE(mod16(connId), 2);
    hdr.writeUInt32BE(this.microNow(), 4);
    hdr.writeUInt32BE(timestampDiff >>> 0, 8);
    hdr.writeUInt32BE(512 * 1024, 12); // wnd_size: 512 KB receive window
    hdr.writeUInt16BE(mod16(seq), 16);
    hdr.writeUInt16BE(mod16(ack), 18);
    return payload && payload.length > 0 ? Buffer.concat([hdr, payload]) : hdr;
  }

  private sendRaw(pkt: Buffer): void {
    if (this.destroyed) return;
    try {
      this.udp.send(pkt, this.remotePort, this.remoteIp);
    } catch {
      // Ignore transient UDP send error
    }
  }

  private sendAck(tsDiff: number): void {
    const ackPkt = this.buildHeader(ST_STATE, this.connIdSend, this.seqNr, this.ackNr, tsDiff);
    this.sendRaw(ackPkt);
  }

  private handlePacket(msg: Buffer): void {
    if (this.destroyed || msg.length < 20) return;

    const verType = msg[0];
    const type = (verType >> 4) & 0x0f;
    const version = verType & 0x0f;
    if (version !== 1) return;

    let ext = msg[1];
    const connId = msg.readUInt16BE(2);
    const peerTs = msg.readUInt32BE(4);
    const seq = msg.readUInt16BE(16);
    const ack = msg.readUInt16BE(18);

    // Skip any BEP-29 header extensions (e.g. Selective ACK bitmask)
    let offset = 20;
    while (ext !== 0 && offset + 2 <= msg.length) {
      const nextExt = msg[offset];
      const extLen = msg[offset + 1];
      offset += 2 + extLen;
      ext = nextExt;
    }
    if (offset > msg.length) return;

    // Validate connection ID matches either receive or send stream ID
    if (connId !== this.connIdRecv && connId !== this.connIdSend) {
      return;
    }

    this.resetIdleTimer();
    const tsDiff = (this.microNow() - peerTs) >>> 0;

    // Clear acknowledged outbound packets
    for (const [uSeq] of this.unacked) {
      if (seqDiff(uSeq, ack) <= 0) {
        this.unacked.delete(uSeq);
      }
    }

    if (type === ST_RESET) {
      this.destroy();
      return;
    }

    if (type === ST_FIN) {
      this.ackNr = seq;
      this.sendAck(tsDiff);
      this.destroy();
      return;
    }

    if (this.state === 'syn_sent' && (type === ST_STATE || type === ST_DATA)) {
      this.state = 'connected';
      this.connected = true;
      this.writable = true;
      if (this.connectTimer) {
        clearTimeout(this.connectTimer);
        this.connectTimer = null;
      }
      this.inOrderExpected = type === ST_DATA ? seq : mod16(seq + 1);
      this.ackNr = mod16(this.inOrderExpected - 1);
      this.emit('connect');
    }

    if (type === ST_DATA && offset < msg.length) {
      const payload = msg.subarray(offset);
      const diff = seqDiff(seq, this.inOrderExpected);
      if (diff === 0) {
        const chunks: Buffer[] = [payload];
        this.ackNr = seq;
        this.inOrderExpected = mod16(this.inOrderExpected + 1);
        while (this.reorderBuf.has(this.inOrderExpected)) {
          chunks.push(this.reorderBuf.get(this.inOrderExpected)!);
          this.reorderBuf.delete(this.inOrderExpected);
          this.ackNr = this.inOrderExpected;
          this.inOrderExpected = mod16(this.inOrderExpected + 1);
        }
        this.sendAck(tsDiff);
        const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        this.emit('data', combined);
      } else if (diff > 0 && diff < 256) {
        if (!this.reorderBuf.has(seq)) {
          this.reorderBuf.set(seq, Buffer.from(payload));
        }
        this.sendAck(tsDiff);
      } else {
        // Duplicate old packet -> re-ack
        this.sendAck(tsDiff);
      }
    }
  }

  private checkRetransmits(): void {
    if (this.destroyed) return;
    const now = Date.now();
    for (const [seq, entry] of this.unacked) {
      if (now - entry.sentAt > 550) {
        if (entry.retries >= 4) {
          this.emit('timeout');
          this.destroy();
          return;
        }
        entry.retries += 1;
        entry.sentAt = now;
        this.sendRaw(entry.pkt);
      }
    }
  }

  public write(chunk: Buffer | Uint8Array): boolean {
    if (this.destroyed || !this.writable) return false;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const maxPayload = 1350;
    for (let off = 0; off < buf.length; off += maxPayload) {
      const slice = buf.subarray(off, Math.min(buf.length, off + maxPayload));
      const seq = this.seqNr;
      this.seqNr = mod16(this.seqNr + 1);
      const pkt = this.buildHeader(ST_DATA, this.connIdSend, seq, this.ackNr, 0, slice);
      this.unacked.set(seq, { pkt, sentAt: Date.now(), retries: 0 });
      this.sendRaw(pkt);
    }
    return true;
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.writable = false;
    this.state = 'closed';

    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.rtxTimer) {
      clearInterval(this.rtxTimer);
      this.rtxTimer = null;
    }

    try {
      const fin = this.buildHeader(ST_FIN, this.connIdSend, this.seqNr, this.ackNr, 0);
      this.udp.send(fin, this.remotePort, this.remoteIp, () => {
        try {
          this.udp.close();
        } catch {
          // Ignore
        }
      });
    } catch {
      try {
        this.udp.close();
      } catch {
        // Ignore
      }
    }
    this.unacked.clear();
    this.reorderBuf.clear();
    this.emit('close');
  }
}

export function createUtpConnection(
  ip: string,
  port: number,
  timeoutMs = 2800
): PeerTransportSocket {
  return new UtpSocket(ip, port, timeoutMs);
}

// ============================================================================
// MSE / PE (Message Stream Encryption / Protocol Encryption) Helper
// ============================================================================

// Standard 768-bit Oakley Group 1 prime (96 bytes) specified by BitTorrent MSE
const MSE_P = BigInt(
  '0xFFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A63A36210000000000090563'
);
const MSE_G = 2n;

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = (result * b) % mod;
    }
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function bytesToBigInt(buf: Buffer): bigint {
  if (buf.length === 0) return 0n;
  return BigInt('0x' + buf.toString('hex'));
}

function bigIntTo96Bytes(n: bigint): Buffer {
  const hex = n.toString(16).padStart(192, '0').slice(-192);
  return Buffer.from(hex, 'hex');
}

export class Rc4Cipher {
  private readonly s = new Uint8Array(256);
  private i = 0;
  private j = 0;

  constructor(key: Buffer) {
    for (let idx = 0; idx < 256; idx++) {
      this.s[idx] = idx;
    }
    let j = 0;
    for (let idx = 0; idx < 256; idx++) {
      j = (j + this.s[idx] + key[idx % key.length]) & 0xff;
      const tmp = this.s[idx];
      this.s[idx] = this.s[j];
      this.s[j] = tmp;
    }
    // MSE specification mandates discarding the first 1024 RC4 keystream bytes
    const discard = Buffer.alloc(1024);
    this.process(discard);
  }

  public process(data: Buffer): Buffer {
    const out = Buffer.allocUnsafe(data.length);
    let i = this.i;
    let j = this.j;
    const s = this.s;
    for (let k = 0; k < data.length; k++) {
      i = (i + 1) & 0xff;
      j = (j + s[i]) & 0xff;
      const tmp = s[i];
      s[i] = s[j];
      s[j] = tmp;
      const kByte = s[(s[i] + s[j]) & 0xff];
      out[k] = data[k] ^ kByte;
    }
    this.i = i;
    this.j = j;
    return out;
  }
}

export function createMseClientKeypair(): { priv: bigint; pubBuf: Buffer } {
  // MSE uses a random ~160-bit private exponent (Xa)
  const priv = bytesToBigInt(crypto.randomBytes(20));
  const pub = modPow(MSE_G, priv, MSE_P);
  return { priv, pubBuf: bigIntTo96Bytes(pub) };
}

export function deriveMseSessionCiphers(
  priv: bigint,
  peerPubBuf: Buffer,
  infoHashBuf: Buffer
): {
  enc: Rc4Cipher;
  dec: Rc4Cipher;
  req1: Buffer;
  req2xor3: Buffer;
} {
  const yb = bytesToBigInt(peerPubBuf.subarray(0, 96));
  const secretBig = modPow(yb, priv, MSE_P);
  const sBuf = bigIntTo96Bytes(secretBig);

  const req1 = crypto
    .createHash('sha1')
    .update('req1')
    .update(sBuf)
    .digest();
  const req2 = crypto
    .createHash('sha1')
    .update('req2')
    .update(infoHashBuf)
    .digest();
  const req3 = crypto
    .createHash('sha1')
    .update('req3')
    .update(sBuf)
    .digest();

  const req2xor3 = Buffer.allocUnsafe(20);
  for (let i = 0; i < 20; i++) {
    req2xor3[i] = req2[i] ^ req3[i];
  }

  // Initiator encrypts with HASH('keyA', S, SKEY), decrypts with HASH('keyB', S, SKEY)
  const keyA = crypto
    .createHash('sha1')
    .update('keyA')
    .update(sBuf)
    .update(infoHashBuf)
    .digest();
  const keyB = crypto
    .createHash('sha1')
    .update('keyB')
    .update(sBuf)
    .update(infoHashBuf)
    .digest();

  return {
    enc: new Rc4Cipher(keyA),
    dec: new Rc4Cipher(keyB),
    req1,
    req2xor3,
  };
}
