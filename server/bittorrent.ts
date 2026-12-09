import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { isRestrictedIp } from './security.ts';
import { sha1Pool } from './sha1Pool.ts';
import { decodeBencode, encodeBencode, type BencodeValue } from './torrent.ts';
import {
  createMseClientKeypair,
  createUtpConnection,
  deriveMseSessionCiphers,
  type PeerTransportSocket,
  type Rc4Cipher,
} from './utp.ts';

export interface SwarmPeerAddr {
  ip: string;
  port: number;
  source: 'udp' | 'http' | 'dht';
}

const PUBLIC_FALLBACK_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.dler.org:6969/announce',
  'https://tracker.tamersunion.org:443/announce',
];

const DHT_BOOTSTRAP_NODES: Array<{ host: string; port: number }> = [
  { host: 'router.bittorrent.com', port: 6881 },
  { host: 'dht.transmissionbt.com', port: 6881 },
  { host: 'router.utorrent.com', port: 6881 },
];

async function resolvePublicIpv4(hostname: string): Promise<string | null> {
  if (net.isIPv4(hostname)) {
    return isRestrictedIp(hostname) ? null : hostname;
  }
  try {
    const records = await dns.lookup(hostname, { family: 4, all: true });
    for (const r of records) {
      if (!isRestrictedIp(r.address)) return r.address;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * BEP-15 UDP Tracker Announce
 */
async function announceUdpTracker(
  trackerUrl: string,
  infoHashHex: string,
  peerId: Buffer
): Promise<SwarmPeerAddr[]> {
  let parsed: URL;
  try {
    parsed = new URL(trackerUrl);
  } catch {
    return [];
  }
  if (parsed.protocol !== 'udp:') return [];

  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = Number(parsed.port) || 80;
  if (!host || port <= 0 || port > 65535) return [];

  const targetIp = await resolvePublicIpv4(host);
  if (!targetIp) return [];

  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    let settled = false;
    const finish = (peers: SwarmPeerAddr[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        // Ignore
      }
      resolve(peers);
    };

    const timer = setTimeout(() => finish([]), 3800);
    const tx1 = crypto.randomInt(0, 0x7fffffff);

    const connReq = Buffer.alloc(16);
    connReq.writeUInt32BE(0x417, 0);
    connReq.writeUInt32BE(0x27101980, 4);
    connReq.writeUInt32BE(0, 8);
    connReq.writeUInt32BE(tx1, 12);

    sock.on('error', () => finish([]));

    sock.on('message', (msg) => {
      try {
        if (msg.length >= 16 && msg.readUInt32BE(0) === 0 && msg.readUInt32BE(4) === tx1) {
          const connId = msg.subarray(8, 16);
          const tx2 = crypto.randomInt(0, 0x7fffffff);
          const ann = Buffer.alloc(98);
          connId.copy(ann, 0);
          ann.writeUInt32BE(1, 8); // announce
          ann.writeUInt32BE(tx2, 12);
          Buffer.from(infoHashHex, 'hex').copy(ann, 16);
          peerId.copy(ann, 36);
          ann.writeBigUInt64BE(0n, 56);
          ann.writeBigUInt64BE(1000000n, 64);
          ann.writeBigUInt64BE(0n, 72);
          ann.writeUInt32BE(2, 80); // started
          ann.writeUInt32BE(0, 84);
          ann.writeUInt32BE(crypto.randomInt(0, 0x7fffffff), 88);
          ann.writeInt32BE(200, 92); // num_want
          ann.writeUInt16BE(6881, 96);
          sock.send(ann, port, targetIp);
        } else if (msg.length >= 20 && msg.readUInt32BE(0) === 1) {
          const peers: SwarmPeerAddr[] = [];
          for (let i = 20; i + 6 <= msg.length; i += 6) {
            const ip = `${msg[i]}.${msg[i + 1]}.${msg[i + 2]}.${msg[i + 3]}`;
            const p = msg.readUInt16BE(i + 4);
            if (p > 0 && !isRestrictedIp(ip)) {
              peers.push({ ip, port: p, source: 'udp' });
            }
          }
          finish(peers);
        } else if (msg.length >= 8 && msg.readUInt32BE(0) === 3) {
          finish([]);
        }
      } catch {
        finish([]);
      }
    });

    sock.send(connReq, port, targetIp);
  });
}

/**
 * BEP-3 HTTP/HTTPS Tracker Announce
 */
async function announceHttpTracker(
  trackerUrl: string,
  infoHashHex: string,
  peerId: Buffer
): Promise<SwarmPeerAddr[]> {
  let parsed: URL;
  try {
    parsed = new URL(trackerUrl);
  } catch {
    return [];
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return [];

  const targetIp = await resolvePublicIpv4(parsed.hostname.replace(/^\[|\]$/g, ''));
  if (!targetIp) return [];

  const encodeRaw = (b: Buffer) =>
    Array.from(b)
      .map((byte) => `%${byte.toString(16).padStart(2, '0')}`)
      .join('');

  const infoHashBuf = Buffer.from(infoHashHex, 'hex');
  const sep = parsed.search ? '&' : '?';
  const fullUrl =
    `${parsed.toString()}${sep}` +
    `info_hash=${encodeRaw(infoHashBuf)}` +
    `&peer_id=${encodeRaw(peerId)}` +
    `&port=6881&uploaded=0&downloaded=0&left=1000000&compact=1&numwant=200&event=started`;

  const client = parsed.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    const req = client.get(
      fullUrl,
      {
        timeout: 4500,
        headers: { 'User-Agent': 'VeloStream/1.0' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c: Buffer) => {
          total += c.length;
          if (total <= 512 * 1024) chunks.push(c);
        });
        res.on('end', () => {
          try {
            const decoded = decodeBencode(Buffer.concat(chunks));
            if (!decoded || typeof decoded !== 'object' || Buffer.isBuffer(decoded) || Array.isArray(decoded)) {
              resolve([]);
              return;
            }
            const peersVal = decoded.peers;
            const out: SwarmPeerAddr[] = [];
            if (Buffer.isBuffer(peersVal)) {
              for (let i = 0; i + 6 <= peersVal.length; i += 6) {
                const ip = `${peersVal[i]}.${peersVal[i + 1]}.${peersVal[i + 2]}.${peersVal[i + 3]}`;
                const p = peersVal.readUInt16BE(i + 4);
                if (p > 0 && !isRestrictedIp(ip)) {
                  out.push({ ip, port: p, source: 'http' });
                }
              }
            } else if (Array.isArray(peersVal)) {
              for (const item of peersVal) {
                if (item && typeof item === 'object' && !Buffer.isBuffer(item) && !Array.isArray(item)) {
                  const ip = Buffer.isBuffer(item.ip) ? item.ip.toString('utf8') : '';
                  const p = typeof item.port === 'number' ? item.port : 0;
                  if (ip && p > 0 && !isRestrictedIp(ip)) {
                    out.push({ ip, port: p, source: 'http' });
                  }
                }
              }
            }
            resolve(out);
          } catch {
            resolve([]);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve([]);
    });
    req.on('error', () => resolve([]));
  });
}

/**
 * Lightweight Mainline DHT (BEP-5) two-hop get_peers lookup
 */
async function queryDhtPeers(
  infoHashHex: string,
  onBatch?: (peers: SwarmPeerAddr[]) => void
): Promise<SwarmPeerAddr[]> {
  const infoHashBuf = Buffer.from(infoHashHex, 'hex');
  const nodeId = crypto.randomBytes(20);

  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4');
    const foundPeers = new Map<string, SwarmPeerAddr>();
    const queriedNodes = new Set<string>();
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        // Ignore
      }
      resolve(Array.from(foundPeers.values()));
    };

    const timer = setTimeout(finish, 4500);

    const sendGetPeers = (ip: string, port: number) => {
      const key = `${ip}:${port}`;
      if (queriedNodes.has(key) || queriedNodes.size > 56 || isRestrictedIp(ip) || port <= 0) return;
      queriedNodes.add(key);

      const query = encodeBencode({
        t: crypto.randomBytes(2),
        y: Buffer.from('q'),
        q: Buffer.from('get_peers'),
        a: {
          id: nodeId,
          info_hash: infoHashBuf,
        },
      });
      try {
        sock.send(query, port, ip);
      } catch {
        // Ignore
      }
    };

    sock.on('error', () => finish());
    sock.on('message', (msg) => {
      try {
        const decoded = decodeBencode(msg);
        if (!decoded || typeof decoded !== 'object' || Buffer.isBuffer(decoded) || Array.isArray(decoded)) return;
        const r = decoded.r;
        if (!r || typeof r !== 'object' || Buffer.isBuffer(r) || Array.isArray(r)) return;

        if (Array.isArray(r.values)) {
          const fresh: SwarmPeerAddr[] = [];
          for (const val of r.values) {
            if (Buffer.isBuffer(val) && val.length === 6) {
              const ip = `${val[0]}.${val[1]}.${val[2]}.${val[3]}`;
              const port = val.readUInt16BE(4);
              if (port > 0 && !isRestrictedIp(ip)) {
                const k = `${ip}:${port}`;
                if (!foundPeers.has(k)) {
                  const p: SwarmPeerAddr = { ip, port, source: 'dht' };
                  foundPeers.set(k, p);
                  fresh.push(p);
                }
              }
            }
          }
          if (fresh.length > 0 && onBatch) onBatch(fresh);
          if (foundPeers.size >= 60) {
            finish();
            return;
          }
        }

        if (Buffer.isBuffer(r.nodes)) {
          for (let i = 0; i + 26 <= r.nodes.length; i += 26) {
            const ip = `${r.nodes[i + 20]}.${r.nodes[i + 21]}.${r.nodes[i + 22]}.${r.nodes[i + 23]}`;
            const port = r.nodes.readUInt16BE(i + 24);
            sendGetPeers(ip, port);
          }
        }
      } catch {
        // Ignore malformed DHT packet
      }
    });

    void (async () => {
      for (const b of DHT_BOOTSTRAP_NODES) {
        const ip = await resolvePublicIpv4(b.host);
        if (ip) sendGetPeers(ip, b.port);
      }
    })();
  });
}

export async function discoverSwarmPeers(
  trackers: string[],
  infoHashHex: string,
  peerId: Buffer,
  onBatch?: (peers: SwarmPeerAddr[]) => void
): Promise<SwarmPeerAddr[]> {
  const uniqueTrackers = Array.from(new Set([...trackers, ...PUBLIC_FALLBACK_TRACKERS])).slice(0, 14);
  const results = await Promise.all([
    ...uniqueTrackers.map(async (tr) => {
      const list = tr.startsWith('udp://')
        ? await announceUdpTracker(tr, infoHashHex, peerId)
        : tr.startsWith('http://') || tr.startsWith('https://')
        ? await announceHttpTracker(tr, infoHashHex, peerId)
        : [];
      if (list.length > 0 && onBatch) onBatch(list);
      return list;
    }),
    queryDhtPeers(infoHashHex, onBatch),
  ]);

  // Interleave peers round-robin across trackers & DHT so dead trackers don't stall probing
  const dedup = new Map<string, SwarmPeerAddr>();
  const maxLen = results.reduce((m, l) => Math.max(m, l.length), 0);
  for (let i = 0; i < maxLen; i++) {
    for (const list of results) {
      if (i < list.length) {
        const peer = list[i];
        const key = `${peer.ip}:${peer.port}`;
        if (!dedup.has(key)) dedup.set(key, peer);
      }
    }
  }
  return Array.from(dedup.values());
}

/**
 * Fetches BEP-9 ut_metadata info dictionary from discovered peers for Magnet URIs
 */
export async function fetchMagnetMetadataFromPeers(
  peers: SwarmPeerAddr[],
  infoHashHex: string,
  peerId: Buffer,
  signal: AbortSignal
): Promise<Buffer | null> {
  const infoHashBuf = Buffer.from(infoHashHex, 'hex');
  const candidates = peers.slice(0, 48);
  if (candidates.length === 0) return null;

  return new Promise((resolve) => {
    let resolved = false;
    let nextIdx = 0;
    let inFlightCount = 0;
    const openSockets = new Set<net.Socket>();
    const openTimers = new Set<NodeJS.Timeout>();

    const cleanupAll = () => {
      signal.removeEventListener('abort', onAbort);
      for (const t of openTimers) clearTimeout(t);
      openTimers.clear();
      for (const s of openSockets) {
        try {
          s.destroy();
        } catch {
          // Ignore
        }
      }
      openSockets.clear();
    };

    const finish = (buf: Buffer | null) => {
      if (resolved) return;
      resolved = true;
      cleanupAll();
      resolve(buf);
    };

    const onAbort = () => finish(null);
    signal.addEventListener('abort', onAbort, { once: true });

    const pumpQueue = () => {
      if (resolved || signal.aborted) return;
      while (inFlightCount < 20 && nextIdx < candidates.length) {
        const peer = candidates[nextIdx++];
        inFlightCount++;
        probeOne(peer);
      }
      if (inFlightCount === 0 && nextIdx >= candidates.length) {
        finish(null);
      }
    };

    const probeOne = (peer: SwarmPeerAddr) => {
      const socket = net.createConnection({ host: peer.ip, port: peer.port, timeout: 3500 });
      socket.setNoDelay(true);
      openSockets.add(socket);

      let recvBuf = Buffer.alloc(0);
      let handshakeDone = false;
      let peerUtMetadataId: number | null = null;
      let metadataSize = 0;
      let metadataPieces: Array<Buffer | null> = [];
      let peerFinished = false;

      const failPeer = () => {
        if (peerFinished) return;
        peerFinished = true;
        clearTimeout(timer);
        openTimers.delete(timer);
        openSockets.delete(socket);
        try {
          socket.destroy();
        } catch {
          // Ignore
        }
        inFlightCount = Math.max(0, inFlightCount - 1);
        pumpQueue();
      };

      const timer = setTimeout(failPeer, 5500);
      openTimers.add(timer);

      const sendExtended = (extId: number, payload: Buffer) => {
        if (socket.destroyed || !socket.writable) return;
        const len = 2 + payload.length;
        const frame = Buffer.allocUnsafe(4 + len);
        frame.writeUInt32BE(len, 0);
        frame[4] = 20;
        frame[5] = extId;
        payload.copy(frame, 6);
        socket.write(frame);
      };

      const reserved = Buffer.alloc(8, 0);
      reserved[5] = 0x10; // BEP-10 extension protocol

      socket.on('connect', () => {
        socket.setTimeout(5000);
        const hs = Buffer.concat([
          Buffer.from([19]),
          Buffer.from('BitTorrent protocol'),
          reserved,
          infoHashBuf,
          peerId,
        ]);
        if (!socket.destroyed && socket.writable) {
          socket.write(hs);
        }
      });

      socket.on('data', (chunk: Buffer) => {
        if (resolved || signal.aborted || peerFinished) {
          failPeer();
          return;
        }
        recvBuf = Buffer.concat([recvBuf, chunk]);

        if (!handshakeDone) {
          if (recvBuf.length < 68) return;
          const pstrlen = recvBuf[0];
          const hsLen = 49 + pstrlen;
          if (recvBuf.length < hsLen) return;
          const peerInfoHash = recvBuf.subarray(28, 48);
          if (!peerInfoHash.equals(infoHashBuf)) {
            failPeer();
            return;
          }
          handshakeDone = true;
          recvBuf = recvBuf.subarray(hsLen);

          // Send BEP-10 handshake advertising ut_metadata = 1
          const extPayload = encodeBencode({
            m: { ut_metadata: 1 },
          });
          sendExtended(0, extPayload);
        }

        while (recvBuf.length >= 4) {
          const msgLen = recvBuf.readUInt32BE(0);
          if (msgLen === 0) {
            recvBuf = recvBuf.subarray(4);
            continue;
          }
          if (msgLen > 1024 * 1024) {
            failPeer();
            return;
          }
          if (recvBuf.length < 4 + msgLen) break;

          const msgId = recvBuf[4];
          const body = recvBuf.subarray(5, 4 + msgLen);
          recvBuf = recvBuf.subarray(4 + msgLen);

          if (msgId === 20 && body.length >= 1) {
            const extId = body[0];
            const payload = body.subarray(1);
            if (extId === 0) {
              try {
                const dict = decodeBencode(payload) as Record<string, BencodeValue>;
                const m = dict?.m as Record<string, BencodeValue> | undefined;
                if (m && typeof m.ut_metadata === 'number') {
                  peerUtMetadataId = m.ut_metadata;
                  metadataSize = typeof dict.metadata_size === 'number' ? dict.metadata_size : 0;
                  if (metadataSize > 0 && metadataSize < 16 * 1024 * 1024) {
                    const numPieces = Math.ceil(metadataSize / 16384);
                    metadataPieces = new Array(numPieces).fill(null);
                    for (let i = 0; i < numPieces; i++) {
                      sendExtended(
                        peerUtMetadataId,
                        encodeBencode({ msg_type: 0, piece: i })
                      );
                    }
                  } else {
                    failPeer();
                    return;
                  }
                } else {
                  failPeer();
                  return;
                }
              } catch {
                // Ignore
              }
            } else if (extId === 1 && metadataPieces.length > 0) {
              try {
                const dictEnd = findBencodeDictEnd(payload);
                if (dictEnd > 0) {
                  const hdr = decodeBencode(payload.subarray(0, dictEnd)) as Record<string, BencodeValue>;
                  const msgType = hdr?.msg_type;
                  const pieceIdx = hdr?.piece;
                  if (msgType === 1 && typeof pieceIdx === 'number' && pieceIdx >= 0 && pieceIdx < metadataPieces.length) {
                    metadataPieces[pieceIdx] = payload.subarray(dictEnd);
                    if (metadataPieces.every((p) => p !== null)) {
                      const assembled = Buffer.concat(metadataPieces as Buffer[]);
                      const digest = crypto.createHash('sha1').update(assembled).digest('hex');
                      if (digest === infoHashHex) {
                        peerFinished = true;
                        finish(assembled);
                        return;
                      }
                      failPeer();
                      return;
                    }
                  }
                }
              } catch {
                // Ignore
              }
            }
          }
        }
      });

      socket.on('timeout', failPeer);
      socket.on('error', failPeer);
      socket.on('close', failPeer);
    };

    pumpQueue();
  });
}

function findBencodeDictEnd(buf: Buffer): number {
  let depth = 0;
  let i = 0;
  while (i < buf.length) {
    const b = buf[i];
    if (b === 0x64 || b === 0x6c) {
      depth++;
      i++;
    } else if (b === 0x69) {
      const e = buf.indexOf(0x65, i + 1);
      if (e === -1) return -1;
      i = e + 1;
    } else if (b === 0x65) {
      depth--;
      i++;
      if (depth === 0) return i;
    } else if (b >= 0x30 && b <= 0x39) {
      const colon = buf.indexOf(0x3a, i);
      if (colon === -1) return -1;
      const len = Number.parseInt(buf.subarray(i, colon).toString('ascii'), 10);
      i = colon + 1 + len;
    } else {
      return -1;
    }
  }
  return -1;
}

export const BT_SUB_BLOCK_SIZE = 16384; // Standard 16 KB BitTorrent wire block size

export interface PeerWireSlot {
  slotId: number;
  status: 'idle' | 'fetching' | 'error';
  currentPiece: number | null;
  bytesTransferred: number;
  speedBps: number;
  blocksCompleted: number;
  pipelineDepth: number;
}

export interface SwarmEngineHooks {
  onPieceVerified: (pieceIndex: number, data: Buffer) => Promise<void>;
  onReadVerifiedPiece?: (pieceIndex: number) => Promise<Buffer | null>;
  onStatsTick: (stats: {
    swarmPeersFound: number;
    connectedPeers: number;
    unchokedPeers: number;
    pexPeersDiscovered: number;
    liveInFlightBytes: number;
    slots: PeerWireSlot[];
  }) => void;
}

interface ActivePeerConn {
  addr: SwarmPeerAddr;
  mode: 'tcp' | 'utp' | 'mse';
  socket: PeerTransportSocket;
  slotId: number;
  connectedAt: number;
  tcpConnected: boolean;
  handshakeDone: boolean;
  supportsExtension: boolean;
  sentInterested: boolean;
  hasAnyPiece: boolean;
  choked: boolean;
  bitfield: Uint8Array;
  inFlight: Map<string, { pieceIndex: number; begin: number; length: number; sentAt: number }>;
  pipelineDepth: number;
  windowBytes: number;
  windowStart: number;
  speedBps: number;
  bytesTransferred: number;
  blocksCompleted: number;
  currentPiece: number | null;
  recvBuf: Buffer;
  mseStage?: 'wait_pub' | 'wait_vc' | 'stream';
  msePriv?: bigint;
  mseEnc?: Rc4Cipher;
  mseDec?: Rc4Cipher;
}

/**
 * High-speed multi-peer BitTorrent swarm engine.
 * Features streaming peer discovery, TCP + BEP-29 uTP + MSE/PE transports,
 * coalesced batch request writes, 48-256 adaptive BDP pipelining, 2s straggler
 * work-stealing, Tit-for-Tat reciprocation, and worker_threads SHA-1 verification.
 */
export async function runBitTorrentSwarm(params: {
  infoHashHex: string;
  totalLength: number;
  pieceLength: number;
  pieceHashes: string[];
  requiredPieces: Set<number>;
  completedPieces: Set<number>;
  trackers: string[];
  initialPeers?: SwarmPeerAddr[];
  concurrency: number;
  strategy?: 'rarest' | 'sequential';
  getStrategy?: () => 'rarest' | 'sequential';
  getMaxAllowedPiece?: () => number;
  signal: AbortSignal;
  hooks: SwarmEngineHooks;
}): Promise<void> {
  const {
    infoHashHex,
    totalLength,
    pieceLength,
    pieceHashes,
    requiredPieces,
    completedPieces,
    trackers,
    initialPeers: preDiscoveredPeers,
    concurrency,
    strategy = 'rarest',
    getStrategy,
    getMaxAllowedPiece,
    signal,
    hooks,
  } = params;

  const currentStrategy = () => (getStrategy ? getStrategy() : strategy);

  const numPieces = pieceHashes.length || Math.ceil(totalLength / pieceLength);
  const infoHashBuf = Buffer.from(infoHashHex, 'hex');
  const peerId = Buffer.concat([Buffer.from('-VS1000-'), crypto.randomBytes(12)]);
  const maxPeers = Math.min(64, Math.max(12, concurrency * 2));
  const probePoolSize = Math.min(96, Math.max(48, maxPeers * 2));

  interface PieceState {
    index: number;
    length: number;
    numSubBlocks: number;
    receivedMask: Uint8Array; // 0 = pending, 1 = requested, 2 = received
    subBlockSentAt: Float64Array;
    receivedCount: number;
    buffer: Buffer | null;
    verifying: boolean;
  }

  const pieces = new Map<number, PieceState>();
  const partialPieces = new Set<number>();
  for (const idx of requiredPieces) {
    if (completedPieces.has(idx)) continue;
    const len = idx === numPieces - 1 ? totalLength - idx * pieceLength : pieceLength;
    if (len <= 0) continue;
    const numSubBlocks = Math.ceil(len / BT_SUB_BLOCK_SIZE);
    pieces.set(idx, {
      index: idx,
      length: len,
      numSubBlocks,
      receivedMask: new Uint8Array(numSubBlocks),
      subBlockSentAt: new Float64Array(numSubBlocks),
      receivedCount: 0,
      buffer: null,
      verifying: false,
    });
  }

  if (pieces.size === 0) return;

  const pieceAvailability = new Uint16Array(numPieces);
  let orderedPieceIndices = Array.from(pieces.keys());
  let lastStrategyApplied = currentStrategy();

  const applyStrategyOrdering = () => {
    const strat = currentStrategy();
    lastStrategyApplied = strat;
    if (getMaxAllowedPiece) {
      orderedPieceIndices = Array.from(pieces.keys()).sort((a, b) => a - b);
    } else if (strat === 'sequential') {
      const lastIdx = numPieces - 1;
      orderedPieceIndices = Array.from(pieces.keys()).sort((a, b) => {
        if (a === 0) return -1;
        if (b === 0) return 1;
        if (a === lastIdx) return -1;
        if (b === lastIdx) return 1;
        return a - b;
      });
    } else {
      orderedPieceIndices = Array.from(pieces.keys()).sort((a, b) => {
        const availA = pieceAvailability[a] || 9999;
        const availB = pieceAvailability[b] || 9999;
        if (availA !== availB) return availA - availB;
        return a - b;
      });
    }
  };
  applyStrategyOrdering();

  let totalReceivedSubBlocks = 0;
  const knownPeers: SwarmPeerAddr[] = [];
  const seenKeys = new Set<string>();
  const failedKeys = new Set<string>();
  const fallbackQueue: Array<{ addr: SwarmPeerAddr; mode: 'utp' | 'mse' }> = [];
  const retriedFallbackKeys = new Set<string>();
  const activeConns = new Set<ActivePeerConn>();
  const freeSlots: number[] = Array.from({ length: probePoolSize }, (_, i) => i + 1);
  let pexPeersDiscovered = 0;

  const addPeers = (list: SwarmPeerAddr[], fromPex = false): boolean => {
    let added = false;
    for (const p of list) {
      const k = `${p.ip}:${p.port}`;
      if (!seenKeys.has(k) && !isRestrictedIp(p.ip) && p.port > 0) {
        seenKeys.add(k);
        knownPeers.push(p);
        added = true;
        if (fromPex) pexPeersDiscovered += 1;
      }
    }
    return added;
  };

  if (preDiscoveredPeers && preDiscoveredPeers.length > 0) {
    addPeers(preDiscoveredPeers);
  }

  const pendingWrites: Promise<void>[] = [];
  let activeUploads = 0;

  return new Promise((resolve, reject) => {
    let finished = false;
    let cursor = 0;
    let initialDiscoveryDone = Boolean(preDiscoveredPeers && preDiscoveredPeers.length > 0);

    const cleanup = () => {
      clearInterval(maintTimer);
      clearTimeout(noPeerTimeout);
      signal.removeEventListener('abort', onAbort);
      for (const conn of activeConns) {
        try {
          conn.socket.destroy();
        } catch {
          // Ignore
        }
      }
      activeConns.clear();
    };

    const completeSwarm = async () => {
      if (finished) return;
      finished = true;
      cleanup();
      await Promise.allSettled(pendingWrites);
      resolve();
    };

    const failSwarm = (err: Error) => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    let everUnchoked = false;
    let lastBlockProgressAt = Date.now();
    let staleRecycleCount = 0;
    const noPeerTimeout = setTimeout(() => {
      if (!everUnchoked && pieces.size > 0 && !finished) {
        failSwarm(
          new Error(
            `Probed ${cursor}/${knownPeers.length} swarm peers over 45s (TCP + uTP + MSE), but none unchoked or served pieces (swarm likely has 0 active seeders online). Attach an HTTP WebSeed/mirror below if available.`
          )
        );
      }
    }, 45000);

    const peerHasPiece = (conn: ActivePeerConn, pieceIndex: number): boolean => {
      const byteIdx = Math.floor(pieceIndex / 8);
      if (byteIdx >= conn.bitfield.length) return false;
      const bitIdx = 7 - (pieceIndex % 8);
      return (conn.bitfield[byteIdx] & (1 << bitIdx)) !== 0;
    };

    const updateAvailabilityFromBitfield = (bitfield: Uint8Array, delta: number): boolean => {
      let hasAny = false;
      for (let i = 0; i < numPieces; i++) {
        const byteIdx = Math.floor(i / 8);
        if (byteIdx >= bitfield.length) break;
        const bitIdx = 7 - (i % 8);
        if ((bitfield[byteIdx] & (1 << bitIdx)) !== 0) {
          hasAny = true;
          pieceAvailability[i] = Math.max(0, pieceAvailability[i] + delta);
        }
      }
      return hasAny;
    };

    const safeWrite = (conn: ActivePeerConn, buf: Buffer) => {
      if (!conn.socket.destroyed && conn.socket.writable) {
        const payload = conn.mseEnc && conn.mseStage === 'stream' ? conn.mseEnc.process(buf) : buf;
        conn.socket.write(payload);
      }
    };

    const sendExtendedHandshake = (conn: ActivePeerConn) => {
      const payload = encodeBencode({
        m: { ut_pex: 1, ut_metadata: 2 },
        v: Buffer.from('VeloStream 3.0'),
      });
      const len = 2 + payload.length;
      const frame = Buffer.allocUnsafe(4 + len);
      frame.writeUInt32BE(len, 0);
      frame[4] = 20; // Extended
      frame[5] = 0; // Handshake
      payload.copy(frame, 6);
      safeWrite(conn, frame);
    };

    const broadcastHave = (pieceIndex: number) => {
      const msg = Buffer.allocUnsafe(9);
      msg.writeUInt32BE(5, 0);
      msg[4] = 4; // Have
      msg.writeUInt32BE(pieceIndex, 5);
      for (const peer of activeConns) {
        if (peer.handshakeDone && !peerHasPiece(peer, pieceIndex)) {
          safeWrite(peer, msg);
        }
      }
    };

    const pruneExternallyCompleted = () => {
      let removedAny = false;
      for (const idx of pieces.keys()) {
        if (completedPieces.has(idx)) {
          pieces.delete(idx);
          partialPieces.delete(idx);
          removedAny = true;
        }
      }
      if (pieces.size === 0) {
        void completeSwarm();
      } else if (removedAny) {
        orderedPieceIndices = orderedPieceIndices.filter((idx) => pieces.has(idx));
      }
    };

    const collectPieceRequests = (
      conn: ActivePeerConn,
      piece: PieceState,
      endgame: boolean,
      now: number,
      outFrames: Buffer[]
    ) => {
      if (piece.verifying) return;
      for (let sb = 0; sb < piece.numSubBlocks; sb++) {
        if (conn.inFlight.size >= conn.pipelineDepth) break;
        const state = piece.receivedMask[sb];
        if (state === 2) continue;

        const key = `${piece.index}:${sb}`;
        if (conn.inFlight.has(key)) continue;

        const staleOnOtherPeer = state === 1 && piece.subBlockSentAt[sb] > 0 && now - piece.subBlockSentAt[sb] > 2000;
        if (state === 1 && !endgame && !staleOnOtherPeer) continue;

        const begin = sb * BT_SUB_BLOCK_SIZE;
        const length = Math.min(BT_SUB_BLOCK_SIZE, piece.length - begin);
        piece.receivedMask[sb] = 1;
        piece.subBlockSentAt[sb] = now;
        conn.inFlight.set(key, {
          pieceIndex: piece.index,
          begin,
          length,
          sentAt: now,
        });
        conn.currentPiece = piece.index;

        const msg = Buffer.allocUnsafe(17);
        msg.writeUInt32BE(13, 0);
        msg[4] = 6; // Request
        msg.writeUInt32BE(piece.index, 5);
        msg.writeUInt32BE(begin, 9);
        msg.writeUInt32BE(length, 13);
        outFrames.push(msg);
      }
    };

    const schedulePeerRequests = (conn: ActivePeerConn) => {
      if (finished || signal.aborted || conn.choked) return;
      if (pieces.size === 0) {
        void completeSwarm();
        return;
      }

      const now = Date.now();
      const endgame = pieces.size <= Math.max(4, Math.ceil(numPieces * 0.05));
      const pendingFrames: Buffer[] = [];

      const maxAllowed = getMaxAllowedPiece ? getMaxAllowedPiece() : Infinity;

      // Step 1: Finish active partial pieces first (with 2s straggler stealing)
      for (const idx of partialPieces) {
        if (conn.inFlight.size >= conn.pipelineDepth) break;
        if (idx > maxAllowed) continue;
        const piece = pieces.get(idx);
        if (!piece) {
          partialPieces.delete(idx);
          continue;
        }
        if (peerHasPiece(conn, idx)) {
          collectPieceRequests(conn, piece, endgame, now, pendingFrames);
        }
      }

      // Step 2: Walk pre-sorted piece schedule
      for (let i = 0; i < orderedPieceIndices.length; i++) {
        if (conn.inFlight.size >= conn.pipelineDepth) break;
        const idx = orderedPieceIndices[i];
        if (idx > maxAllowed) {
          if (getMaxAllowedPiece) break;
          continue;
        }
        if (partialPieces.has(idx)) continue;
        const piece = pieces.get(idx);
        if (!piece || completedPieces.has(idx)) continue;
        if (!peerHasPiece(conn, idx)) continue;
        collectPieceRequests(conn, piece, endgame, now, pendingFrames);
      }

      // Single coalesced write syscall for the entire batch of Request frames
      if (pendingFrames.length > 0) {
        safeWrite(conn, pendingFrames.length === 1 ? pendingFrames[0] : Buffer.concat(pendingFrames));
      }
    };

    const releaseInFlight = (conn: ActivePeerConn) => {
      for (const req of conn.inFlight.values()) {
        const piece = pieces.get(req.pieceIndex);
        if (piece) {
          const sb = Math.floor(req.begin / BT_SUB_BLOCK_SIZE);
          if (piece.receivedMask[sb] === 1) {
            piece.receivedMask[sb] = 0;
            piece.subBlockSentAt[sb] = 0;
          }
        }
      }
      conn.inFlight.clear();
    };

    const sendPlaintextBtHandshake = (conn: ActivePeerConn) => {
      const reserved = Buffer.alloc(8, 0);
      reserved[5] = 0x10; // BEP-10 Extension Protocol
      reserved[7] = 0x04; // BEP-6 Fast Extension
      const hs = Buffer.concat([
        Buffer.from([19]),
        Buffer.from('BitTorrent protocol'),
        reserved,
        infoHashBuf,
        peerId,
      ]);
      safeWrite(conn, hs);
    };

    const connectPeer = (addr: SwarmPeerAddr, slotId: number, mode: 'tcp' | 'utp' | 'mse') => {
      if (finished || signal.aborted) {
        freeSlots.push(slotId);
        return;
      }

      let socket: PeerTransportSocket;
      if (mode === 'utp') {
        socket = createUtpConnection(addr.ip, addr.port, 2800);
      } else {
        const tcp = net.createConnection({ host: addr.ip, port: addr.port });
        tcp.setNoDelay(true);
        tcp.setTimeout(2800);
        socket = tcp;
      }

      const conn: ActivePeerConn = {
        addr,
        mode,
        socket,
        slotId,
        connectedAt: Date.now(),
        tcpConnected: false,
        handshakeDone: false,
        supportsExtension: false,
        sentInterested: false,
        hasAnyPiece: false,
        choked: true,
        bitfield: new Uint8Array(Math.ceil(numPieces / 8)),
        inFlight: new Map(),
        pipelineDepth: 48,
        windowBytes: 0,
        windowStart: Date.now(),
        speedBps: 0,
        bytesTransferred: 0,
        blocksCompleted: 0,
        currentPiece: null,
        recvBuf: Buffer.alloc(0),
        mseStage: mode === 'mse' ? 'wait_pub' : undefined,
      };
      activeConns.add(conn);

      const dropPeer = () => {
        if (!activeConns.has(conn)) return;
        activeConns.delete(conn);
        updateAvailabilityFromBitfield(conn.bitfield, -1);
        releaseInFlight(conn);
        freeSlots.push(conn.slotId);
        const key = `${addr.ip}:${addr.port}`;
        failedKeys.add(key);

        // Queue fallback transport once per address when plain TCP drops before completing handshake
        if (mode === 'tcp' && !conn.handshakeDone && !retriedFallbackKeys.has(key)) {
          retriedFallbackKeys.add(key);
          if (conn.tcpConnected) {
            fallbackQueue.push({ addr, mode: 'mse' });
          } else {
            fallbackQueue.push({ addr, mode: 'utp' });
          }
        }

        try {
          socket.destroy();
        } catch {
          // Ignore
        }
        fillPeerSlots();
      };

      socket.on('connect', () => {
        conn.tcpConnected = true;
        socket.setTimeout(15000);
        if (mode === 'mse') {
          const { priv, pubBuf } = createMseClientKeypair();
          conn.msePriv = priv;
          if (!socket.destroyed && socket.writable) {
            socket.write(pubBuf);
          }
        } else {
          sendPlaintextBtHandshake(conn);
        }
      });

      socket.on('data', (rawChunk: Buffer) => {
        if (finished || signal.aborted) {
          dropPeer();
          return;
        }

        let chunk = rawChunk;
        if (mode === 'mse' && conn.mseStage !== 'stream') {
          if (conn.mseStage === 'wait_pub') {
            conn.recvBuf = Buffer.concat([conn.recvBuf, rawChunk]);
            if (conn.recvBuf.length < 96 || !conn.msePriv) return;
            const peerPub = conn.recvBuf.subarray(0, 96);
            const leftover = conn.recvBuf.subarray(96);
            const ciphers = deriveMseSessionCiphers(conn.msePriv, peerPub, infoHashBuf);
            conn.mseEnc = ciphers.enc;
            conn.mseDec = ciphers.dec;

            const step3Plain = Buffer.alloc(8 + 4 + 2 + 2, 0);
            step3Plain.writeUInt32BE(0x00000002, 8); // RC4 crypto_provide
            const step3Enc = conn.mseEnc.process(step3Plain);
            const packet = Buffer.concat([ciphers.req1, ciphers.req2xor3, step3Enc]);
            if (!socket.destroyed && socket.writable) {
              socket.write(packet);
            }
            conn.mseStage = 'wait_vc';
            conn.recvBuf = leftover.length > 0 ? conn.mseDec.process(leftover) : Buffer.alloc(0);
          } else if (conn.mseStage === 'wait_vc' && conn.mseDec) {
            conn.recvBuf = Buffer.concat([conn.recvBuf, conn.mseDec.process(rawChunk)]);
          }

          if (conn.mseStage === 'wait_vc') {
            if (conn.recvBuf.length < 14) return;
            const vcIdx = conn.recvBuf.indexOf(Buffer.alloc(8, 0));
            if (vcIdx === -1) {
              if (conn.recvBuf.length > 600) dropPeer();
              return;
            }
            if (conn.recvBuf.length < vcIdx + 14) return;
            const padLen = conn.recvBuf.readUInt16BE(vcIdx + 12);
            const totalOffset = vcIdx + 14 + padLen;
            if (conn.recvBuf.length < totalOffset) return;
            conn.mseStage = 'stream';
            conn.recvBuf = conn.recvBuf.subarray(totalOffset);
            chunk = Buffer.alloc(0);
            sendPlaintextBtHandshake(conn);
          } else {
            return;
          }
        } else if (mode === 'mse' && conn.mseStage === 'stream' && conn.mseDec) {
          chunk = conn.mseDec.process(rawChunk);
        }

        if (chunk.length > 0) {
          conn.recvBuf = Buffer.concat([conn.recvBuf, chunk]);
        }

        if (!conn.handshakeDone) {
          if (conn.recvBuf.length < 68) return;
          const pstrlen = conn.recvBuf[0];
          const hsLen = 49 + pstrlen;
          if (conn.recvBuf.length < hsLen) return;
          if (!conn.recvBuf.subarray(28, 48).equals(infoHashBuf)) {
            dropPeer();
            return;
          }
          conn.supportsExtension = (conn.recvBuf[25] & 0x10) !== 0;
          conn.handshakeDone = true;
          conn.recvBuf = conn.recvBuf.subarray(hsLen);

          if (conn.supportsExtension) {
            sendExtendedHandshake(conn);
          }
          // Send Interested (id = 2) + Unchoke (id = 1) for Tit-for-Tat friendliness
          safeWrite(conn, Buffer.from([0, 0, 0, 1, 2, 0, 0, 0, 1, 1]));
          conn.sentInterested = true;
        }

        while (conn.recvBuf.length >= 4) {
          const msgLen = conn.recvBuf.readUInt32BE(0);
          if (msgLen === 0) {
            conn.recvBuf = conn.recvBuf.subarray(4);
            continue;
          }
          if (msgLen > 4 * 1024 * 1024) {
            dropPeer();
            return;
          }
          if (conn.recvBuf.length < 4 + msgLen) break;

          const msgId = conn.recvBuf[4];
          const body = conn.recvBuf.subarray(5, 4 + msgLen);
          conn.recvBuf = conn.recvBuf.subarray(4 + msgLen);

          switch (msgId) {
            case 0: // Choke
              conn.choked = true;
              releaseInFlight(conn);
              break;
            case 1: // Unchoke
              conn.choked = false;
              everUnchoked = true;
              schedulePeerRequests(conn);
              break;
            case 4: // Have
              if (body.length >= 4) {
                const idx = body.readUInt32BE(0);
                const byteIdx = Math.floor(idx / 8);
                if (byteIdx < conn.bitfield.length) {
                  const mask = 1 << (7 - (idx % 8));
                  if ((conn.bitfield[byteIdx] & mask) === 0) {
                    conn.bitfield[byteIdx] |= mask;
                    if (idx < numPieces) pieceAvailability[idx] += 1;
                    conn.hasAnyPiece = true;
                    if (!conn.sentInterested) {
                      safeWrite(conn, Buffer.from([0, 0, 0, 1, 2]));
                      conn.sentInterested = true;
                    }
                  }
                }
                schedulePeerRequests(conn);
              }
              break;
            case 5: // Bitfield
              updateAvailabilityFromBitfield(conn.bitfield, -1);
              body.copy(conn.bitfield, 0, 0, Math.min(body.length, conn.bitfield.length));
              conn.hasAnyPiece = updateAvailabilityFromBitfield(conn.bitfield, 1);
              if (conn.hasAnyPiece) {
                safeWrite(conn, Buffer.from([0, 0, 0, 1, 2]));
                conn.sentInterested = true;
              }
              schedulePeerRequests(conn);
              break;
            case 6: // Peer Request (Tit-for-Tat reciprocal upload)
              if (body.length >= 12 && hooks.onReadVerifiedPiece && activeUploads < 8) {
                const reqPiece = body.readUInt32BE(0);
                const reqBegin = body.readUInt32BE(4);
                const reqLen = body.readUInt32BE(8);
                if (completedPieces.has(reqPiece) && reqLen > 0 && reqLen <= 32768) {
                  activeUploads++;
                  void hooks
                    .onReadVerifiedPiece(reqPiece)
                    .then((buf) => {
                      if (buf && reqBegin + reqLen <= buf.length && !conn.socket.destroyed) {
                        const header = Buffer.allocUnsafe(13);
                        header.writeUInt32BE(9 + reqLen, 0);
                        header[4] = 7;
                        header.writeUInt32BE(reqPiece, 5);
                        header.writeUInt32BE(reqBegin, 9);
                        safeWrite(conn, Buffer.concat([header, buf.subarray(reqBegin, reqBegin + reqLen)]));
                      }
                    })
                    .catch(() => {})
                    .finally(() => {
                      activeUploads = Math.max(0, activeUploads - 1);
                    });
                }
              }
              break;
            case 14: // Have All (BEP-6)
              updateAvailabilityFromBitfield(conn.bitfield, -1);
              conn.bitfield.fill(0xff);
              updateAvailabilityFromBitfield(conn.bitfield, 1);
              conn.hasAnyPiece = true;
              safeWrite(conn, Buffer.from([0, 0, 0, 1, 2]));
              conn.sentInterested = true;
              schedulePeerRequests(conn);
              break;
            case 15: // Have None (BEP-6)
              updateAvailabilityFromBitfield(conn.bitfield, -1);
              conn.bitfield.fill(0x00);
              conn.hasAnyPiece = false;
              break;
            case 20: // Extended (BEP-10 / BEP-11 ut_pex)
              if (body.length >= 2 && body[0] === 1) {
                try {
                  const pexDict = decodeBencode(body.subarray(1)) as Record<string, BencodeValue>;
                  if (pexDict && Buffer.isBuffer(pexDict.added)) {
                    const added = pexDict.added;
                    const pexList: SwarmPeerAddr[] = [];
                    for (let i = 0; i + 6 <= added.length; i += 6) {
                      const ip = `${added[i]}.${added[i + 1]}.${added[i + 2]}.${added[i + 3]}`;
                      const port = added.readUInt16BE(i + 4);
                      if (port > 0 && !isRestrictedIp(ip)) {
                        pexList.push({ ip, port, source: 'dht' });
                      }
                    }
                    if (pexList.length > 0) {
                      addPeers(pexList, true);
                      fillPeerSlots();
                    }
                  }
                } catch {
                  // Ignore malformed PEX payload
                }
              }
              break;
            case 7: // Piece block
              if (body.length >= 8) {
                const pieceIndex = body.readUInt32BE(0);
                const begin = body.readUInt32BE(4);
                const blockData = body.subarray(8);
                const sb = Math.floor(begin / BT_SUB_BLOCK_SIZE);
                const key = `${pieceIndex}:${sb}`;
                conn.inFlight.delete(key);

                conn.bytesTransferred += blockData.length;
                conn.windowBytes += blockData.length;
                conn.blocksCompleted += 1;
                lastBlockProgressAt = Date.now();

                const piece = pieces.get(pieceIndex);
                if (piece && !completedPieces.has(pieceIndex) && piece.receivedMask[sb] !== 2) {
                  if (!piece.buffer) {
                    piece.buffer = Buffer.allocUnsafe(piece.length);
                  }
                  const copyLen = Math.min(blockData.length, piece.length - begin);
                  if (copyLen > 0) {
                    blockData.copy(piece.buffer, begin, 0, copyLen);
                  }
                  piece.receivedMask[sb] = 2;
                  piece.receivedCount += 1;
                  totalReceivedSubBlocks += 1;
                  partialPieces.add(pieceIndex);

                  if (piece.receivedCount >= piece.numSubBlocks && !piece.verifying) {
                    piece.verifying = true;
                    const pieceBuf = piece.buffer;
                    piece.buffer = null;
                    const expectedHash = pieceHashes[pieceIndex];

                    const verifyTask = (async () => {
                      const actualHash = expectedHash ? await sha1Pool.hashAsync(pieceBuf) : null;
                      if (finished || signal.aborted) return;

                      if (!expectedHash || actualHash === expectedHash) {
                        pieces.delete(pieceIndex);
                        partialPieces.delete(pieceIndex);
                        completedPieces.add(pieceIndex);
                        await hooks.onPieceVerified(pieceIndex, pieceBuf);
                        broadcastHave(pieceIndex);

                        if (pieces.size === 0) {
                          void completeSwarm();
                        }
                      } else {
                        totalReceivedSubBlocks = Math.max(0, totalReceivedSubBlocks - piece.receivedCount);
                        piece.receivedMask.fill(0);
                        piece.subBlockSentAt.fill(0);
                        piece.receivedCount = 0;
                        piece.verifying = false;
                        partialPieces.delete(pieceIndex);
                        for (const c of activeConns) {
                          if (!c.choked && c.handshakeDone) schedulePeerRequests(c);
                        }
                      }
                    })();
                    pendingWrites.push(verifyTask);
                  }
                } else if (completedPieces.has(pieceIndex)) {
                  pieces.delete(pieceIndex);
                  partialPieces.delete(pieceIndex);
                  if (pieces.size === 0) {
                    void completeSwarm();
                    return;
                  }
                }

                schedulePeerRequests(conn);
              }
              break;
            default:
              break;
          }
        }
      });

      socket.on('timeout', dropPeer);
      socket.on('error', dropPeer);
      socket.on('close', dropPeer);
    };

    const fillPeerSlots = () => {
      if (finished || signal.aborted) return;
      const targetActive = everUnchoked ? maxPeers : probePoolSize;
      while (freeSlots.length > 0 && activeConns.size < targetActive) {
        if (cursor < knownPeers.length) {
          const addr = knownPeers[cursor++];
          const key = `${addr.ip}:${addr.port}`;
          if (failedKeys.has(key)) continue;
          const slotId = freeSlots.shift()!;
          connectPeer(addr, slotId, 'tcp');
        } else if (fallbackQueue.length > 0) {
          const item = fallbackQueue.shift()!;
          const slotId = freeSlots.shift()!;
          connectPeer(item.addr, slotId, item.mode);
        } else {
          break;
        }
      }
    };

    if (preDiscoveredPeers && preDiscoveredPeers.length > 0) {
      fillPeerSlots();
    } else {
      // Stream peers into active sockets immediately as each tracker/DHT responds
      void discoverSwarmPeers(trackers, infoHashHex, peerId, (batch) => {
        if (finished || signal.aborted) return;
        if (addPeers(batch)) fillPeerSlots();
      }).then(() => {
        initialDiscoveryDone = true;
        if (knownPeers.length === 0 && !finished && !signal.aborted) {
          failSwarm(
            new Error(
              'No active BitTorrent peers responded on UDP/HTTP trackers or DHT for this infoHash.'
            )
          );
        }
      });
    }

    let lastReannounce = Date.now();
    let lastRarestSort = Date.now();
    const maintTimer = setInterval(() => {
      if (finished || signal.aborted) return;
      pruneExternallyCompleted();
      if (finished) return;

      const now = Date.now();
      const activeStrategy = currentStrategy();
      if (activeStrategy !== lastStrategyApplied || (activeStrategy === 'rarest' && now - lastRarestSort > 2500)) {
        lastRarestSort = now;
        applyStrategyOrdering();
      }

      const staleDurationMs = now - lastBlockProgressAt;
      const swarmStalled = everUnchoked && staleDurationMs > 8000 && pieces.size > 0;

      // Hard stall protection: if 0 blocks arrive for 60s after progress began, fail cleanly rather than hanging at 0 B/s
      if (everUnchoked && staleDurationMs > 60000 && pieces.size > 0) {
        const donePct = Math.round(((numPieces - pieces.size) / Math.max(1, numPieces)) * 100);
        failSwarm(
          new Error(
            `Swarm stalled at ${donePct}% for 60s (0 seeders serving remaining ${pieces.size} pieces). Click Resume to retry or attach an HTTP WebSeed mirror.`
          )
        );
        return;
      }

      const slots: PeerWireSlot[] = [];
      const toRotate: ActivePeerConn[] = [];

      let unchokedCount = 0;
      for (const conn of activeConns) {
        const elapsed = Math.max(0.25, (now - conn.windowStart) / 1000);
        const instant = conn.windowBytes / elapsed;
        conn.speedBps = Math.round(conn.speedBps * 0.35 + instant * 0.65);
        if (elapsed >= 1.0) {
          conn.windowBytes = 0;
          conn.windowStart = now;
        }
        if (!conn.choked) {
          unchokedCount++;
          // Aggressive adaptive BDP pipeline scaling (48 -> 256 in-flight 16 KB blocks)
          if (conn.speedBps > 10 * 1024 * 1024) conn.pipelineDepth = 256;
          else if (conn.speedBps > 4 * 1024 * 1024) conn.pipelineDepth = 160;
          else if (conn.speedBps > 1500 * 1024) conn.pipelineDepth = 96;
          else if (conn.speedBps > 512 * 1024) conn.pipelineDepth = 64;
          else conn.pipelineDepth = 48;
        }

        // Rotate dead, choked, 0%-piece, or stalled peers — including after initial peer cursor finishes when swarm is stalled
        const ageMs = now - conn.connectedAt;
        const hasUntried = cursor < knownPeers.length || fallbackQueue.length > 0;
        const deadOrStalled =
          (!conn.handshakeDone && ageMs > 3000) ||
          (conn.handshakeDone && !conn.hasAnyPiece && ageMs > 2000) ||
          (conn.choked && ageMs > (conn.hasAnyPiece ? 7000 : 3500)) ||
          (!conn.choked && ageMs > 8000 && conn.speedBps < 4096 && (unchokedCount > 4 || swarmStalled));

        if ((hasUntried || swarmStalled) && deadOrStalled) {
          toRotate.push(conn);
          continue;
        }

        // Clear stale in-flight requests after 2.5s so slow laggers release blocks immediately
        for (const [k, req] of conn.inFlight.entries()) {
          if (now - req.sentAt > 2500) {
            conn.inFlight.delete(k);
            const p = pieces.get(req.pieceIndex);
            if (p) {
              const sb = Math.floor(req.begin / BT_SUB_BLOCK_SIZE);
              if (p.receivedMask[sb] === 1) {
                p.receivedMask[sb] = 0;
                p.subBlockSentAt[sb] = 0;
              }
            }
          }
        }
        if (!conn.choked && conn.inFlight.size < conn.pipelineDepth) {
          schedulePeerRequests(conn);
        }

        slots.push({
          slotId: conn.slotId,
          status: !conn.choked && conn.inFlight.size > 0 ? 'fetching' : 'idle',
          currentPiece: conn.currentPiece,
          bytesTransferred: conn.bytesTransferred,
          speedBps: conn.speedBps,
          blocksCompleted: conn.blocksCompleted,
          pipelineDepth: conn.pipelineDepth,
        });
      }

      for (const staleConn of toRotate) {
        activeConns.delete(staleConn);
        updateAvailabilityFromBitfield(staleConn.bitfield, -1);
        releaseInFlight(staleConn);
        freeSlots.push(staleConn.slotId);
        if (staleConn.mode === 'tcp' && !staleConn.handshakeDone) {
          const key = `${staleConn.addr.ip}:${staleConn.addr.port}`;
          if (!retriedFallbackKeys.has(key)) {
            retriedFallbackKeys.add(key);
            fallbackQueue.push({ addr: staleConn.addr, mode: staleConn.tcpConnected ? 'mse' : 'utp' });
          }
        }
        try {
          staleConn.socket.destroy();
        } catch {
          // Ignore
        }
      }

      // If stalled and candidate pool ran dry, recycle peer list & re-announce to revive swarm without getting stuck
      if (swarmStalled && cursor >= knownPeers.length && fallbackQueue.length === 0 && now - lastReannounce > 10000) {
        lastReannounce = now;
        if (staleRecycleCount < 3 && knownPeers.length > 0) {
          staleRecycleCount++;
          failedKeys.clear();
          cursor = 0;
        }
        void discoverSwarmPeers(trackers, infoHashHex, peerId, (batch) => {
          if (!finished && !signal.aborted && addPeers(batch)) {
            fillPeerSlots();
          }
        });
      }

      if (toRotate.length > 0) {
        fillPeerSlots();
      }

      const liveInFlightBytes = totalReceivedSubBlocks * BT_SUB_BLOCK_SIZE;

      hooks.onStatsTick({
        swarmPeersFound: knownPeers.length,
        connectedPeers: activeConns.size,
        unchokedPeers: unchokedCount,
        pexPeersDiscovered,
        liveInFlightBytes,
        slots,
      });

      if (
        initialDiscoveryDone &&
        (activeConns.size < Math.min(12, maxPeers) || (unchokedCount === 0 && swarmStalled)) &&
        now - lastReannounce > 12000
      ) {
        lastReannounce = now;
        void discoverSwarmPeers(trackers, infoHashHex, peerId, (batch) => {
          if (!finished && !signal.aborted && addPeers(batch)) {
            fillPeerSlots();
          }
        });
      }
    }, 500);
  });
}
