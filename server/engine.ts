import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type {
  AppSnapshot,
  BlockInfo,
  CacheEntry,
  CacheStats,
  DownloadJobView,
  EngineConfig,
  JobSourceType,
  PieceStrategy,
  RuntimeEnvironmentInfo,
  SampleSource,
  TorrentFileEntry,
  WorkerLane,
} from '../src/types.ts';
import {
  discoverSwarmPeers,
  fetchMagnetMetadataFromPeers,
  runBitTorrentSwarm,
} from './bittorrent.ts';
import {
  resolveConfinedCachePath,
  resolveConfinedRelativePath,
  sanitizeDownloadFilename,
  validateOutboundUrl,
} from './security.ts';
import { sha1Pool } from './sha1Pool.ts';
import { parseInfoDictBuffer, parseMagnetUri, parseTorrentBuffer } from './torrent.ts';

const CACHE_DIR = path.resolve(process.cwd(), '.cloud-cache');
const DOWNLOADS_DIR = path.resolve(process.cwd(), 'downloads');
const HOST_USER_DOWNLOADS = path.join(os.homedir(), 'Downloads');
const HAS_HOST_DOWNLOADS = (() => {
  try {
    return fs.existsSync(HOST_USER_DOWNLOADS) && fs.statSync(HOST_USER_DOWNLOADS).isDirectory();
  } catch {
    return false;
  }
})();
const USER_DOWNLOADS_SUBDIR = HAS_HOST_DOWNLOADS ? path.join(HOST_USER_DOWNLOADS, 'VeloStream') : null;
const INDEX_PATH = path.resolve(CACHE_DIR, 'index.json');
const JOBS_PATH = path.resolve(CACHE_DIR, 'jobs.json');
const MAX_ALLOWED_FILE_BYTES = 450 * 1024 * 1024 * 1024; // 450 GB ceiling, governed by statfs
const MAX_VISUAL_BLOCKS = 400;
const MAX_REDIRECTS = 5;
const MAX_INDEXED_PIECE_HASHES = 25000;

function detectContainerMemoryStorageLimit(): number | null {
  if (os.platform() !== 'linux' || HAS_HOST_DOWNLOADS) return null;
  const candidates = ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes'];
  for (const p of candidates) {
    try {
      const raw = fs.readFileSync(p, 'utf8').trim();
      if (raw && raw !== 'max') {
        const bytes = Number.parseInt(raw, 10);
        if (Number.isFinite(bytes) && bytes > 512 * 1024 * 1024 && bytes < 32 * 1024 * 1024 * 1024) {
          // Leave ~1.2 GB headroom for Node/Vite/Chromium OS processes inside RAM-backed cloud containers
          return Math.max(256 * 1024 * 1024, bytes - 1200 * 1024 * 1024);
        }
      }
    } catch {
      // Ignore missing cgroup path
    }
  }
  return null;
}

const CLOUD_CONTAINER_SAFE_BYTES = detectContainerMemoryStorageLimit();
const RUNTIME_ENV_INFO: RuntimeEnvironmentInfo = {
  isCloudContainer: CLOUD_CONTAINER_SAFE_BYTES !== null,
  maxContainerStorageBytes: CLOUD_CONTAINER_SAFE_BYTES,
  localSaveDir: USER_DOWNLOADS_SUBDIR || DOWNLOADS_DIR,
};

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 96, keepAliveMsecs: 15000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 96, keepAliveMsecs: 15000 });

export const CURATED_SAMPLES: SampleSource[] = [
  {
    id: 'alpine-iso',
    name: 'Alpine Linux 3.21 Standard ISO (x86_64)',
    description: 'Official Alpine Linux CDN release ideal for multi-connection 512 KB block acceleration.',
    sourceType: 'url',
    url: 'https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/x86_64/alpine-standard-3.21.3-x86_64.iso',
    approxSizeLabel: '228 MB',
  },
  {
    id: 'alpine-virt',
    name: 'Alpine Linux 3.21 Virtual ISO (x86_64)',
    description: 'Compact virtualized ISO release for rapid multi-stream block benchmarking and cloud cache verification.',
    sourceType: 'url',
    url: 'https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/x86_64/alpine-virt-3.21.3-x86_64.iso',
    approxSizeLabel: '64 MB',
  },
  {
    id: 'ubuntu-mini',
    name: 'Ubuntu 24.04.2 Netboot Mini ISO',
    description: 'Canonical global mirror supporting parallel HTTP byte-range block requests.',
    sourceType: 'url',
    url: 'https://archive.ubuntu.com/ubuntu/dists/noble/main/installer-amd64/current/legacy-images/netboot/mini.iso',
    approxSizeLabel: '98 MB',
  },
  {
    id: 'cloudflare-50mb',
    name: 'Cloudflare Edge 50 MB Multi-Range Payload',
    description: 'High-throughput CDN test payload demonstrating 16–32 concurrent block connections vs single stream.',
    sourceType: 'url',
    url: 'https://speed.cloudflare.com/__down?bytes=52428800',
    approxSizeLabel: '50 MB',
  },
];

interface PieceCachePointer {
  cacheKey: string;
  fileIndex: number | null; // null for single-file .bin, number for multi-file _f<idx>.bin
  offsetInFile: number;
  length: number;
}

interface PersistedJobRecord {
  id: string;
  name: string;
  infoHash: string;
  cacheKey: string;
  sourceType: JobSourceType;
  sourceUrl: string | null;
  webSeeds: string[];
  trackers: string[];
  files: TorrentFileEntry[];
  pieceLength: number;
  pieceHashes: string[];
  status: DownloadJobView['status'];
  strategy: PieceStrategy;
  totalBytes: number;
  selectedBytes: number;
  downloadedBytes: number;
  blockSize: number;
  totalBlocksExact: number;
  completedBlocksExact: number;
  concurrency: number;
  blockCacheHits: number;
  peakSpeedBps: number;
  singleStreamBaselineBps: number;
  cacheHit: boolean;
  cacheLookupMs: number | null;
  verifiedPieces: number;
  totalPieces: number;
  completedPieces: number[];
  rangeSupported: boolean;
  directStreamOnly?: boolean;
  errorMessage: string | null;
  statusNote: string | null;
  createdAt: number;
  completedAt: number | null;
  finalPath: string | null;
  partPath: string | null;
  httpResumeOffset?: number;
}

interface InternalWorker extends WorkerLane {
  windowBytes: number;
  windowStart: number;
}

interface InternalJob {
  id: string;
  name: string;
  infoHash: string;
  cacheKey: string;
  sourceType: JobSourceType;
  sourceUrl: string | null;
  webSeeds: string[];
  verifiedMirrors: string[];
  trackers: string[];
  files: TorrentFileEntry[];
  pieceLength: number;
  pieceHashes: string[];
  status: DownloadJobView['status'];
  strategy: PieceStrategy;
  totalBytes: number;
  selectedBytes: number;
  downloadedBytes: number;
  blockSize: number;
  totalBlocksExact: number;
  completedBlocksExact: number;
  concurrency: number;
  swarmPeersFound: number;
  connectedPeers: number;
  unchokedPeers: number;
  pexPeersDiscovered: number;
  blockCacheHits: number;
  speedBps: number;
  peakSpeedBps: number;
  singleStreamBaselineBps: number;
  etaSeconds: number | null;
  cacheHit: boolean;
  cacheLookupMs: number | null;
  verifiedPieces: number;
  totalPieces: number;
  completedPieces: Set<number>;
  rangeSupported: boolean;
  directStreamOnly: boolean;
  errorMessage: string | null;
  statusNote: string | null;
  createdAt: number;
  startedAt: number;
  completedAt: number | null;
  blocks: BlockInfo[];
  workers: InternalWorker[];
  history: DownloadJobView['history'];
  abortController: AbortController | null;
  activeRunPromise?: Promise<void> | null;
  partPath: string | null;
  finalPath: string | null;
  activeUrl: string | null;
  httpResumeOffset: number;
}

interface HttpResponseMeta {
  finalUrl: string;
  statusCode: number;
  contentLength: number;
  acceptRanges: boolean;
}

async function getDirectoryUsedBytes(dir: string, excludePrefix?: string): Promise<number> {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    let total = 0;
    for (const e of entries) {
      if (excludePrefix && e.name.startsWith(excludePrefix)) continue;
      const full = path.join(dir, e.name);
      if (e.isFile()) {
        const st = await fsp.stat(full);
        total += st.size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

async function ensureDiskHeadroom(requiredBytes: number, existingCacheKey?: string): Promise<void> {
  if (requiredBytes > MAX_ALLOWED_FILE_BYTES) {
    throw new Error(
      `Selected payload (${(requiredBytes / (1024 * 1024 * 1024)).toFixed(2)} GB) exceeds the 450 GB ceiling.`
    );
  }
  if (CLOUD_CONTAINER_SAFE_BYTES !== null) {
    const usedCache = await getDirectoryUsedBytes(CACHE_DIR, existingCacheKey);
    const remainingContainer = Math.max(0, CLOUD_CONTAINER_SAFE_BYTES - usedCache);
    if (requiredBytes > remainingContainer) {
      const gbReq = (requiredBytes / (1024 * 1024 * 1024)).toFixed(2);
      const gbAvail = (remainingContainer / (1024 * 1024 * 1024)).toFixed(2);
      throw new Error(
        `Cloud preview container only has ${gbAvail} GB RAM-backed temp storage left (cannot hold ${gbReq} GB without crashing mid-download). Run locally with Start VeloStream.bat / start-velostream.sh to download directly to your PC drive.`
      );
    }
  }
  try {
    const stat = await fsp.statfs(CACHE_DIR);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    const reserve = 4 * 1024 * 1024 * 1024;
    if (requiredBytes + reserve > freeBytes) {
      throw new Error(
        `Insufficient disk space for ${(requiredBytes / (1024 * 1024 * 1024)).toFixed(2)} GB (${(freeBytes / (1024 * 1024 * 1024)).toFixed(1)} GB available). Deselect large files in Block Inspector → Torrent File Manifest.`
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('Insufficient disk space')) {
      throw err;
    }
  }
}

const http2Sessions = new Map<string, Promise<http2.ClientHttp2Session | null>>();

async function getHttp2Session(originUrl: string): Promise<http2.ClientHttp2Session | null> {
  let origin: string;
  try {
    const u = await validateOutboundUrl(originUrl);
    if (u.protocol !== 'https:') return null;
    origin = u.origin;
  } catch {
    return null;
  }

  const existing = http2Sessions.get(origin);
  if (existing) {
    const sess = await existing;
    if (sess && !sess.closed && !sess.destroyed) return sess;
    http2Sessions.delete(origin);
  }

  const pending = new Promise<http2.ClientHttp2Session | null>((resolve) => {
    let settled = false;
    const finish = (s: http2.ClientHttp2Session | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(s);
    };

    const timer = setTimeout(() => {
      finish(null);
    }, 1800);

    try {
      const client = http2.connect(origin, { ALPNProtocols: ['h2', 'http/1.1'] });
      client.setTimeout(15000, () => {
        http2Sessions.delete(origin);
        try {
          client.destroy();
        } catch {
          // Ignore
        }
        finish(null);
      });
      client.on('connect', () => {
        const sock = client.socket as { alpnProtocol?: string } | undefined;
        if (sock?.alpnProtocol === 'h2') {
          finish(client);
        } else {
          client.close();
          finish(null);
        }
      });
      client.on('goaway', () => {
        http2Sessions.delete(origin);
        try {
          client.close();
        } catch {
          // Ignore
        }
        finish(null);
      });
      client.on('error', () => {
        http2Sessions.delete(origin);
        finish(null);
      });
      client.on('close', () => {
        http2Sessions.delete(origin);
      });
    } catch {
      finish(null);
    }
  });

  http2Sessions.set(origin, pending);
  return pending;
}

async function fetchRangeBody(
  initialUrl: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  onChunk?: (chunk: Buffer) => void
): Promise<{ statusCode: number; body: Buffer }> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = await validateOutboundUrl(currentUrl);
    const h2 = parsed.protocol === 'https:' ? await getHttp2Session(parsed.origin) : null;

    if (h2 && !h2.closed && !h2.destroyed) {
      try {
        const res = await new Promise<{ statusCode: number; location?: string; body: Buffer }>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error('Aborted'));
            return;
          }
          let settled = false;
          const h2Headers: http2.OutgoingHttpHeaders = {
            ':method': 'GET',
            ':path': `${parsed.pathname}${parsed.search}`,
            'user-agent': 'VeloStream-BlockAccelerator/3.0',
            ...headers,
          };
          const req = h2.request(h2Headers);
          const chunks: Buffer[] = [];
          let statusCode = 0;
          let location: string | undefined;
          let stallTimer: NodeJS.Timeout | null = null;

          const clearWatchdogs = () => {
            if (stallTimer) {
              clearTimeout(stallTimer);
              stallTimer = null;
            }
            signal.removeEventListener('abort', onAbort);
          };

          const finishErr = (err: Error) => {
            if (settled) return;
            settled = true;
            clearWatchdogs();
            reject(err);
          };

          const resetStallTimer = (ms: number) => {
            if (stallTimer) clearTimeout(stallTimer);
            stallTimer = setTimeout(() => {
              try {
                req.close(http2.constants.NGHTTP2_CANCEL);
              } catch {
                // Ignore
              }
              finishErr(new Error('HTTP/2 stream stalled.'));
            }, ms);
          };

          const onAbort = () => {
            try {
              req.close(http2.constants.NGHTTP2_CANCEL);
            } catch {
              // Ignore
            }
            finishErr(new Error('Aborted'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
          resetStallTimer(8000);

          req.on('response', (respHeaders) => {
            resetStallTimer(6000);
            statusCode = Number(respHeaders[':status'] ?? 0);
            if (typeof respHeaders.location === 'string') {
              location = respHeaders.location;
            }
          });
          req.on('data', (c: Buffer) => {
            resetStallTimer(6000);
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
            chunks.push(buf);
            if (onChunk && statusCode >= 200 && statusCode < 300) onChunk(buf);
          });
          req.on('end', () => {
            if (settled) return;
            settled = true;
            clearWatchdogs();
            resolve({ statusCode, location, body: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks) });
          });
          req.on('error', (err) => finishErr(err));
          req.on('close', () => finishErr(new Error('HTTP/2 stream closed prematurely.')));
          req.end();
        });

        if (res.statusCode >= 300 && res.statusCode < 400 && res.location) {
          currentUrl = new URL(res.location, parsed).toString();
          continue;
        }
        return { statusCode: res.statusCode, body: res.body };
      } catch (err) {
        if (signal.aborted) throw err;
        // Fall through cleanly to HTTP/1.1 keep-alive
      }
    }

    const { res } = await requestWithSafeRedirects(currentUrl, 'GET', headers, signal);
    const statusCode = res.statusCode ?? 0;
    const chunks: Buffer[] = [];
    let http1StallTimer: NodeJS.Timeout | null = null;
    const resetHttp1Stall = () => {
      if (http1StallTimer) clearTimeout(http1StallTimer);
      http1StallTimer = setTimeout(() => {
        res.destroy(new Error('HTTP stream stalled.'));
      }, 6500);
    };
    const onBodyAbort = () => res.destroy(new Error('Aborted'));
    signal.addEventListener('abort', onBodyAbort, { once: true });
    resetHttp1Stall();
    try {
      for await (const raw of res) {
        if (signal.aborted) {
          res.destroy();
          throw new Error('Aborted');
        }
        resetHttp1Stall();
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        chunks.push(buf);
        if (onChunk && statusCode >= 200 && statusCode < 300) onChunk(buf);
      }
    } finally {
      if (http1StallTimer) clearTimeout(http1StallTimer);
      signal.removeEventListener('abort', onBodyAbort);
    }
    return { statusCode, body: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks) };
  }

  throw new Error('Too many upstream redirects.');
}

async function requestWithSafeRedirects(
  initialUrl: string,
  method: 'HEAD' | 'GET',
  headers: Record<string, string>,
  signal?: AbortSignal
): Promise<{ res: http.IncomingMessage; finalUrl: string }> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = await validateOutboundUrl(currentUrl);
    const client = parsed.protocol === 'https:' ? https : http;
    const agent = parsed.protocol === 'https:' ? httpsAgent : httpAgent;

    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Request aborted'));
        return;
      }

      const req = client.request(
        parsed,
        {
          method,
          agent,
          headers: {
            'User-Agent': 'VeloStream-BlockAccelerator/3.0',
            ...headers,
          },
        },
        (incoming) => resolve(incoming)
      );

      req.setTimeout(20000, () => {
        req.destroy(new Error('Upstream connection timed out.'));
      });

      const onAbort = () => req.destroy(new Error('Aborted'));
      signal?.addEventListener('abort', onAbort, { once: true });

      req.on('close', () => signal?.removeEventListener('abort', onAbort));
      req.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });

      req.end();
    });

    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      currentUrl = new URL(res.headers.location, parsed).toString();
      continue;
    }

    return { res, finalUrl: parsed.toString() };
  }

  throw new Error('Too many upstream redirects.');
}

async function probeRemoteFile(rawUrl: string, signal?: AbortSignal): Promise<HttpResponseMeta> {
  try {
    const { res, finalUrl } = await requestWithSafeRedirects(rawUrl, 'HEAD', {}, signal);
    res.resume();
    const status = res.statusCode ?? 0;
    const lenHeader = res.headers['content-length'];
    const acceptRangesHeader = String(res.headers['accept-ranges'] || '').toLowerCase();
    const contentLength = lenHeader ? Number.parseInt(String(lenHeader), 10) : 0;
    if (status >= 200 && status < 300 && contentLength > 0) {
      return {
        finalUrl,
        statusCode: status,
        contentLength,
        acceptRanges: acceptRangesHeader.includes('bytes'),
      };
    }
  } catch {
    // Fall back to GET Range 0-0
  }

  const { res, finalUrl } = await requestWithSafeRedirects(
    rawUrl,
    'GET',
    { Range: 'bytes=0-0' },
    signal
  );
  res.resume();

  const status = res.statusCode ?? 0;
  if (status < 200 || status >= 400) {
    throw new Error(`Upstream server returned HTTP ${status}.`);
  }

  let contentLength = 0;
  let acceptRanges = false;

  const contentRange = String(res.headers['content-range'] || '');
  const rangeMatch = contentRange.match(/bytes\s+\d+-\d+\/(\d+)/i);
  if (rangeMatch) {
    contentLength = Number.parseInt(rangeMatch[1], 10);
    acceptRanges = true;
  } else if (res.headers['content-length']) {
    contentLength = Number.parseInt(String(res.headers['content-length']), 10);
    acceptRanges = String(res.headers['accept-ranges'] || '').toLowerCase().includes('bytes');
  }

  return {
    finalUrl,
    statusCode: status,
    contentLength,
    acceptRanges: acceptRanges || status === 206,
  };
}

function buildWebSeedCandidates(webSeeds: string[], name: string, isMultiFile: boolean): string[] {
  const candidates: string[] = [];
  for (const ws of webSeeds) {
    const trimmed = ws.trim();
    if (!trimmed) continue;
    if (trimmed.endsWith('/') && !isMultiFile) {
      candidates.push(`${trimmed}${encodeURIComponent(name)}`);
    } else {
      candidates.push(trimmed);
    }
  }
  return candidates;
}

export class DownloadEngine extends EventEmitter {
  private jobs = new Map<string, InternalJob>();
  private cacheIndex = new Map<string, CacheEntry>();
  private pieceCacheIndex = new Map<string, PieceCachePointer>();
  private config: EngineConfig = {
    defaultConcurrency: 16,
    defaultBlockSize: 512 * 1024,
    defaultStrategy: 'rarest',
    useCloudCache: true,
    verifyChecksums: true,
    maxCacheBytes: 8 * 1024 * 1024 * 1024,
  };
  private bytesSavedByCache = 0;
  private totalHits = 0;
  private telemetryTimer: NodeJS.Timeout | null = null;
  private persistJobsTimer: NodeJS.Timeout | null = null;

  async init(): Promise<void> {
    await fsp.mkdir(CACHE_DIR, { recursive: true });
    await fsp.mkdir(DOWNLOADS_DIR, { recursive: true });
    try {
      const raw = await fsp.readFile(INDEX_PATH, 'utf8');
      const parsed = JSON.parse(raw) as {
        entries?: CacheEntry[];
        piecePointers?: Array<[string, PieceCachePointer]>;
        bytesSavedByCache?: number;
        totalHits?: number;
        config?: Partial<EngineConfig>;
      };
      if (parsed.config) {
        this.config = { ...this.config, ...parsed.config };
      }
      if (typeof parsed.bytesSavedByCache === 'number') {
        this.bytesSavedByCache = parsed.bytesSavedByCache;
      }
      if (typeof parsed.totalHits === 'number') {
        this.totalHits = parsed.totalHits;
      }
      if (Array.isArray(parsed.entries)) {
        for (const entry of parsed.entries) {
          try {
            const filePath = resolveConfinedCachePath(CACHE_DIR, entry.key, '.bin');
            const st = await fsp.stat(filePath);
            if (st.size === entry.totalBytes) {
              this.cacheIndex.set(entry.key, entry);
            }
          } catch {
            try {
              const markerPath = resolveConfinedCachePath(CACHE_DIR, entry.key, '.manifest.json');
              if (fs.existsSync(markerPath)) {
                this.cacheIndex.set(entry.key, entry);
              }
            } catch {
              // Ignore
            }
          }
        }
      }
      if (Array.isArray(parsed.piecePointers)) {
        for (const [hash, ptr] of parsed.piecePointers) {
          if (typeof hash === 'string' && ptr && typeof ptr.cacheKey === 'string') {
            this.pieceCacheIndex.set(hash, ptr);
          }
        }
      }
    } catch {
      await this.persistIndex();
    }

    // Restore persistent job queue across server restarts
    try {
      const rawJobs = await fsp.readFile(JOBS_PATH, 'utf8');
      const records = JSON.parse(rawJobs) as PersistedJobRecord[];
      if (Array.isArray(records)) {
        for (const rec of records) {
          const restoredStatus =
            rec.status === 'downloading' || rec.status === 'probing' || rec.status === 'verifying'
              ? 'paused'
              : rec.status;
          const job: InternalJob = {
            id: rec.id,
            name: rec.name,
            infoHash: rec.infoHash,
            cacheKey: rec.cacheKey,
            sourceType: rec.sourceType,
            sourceUrl: rec.sourceUrl,
            webSeeds: rec.webSeeds ?? [],
            verifiedMirrors: [],
            trackers: rec.trackers ?? [],
            files: rec.files ?? [],
            pieceLength: rec.pieceLength,
            pieceHashes: rec.pieceHashes ?? [],
            status: restoredStatus,
            strategy: rec.strategy ?? 'rarest',
            totalBytes: rec.totalBytes,
            selectedBytes: rec.selectedBytes,
            downloadedBytes: rec.downloadedBytes,
            blockSize: rec.blockSize,
            totalBlocksExact: rec.totalBlocksExact,
            completedBlocksExact: rec.completedBlocksExact,
            concurrency: rec.concurrency,
            swarmPeersFound: 0,
            connectedPeers: 0,
            unchokedPeers: 0,
            pexPeersDiscovered: 0,
            blockCacheHits: rec.blockCacheHits ?? 0,
            speedBps: 0,
            peakSpeedBps: rec.peakSpeedBps ?? 0,
            singleStreamBaselineBps: rec.singleStreamBaselineBps ?? 0,
            etaSeconds: null,
            cacheHit: rec.cacheHit,
            cacheLookupMs: rec.cacheLookupMs,
            verifiedPieces: rec.verifiedPieces ?? 0,
            totalPieces: rec.totalPieces ?? 0,
            completedPieces: new Set<number>(rec.completedPieces ?? []),
            rangeSupported: rec.rangeSupported ?? true,
            directStreamOnly: rec.directStreamOnly ?? false,
            errorMessage: rec.errorMessage,
            statusNote:
              restoredStatus === 'paused'
                ? rec.directStreamOnly
                  ? 'Ready for Direct-to-PC Stream — click Stream to PC to download directly'
                  : 'Restored from saved queue — click Resume to continue'
                : rec.statusNote,
            createdAt: rec.createdAt,
            startedAt: rec.createdAt,
            completedAt: rec.completedAt,
            blocks: this.buildVisualBlocks(
              rec.totalBytes,
              rec.blockSize,
              restoredStatus === 'cache_hit'
                ? 'cached'
                : restoredStatus === 'completed'
                ? 'completed'
                : 'pending'
            ),
            workers: Array.from({ length: rec.concurrency }, (_, idx) => ({
              id: idx + 1,
              status: 'idle',
              currentBlock: null,
              bytesTransferred: 0,
              speedBps: 0,
              blocksCompleted: 0,
              pipelineDepth: 24,
              windowBytes: 0,
              windowStart: Date.now(),
            })),
            history: [],
            abortController: null,
            partPath: rec.partPath,
            finalPath: rec.finalPath,
            activeUrl: null,
            httpResumeOffset: rec.httpResumeOffset ?? 0,
          };
          if (job.httpResumeOffset > 0 && restoredStatus === 'paused') {
            for (const b of job.blocks) {
              if (b.end < job.httpResumeOffset) {
                b.status = 'completed';
                b.bytesDone = b.size;
              }
            }
          }
          this.jobs.set(job.id, job);
        }
      }
    } catch {
      // No saved jobs yet
    }

    this.telemetryTimer = setInterval(() => {
      this.tickTelemetry();
    }, 500);
  }

  private async persistIndex(): Promise<void> {
    if (this.pieceCacheIndex.size > MAX_INDEXED_PIECE_HASHES) {
      const excess = this.pieceCacheIndex.size - MAX_INDEXED_PIECE_HASHES;
      let removed = 0;
      for (const k of this.pieceCacheIndex.keys()) {
        this.pieceCacheIndex.delete(k);
        removed++;
        if (removed >= excess) break;
      }
    }

    const payload = {
      entries: Array.from(this.cacheIndex.values()),
      piecePointers: Array.from(this.pieceCacheIndex.entries()),
      bytesSavedByCache: this.bytesSavedByCache,
      totalHits: this.totalHits,
      config: this.config,
    };
    const tmpPath = `${INDEX_PATH}.tmp`;
    await fsp.writeFile(tmpPath, JSON.stringify(payload), 'utf8');
    await fsp.rename(tmpPath, INDEX_PATH);
  }

  private schedulePersistJobs(): void {
    if (this.persistJobsTimer) return;
    this.persistJobsTimer = setTimeout(() => {
      this.persistJobsTimer = null;
      void this.persistJobsNow();
    }, 1500);
  }

  private async persistJobsNow(): Promise<void> {
    const records: PersistedJobRecord[] = Array.from(this.jobs.values()).map((j) => ({
      id: j.id,
      name: j.name,
      infoHash: j.infoHash,
      cacheKey: j.cacheKey,
      sourceType: j.sourceType,
      sourceUrl: j.sourceUrl,
      webSeeds: j.webSeeds,
      trackers: j.trackers,
      files: j.files,
      pieceLength: j.pieceLength,
      pieceHashes: j.pieceHashes,
      status: j.status,
      strategy: j.strategy,
      totalBytes: j.totalBytes,
      selectedBytes: j.selectedBytes,
      downloadedBytes: j.downloadedBytes,
      blockSize: j.blockSize,
      totalBlocksExact: j.totalBlocksExact,
      completedBlocksExact: j.completedBlocksExact,
      concurrency: j.concurrency,
      blockCacheHits: j.blockCacheHits,
      peakSpeedBps: j.peakSpeedBps,
      singleStreamBaselineBps: j.singleStreamBaselineBps,
      cacheHit: j.cacheHit,
      cacheLookupMs: j.cacheLookupMs,
      verifiedPieces: j.verifiedPieces,
      totalPieces: j.totalPieces,
      completedPieces: Array.from(j.completedPieces),
      rangeSupported: j.rangeSupported,
      directStreamOnly: j.directStreamOnly,
      errorMessage: j.errorMessage,
      statusNote: j.statusNote,
      createdAt: j.createdAt,
      completedAt: j.completedAt,
      finalPath: j.finalPath,
      partPath: j.partPath,
      httpResumeOffset: j.httpResumeOffset,
    }));
    const tmpPath = `${JOBS_PATH}.tmp`;
    await fsp.writeFile(tmpPath, JSON.stringify(records), 'utf8');
    await fsp.rename(tmpPath, JOBS_PATH);
  }

  private tickTelemetry(): void {
    const now = Date.now();
    let changed = false;

    for (const job of this.jobs.values()) {
      if (job.status !== 'downloading') continue;
      changed = true;

      if (job.activeUrl && job.swarmPeersFound === 0) {
        let aggSpeed = 0;
        let activeSpeedSum = 0;
        let activeCount = 0;

        for (const worker of job.workers) {
          const elapsedSec = Math.max(0.25, (now - worker.windowStart) / 1000);
          const instantBps = worker.windowBytes / elapsedSec;
          worker.speedBps =
            worker.status === 'fetching' ? Math.round(worker.speedBps * 0.35 + instantBps * 0.65) : 0;
          if (elapsedSec >= 1.0) {
            worker.windowBytes = 0;
            worker.windowStart = now;
          }
          if (worker.status === 'fetching') {
            aggSpeed += worker.speedBps;
            activeSpeedSum += worker.speedBps;
            activeCount++;
          }
        }

        job.speedBps = Math.round(aggSpeed);
        if (job.speedBps > job.peakSpeedBps) {
          job.peakSpeedBps = job.speedBps;
        }
        if (activeCount > 0) {
          const singleAvg = activeSpeedSum / activeCount;
          job.singleStreamBaselineBps =
            job.singleStreamBaselineBps > 0
              ? Math.round(job.singleStreamBaselineBps * 0.7 + singleAvg * 0.3)
              : Math.round(singleAvg);
        }
      }

      const targetBytes = job.selectedBytes > 0 ? job.selectedBytes : job.totalBytes;
      const remaining = Math.max(0, targetBytes - job.downloadedBytes);
      job.etaSeconds = job.speedBps > 0 ? Math.ceil(remaining / job.speedBps) : null;

      const activeConnections = job.workers.filter((w) => w.status === 'fetching').length;
      job.history.push({
        timestamp: now,
        aggregateBps: job.speedBps,
        singleStreamBps: job.singleStreamBaselineBps,
        activeConnections,
      });
      if (job.history.length > 60) {
        job.history.shift();
      }
    }

    if (changed) {
      this.schedulePersistJobs();
      this.emit('update', this.getSnapshot());
    }
  }

  getConfig(): EngineConfig {
    return { ...this.config };
  }

  async updateConfig(partial: Partial<EngineConfig>): Promise<EngineConfig> {
    const next: EngineConfig = {
      defaultConcurrency: Math.min(32, Math.max(1, Math.round(partial.defaultConcurrency ?? this.config.defaultConcurrency))),
      defaultBlockSize: [131072, 262144, 524288, 1048576, 2097152].includes(partial.defaultBlockSize ?? 0)
        ? (partial.defaultBlockSize as number)
        : this.config.defaultBlockSize,
      defaultStrategy:
        partial.defaultStrategy === 'sequential' || partial.defaultStrategy === 'rarest'
          ? partial.defaultStrategy
          : this.config.defaultStrategy,
      useCloudCache: typeof partial.useCloudCache === 'boolean' ? partial.useCloudCache : this.config.useCloudCache,
      verifyChecksums: typeof partial.verifyChecksums === 'boolean' ? partial.verifyChecksums : this.config.verifyChecksums,
      maxCacheBytes:
        typeof partial.maxCacheBytes === 'number' && partial.maxCacheBytes >= 64 * 1024 * 1024
          ? partial.maxCacheBytes
          : this.config.maxCacheBytes,
    };
    this.config = next;
    await this.persistIndex();
    this.emit('update', this.getSnapshot());
    return this.getConfig();
  }

  getCacheStats(): CacheStats {
    let totalBytes = 0;
    for (const entry of this.cacheIndex.values()) {
      totalBytes += entry.totalBytes;
    }
    return {
      totalEntries: this.cacheIndex.size,
      totalBytes,
      maxCacheBytes: this.config.maxCacheBytes,
      totalHits: this.totalHits,
      bytesSavedByCache: this.bytesSavedByCache,
      indexedPieceBlocks: this.pieceCacheIndex.size,
    };
  }

  getSnapshot(): AppSnapshot {
    const jobs = Array.from(this.jobs.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((j) => this.serializeJob(j));

    const cache = Array.from(this.cacheIndex.values()).sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);

    return {
      jobs,
      cache,
      cacheStats: this.getCacheStats(),
      config: this.getConfig(),
      runtimeInfo: RUNTIME_ENV_INFO,
    };
  }

  private serializeJob(job: InternalJob): DownloadJobView {
    const activeConnections = job.workers.filter((w) => w.status === 'fetching').length;
    return {
      id: job.id,
      name: job.name,
      infoHash: job.infoHash,
      sourceType: job.sourceType,
      sourceUrl: job.sourceUrl,
      webSeeds: job.webSeeds,
      trackers: job.trackers,
      files: job.files,
      status: job.status,
      strategy: job.strategy,
      totalBytes: job.totalBytes,
      selectedBytes: job.selectedBytes,
      downloadedBytes: job.downloadedBytes,
      blockSize: job.blockSize,
      totalBlocks: job.totalBlocksExact,
      completedBlocks: job.completedBlocksExact,
      concurrency: job.concurrency,
      activeConnections,
      swarmPeersFound: job.swarmPeersFound,
      connectedPeers: job.connectedPeers,
      unchokedPeers: job.unchokedPeers,
      pexPeersDiscovered: job.pexPeersDiscovered,
      blockCacheHits: job.blockCacheHits,
      speedBps: job.speedBps,
      peakSpeedBps: job.peakSpeedBps,
      singleStreamBaselineBps: job.singleStreamBaselineBps,
      etaSeconds: job.etaSeconds,
      cacheHit: job.cacheHit,
      cacheLookupMs: job.cacheLookupMs,
      verifiedPieces: job.verifiedPieces,
      totalPieces: job.totalPieces,
      rangeSupported: job.rangeSupported,
      directStreamOnly: job.directStreamOnly,
      errorMessage: job.errorMessage,
      statusNote: job.statusNote,
      createdAt: job.createdAt,
      completedAt: job.completedAt,
      blocks: job.blocks,
      workers: job.workers.map(({ windowBytes: _wb, windowStart: _ws, ...rest }) => rest),
      history: job.history,
    };
  }

  async submitUrlOrMagnet(input: {
    source: string;
    concurrency?: number;
    blockSize?: number;
    strategy?: PieceStrategy;
    useCloudCache?: boolean;
    webSeedOverride?: string;
  }): Promise<DownloadJobView> {
    const trimmed = input.source.trim();
    if (!trimmed) {
      throw new Error('Please provide a magnet URI or HTTP/HTTPS file URL.');
    }

    const concurrency = Math.min(32, Math.max(1, Math.round(input.concurrency ?? this.config.defaultConcurrency)));
    const blockSize = input.blockSize ?? this.config.defaultBlockSize;
    const strategy = input.strategy ?? this.config.defaultStrategy;
    const checkCache = input.useCloudCache ?? this.config.useCloudCache;

    if (trimmed.toLowerCase().startsWith('magnet:?')) {
      const magnet = parseMagnetUri(trimmed);
      const webSeeds = [...magnet.webSeeds];
      if (input.webSeedOverride?.trim()) {
        for (const extra of input.webSeedOverride.split(/[\n,]+/)) {
          if (extra.trim()) webSeeds.unshift(extra.trim());
        }
      }
      return this.createAndStartJob({
        name: magnet.name,
        infoHash: magnet.infoHash,
        cacheKey: magnet.infoHash,
        sourceType: 'magnet',
        sourceUrl: trimmed,
        webSeeds,
        trackers: magnet.trackers,
        files: [],
        totalLength: 0,
        pieceLength: blockSize,
        pieceHashes: [],
        concurrency,
        blockSize,
        strategy,
        checkCache,
      });
    }

    const validated = await validateOutboundUrl(trimmed);
    const canonical = validated.toString();
    const hash = crypto.createHash('sha256').update(canonical).digest('hex');
    const urlPathName = decodeURIComponent(path.basename(validated.pathname) || '') || validated.hostname;

    const webSeeds = [canonical];
    if (input.webSeedOverride?.trim()) {
      for (const extra of input.webSeedOverride.split(/[\n,]+/)) {
        if (extra.trim()) webSeeds.push(extra.trim());
      }
    }

    return this.createAndStartJob({
      name: urlPathName,
      infoHash: hash.slice(0, 40),
      cacheKey: hash,
      sourceType: 'url',
      sourceUrl: canonical,
      webSeeds,
      trackers: [],
      files: [{ index: 0, path: urlPathName, length: 0, offset: 0, selected: true, downloadedBytes: 0 }],
      totalLength: 0,
      pieceLength: blockSize,
      pieceHashes: [],
      concurrency,
      blockSize,
      strategy,
      checkCache,
    });
  }

  async submitTorrentFile(input: {
    buffer: Buffer;
    filename?: string;
    concurrency?: number;
    blockSize?: number;
    strategy?: PieceStrategy;
    useCloudCache?: boolean;
    webSeedOverride?: string;
  }): Promise<DownloadJobView> {
    const parsed = parseTorrentBuffer(input.buffer);
    const concurrency = Math.min(32, Math.max(1, Math.round(input.concurrency ?? this.config.defaultConcurrency)));
    const blockSize = input.blockSize ?? this.config.defaultBlockSize;
    const strategy = input.strategy ?? this.config.defaultStrategy;
    const checkCache = input.useCloudCache ?? this.config.useCloudCache;

    const webSeeds = buildWebSeedCandidates(parsed.webSeeds, parsed.name, parsed.files.length > 1);
    if (input.webSeedOverride?.trim()) {
      for (const extra of input.webSeedOverride.split(/[\n,]+/)) {
        if (extra.trim()) webSeeds.unshift(extra.trim());
      }
    }

    return this.createAndStartJob({
      name: parsed.name || input.filename || `torrent-${parsed.infoHash.slice(0, 8)}`,
      infoHash: parsed.infoHash,
      cacheKey: parsed.infoHash,
      sourceType: 'torrent',
      sourceUrl: webSeeds[0] ?? null,
      webSeeds,
      trackers: parsed.trackers,
      files: parsed.files,
      totalLength: parsed.totalLength,
      pieceLength: parsed.pieceLength,
      pieceHashes: parsed.pieceHashes,
      concurrency,
      blockSize,
      strategy,
      checkCache,
    });
  }

  private async createAndStartJob(params: {
    name: string;
    infoHash: string;
    cacheKey: string;
    sourceType: JobSourceType;
    sourceUrl: string | null;
    webSeeds: string[];
    trackers: string[];
    files: TorrentFileEntry[];
    totalLength: number;
    pieceLength: number;
    pieceHashes: string[];
    concurrency: number;
    blockSize: number;
    strategy: PieceStrategy;
    checkCache: boolean;
  }): Promise<DownloadJobView> {
    const id = crypto.randomUUID();
    const now = Date.now();
    const selectedBytes =
      params.files.reduce((acc, f) => acc + (f.selected !== false ? f.length : 0), 0) || params.totalLength;

    const job: InternalJob = {
      id,
      name: params.name,
      infoHash: params.infoHash,
      cacheKey: params.cacheKey,
      sourceType: params.sourceType,
      sourceUrl: params.sourceUrl,
      webSeeds: params.webSeeds,
      verifiedMirrors: [],
      trackers: params.trackers,
      files: params.files,
      pieceLength: params.pieceLength,
      pieceHashes: params.pieceHashes,
      status: 'probing',
      strategy: params.strategy,
      totalBytes: params.totalLength,
      selectedBytes,
      downloadedBytes: 0,
      blockSize: params.blockSize,
      totalBlocksExact: params.totalLength > 0 ? Math.ceil(params.totalLength / params.blockSize) : 0,
      completedBlocksExact: 0,
      concurrency: params.concurrency,
      swarmPeersFound: 0,
      connectedPeers: 0,
      unchokedPeers: 0,
      pexPeersDiscovered: 0,
      blockCacheHits: 0,
      speedBps: 0,
      peakSpeedBps: 0,
      singleStreamBaselineBps: 0,
      etaSeconds: null,
      cacheHit: false,
      cacheLookupMs: null,
      verifiedPieces: 0,
      totalPieces: params.pieceHashes.length,
      completedPieces: new Set<number>(),
      rangeSupported: true,
      directStreamOnly: false,
      errorMessage: null,
      statusNote: null,
      createdAt: now,
      startedAt: now,
      completedAt: null,
      blocks: [],
      workers: Array.from({ length: params.concurrency }, (_, idx) => ({
        id: idx + 1,
        status: 'idle',
        currentBlock: null,
        bytesTransferred: 0,
        speedBps: 0,
        blocksCompleted: 0,
        pipelineDepth: 24,
        windowBytes: 0,
        windowStart: now,
      })),
      history: [],
      abortController: null,
      partPath: null,
      finalPath: null,
      activeUrl: null,
      httpResumeOffset: 0,
    };

    this.jobs.set(id, job);

    // Step 1: Full-asset Cloud Cache Vault Lookup
    if (params.checkCache) {
      const lookupStart = performance.now();
      const cached = this.cacheIndex.get(params.cacheKey);
      if (cached) {
        try {
          const cachedPath = resolveConfinedCachePath(CACHE_DIR, cached.key, '.bin');
          const stat = await fsp.stat(cachedPath);
          if (stat.size === cached.totalBytes) {
            const lookupMs = Math.max(0.1, Number((performance.now() - lookupStart).toFixed(2)));
            cached.hitCount += 1;
            cached.lastAccessedAt = Date.now();
            this.totalHits += 1;
            this.bytesSavedByCache += cached.totalBytes;
            await this.persistIndex();

            job.totalBytes = cached.totalBytes;
            job.selectedBytes = cached.totalBytes;
            job.downloadedBytes = cached.totalBytes;
            job.status = 'cache_hit';
            job.cacheHit = true;
            job.cacheLookupMs = lookupMs;
            job.completedAt = Date.now();
            job.finalPath = cachedPath;
            await this.exportJobToDownloadsDir(job, false);
            job.peakSpeedBps = cached.originalPeakBps;
            job.verifiedPieces = job.totalPieces;
            job.totalBlocksExact = Math.max(1, Math.ceil(cached.totalBytes / params.blockSize));
            job.completedBlocksExact = job.totalBlocksExact;
            job.blocks = this.buildVisualBlocks(cached.totalBytes, params.blockSize, 'cached');
            job.statusNote = `Instant Cloud Cache Hit (${lookupMs} ms)`;

            this.schedulePersistJobs();
            this.emit('update', this.getSnapshot());
            return this.serializeJob(job);
          }
        } catch {
          try {
            const manifestPath = resolveConfinedCachePath(CACHE_DIR, cached.key, '.manifest.json');
            if (fs.existsSync(manifestPath)) {
              const lookupMs = Math.max(0.1, Number((performance.now() - lookupStart).toFixed(2)));
              cached.hitCount += 1;
              cached.lastAccessedAt = Date.now();
              this.totalHits += 1;
              this.bytesSavedByCache += cached.totalBytes;
              await this.persistIndex();

              job.totalBytes = cached.totalBytes;
              job.selectedBytes = cached.totalBytes;
              job.downloadedBytes = cached.totalBytes;
              job.status = 'cache_hit';
              job.cacheHit = true;
              job.cacheLookupMs = lookupMs;
              job.completedAt = Date.now();
              job.finalPath = manifestPath;
              await this.exportJobToDownloadsDir(job, true);
              job.peakSpeedBps = cached.originalPeakBps;
              job.verifiedPieces = job.totalPieces;
              job.totalBlocksExact = Math.max(1, Math.ceil(cached.totalBytes / params.blockSize));
              job.completedBlocksExact = job.totalBlocksExact;
              job.blocks = this.buildVisualBlocks(cached.totalBytes, params.blockSize, 'cached');
              for (const f of job.files) {
                if (f.selected !== false) f.downloadedBytes = f.length;
              }
              job.statusNote = `Instant Multi-File Cloud Cache Hit (${lookupMs} ms)`;

              this.schedulePersistJobs();
              this.emit('update', this.getSnapshot());
              return this.serializeJob(job);
            }
          } catch {
            // Fall through
          }
        }
      }
    }

    this.schedulePersistJobs();
    this.emit('update', this.getSnapshot());
    void this.runJobPipeline(job);

    return this.serializeJob(job);
  }

  private buildVisualBlocks(
    totalBytes: number,
    blockSize: number,
    initialStatus: BlockInfo['status']
  ): BlockInfo[] {
    if (totalBytes <= 0) return [];
    const effectiveBlockSize =
      totalBytes / blockSize > MAX_VISUAL_BLOCKS
        ? Math.ceil(totalBytes / MAX_VISUAL_BLOCKS)
        : blockSize;
    const count = Math.ceil(totalBytes / effectiveBlockSize);
    const blocks: BlockInfo[] = [];
    for (let i = 0; i < count; i++) {
      const start = i * effectiveBlockSize;
      const end = Math.min(totalBytes - 1, start + effectiveBlockSize - 1);
      const size = end - start + 1;
      blocks.push({
        index: i,
        start,
        end,
        size,
        status: initialStatus,
        workerId: null,
        bytesDone: initialStatus === 'cached' || initialStatus === 'completed' ? size : 0,
        retries: 0,
      });
    }
    return blocks;
  }

  private runJobPipeline(job: InternalJob): Promise<void> {
    const prev = job.activeRunPromise;
    const run = (async () => {
      if (prev) {
        await prev.catch(() => {});
      }
      const controller = new AbortController();
      job.abortController = controller;
      job.status = 'probing';
      job.errorMessage = null;
      this.emit('update', this.getSnapshot());

      try {
      // Probe all WebSeeds / HTTP mirrors in parallel to enable Multi-Mirror Aggregation
      const probedResults = await Promise.all(
        job.webSeeds.map(async (candidateUrl) => {
          try {
            const meta = await probeRemoteFile(candidateUrl, controller.signal);
            return meta.contentLength > 0 ? meta : null;
          } catch {
            return null;
          }
        })
      );

      const validMetas = probedResults.filter((m): m is HttpResponseMeta => m !== null);
      const primaryMeta = validMetas[0] ?? null;

      if (primaryMeta) {
        job.verifiedMirrors = validMetas
          .filter((m) => m.contentLength === primaryMeta.contentLength && m.acceptRanges)
          .map((m) => m.finalUrl);
        if (job.verifiedMirrors.length === 0) {
          job.verifiedMirrors = [primaryMeta.finalUrl];
        }

        // Hybrid Racing if this is a .torrent with trackers + pieceHashes AND WebSeed mirrors!
        if (
          job.sourceType === 'torrent' &&
          job.trackers.length > 0 &&
          job.pieceHashes.length > 0 &&
          job.files.length === 1
        ) {
          await this.runHybridSwarmAndHttpPipeline(job, primaryMeta, controller);
          return;
        }

        await this.runHttpRangePipeline(job, primaryMeta, controller);
        return;
      }

      if (job.sourceType === 'torrent' || job.sourceType === 'magnet') {
        await this.runBitTorrentSwarmPipeline(job, controller);
        return;
      }

      throw new Error('Unable to reach upstream URL or determine remote file size.');
    } catch (err) {
      if (controller.signal.aborted) {
        for (const w of job.workers) {
          w.status = 'idle';
          w.currentBlock = null;
          w.speedBps = 0;
        }
        job.speedBps = 0;
        this.schedulePersistJobs();
        this.emit('update', this.getSnapshot());
        return;
      }
      job.status = 'error';
      job.speedBps = 0;
      job.errorMessage = err instanceof Error ? err.message : 'Download failed.';
      for (const w of job.workers) {
        w.status = 'idle';
        w.currentBlock = null;
        w.speedBps = 0;
      }
      this.schedulePersistJobs();
      this.emit('update', this.getSnapshot());
    }
    })().finally(() => {
      if (job.activeRunPromise === run) {
        job.activeRunPromise = null;
      }
    });
    job.activeRunPromise = run;
    return run;
  }

  private async trySwitchToDirectStreamMode(job: InternalJob, requiredBytes: number): Promise<boolean> {
    if (CLOUD_CONTAINER_SAFE_BYTES === null) return false;
    const usedCache = await getDirectoryUsedBytes(CACHE_DIR, job.cacheKey);
    const remainingContainer = Math.max(0, CLOUD_CONTAINER_SAFE_BYTES - usedCache);
    if (requiredBytes <= remainingContainer) return false;

    const selectedFiles = job.files.filter((f) => f.selected !== false);
    const canStreamDirectly = job.sourceType === 'url' || selectedFiles.length <= 1;
    if (!canStreamDirectly) return false;

    const gbReq = (requiredBytes / (1024 * 1024 * 1024)).toFixed(2);
    job.directStreamOnly = true;
    job.status = 'paused';
    job.errorMessage = null;
    job.speedBps = 0;
    job.etaSeconds = null;
    job.downloadedBytes = 0;
    job.completedBlocksExact = 0;
    job.totalBlocksExact = Math.max(1, Math.ceil((job.selectedBytes || job.totalBytes) / job.blockSize));
    if (job.blocks.length === 0 && job.totalBytes > 0) {
      job.blocks = this.buildVisualBlocks(job.totalBytes, job.blockSize, 'pending');
    }
    job.statusNote = `Direct-to-PC Stream Ready (${gbReq} GB — streams via 48 MB sliding window without filling cloud RAM)`;
    this.schedulePersistJobs();
    this.emit('update', this.getSnapshot());
    return true;
  }

  /**
   * Hybrid Engine: Races HTTP WebSeed byte-range blocks concurrently against BitTorrent TCP Swarm Peers
   * on the exact same shared piece pool!
   */
  private async runHybridSwarmAndHttpPipeline(
    job: InternalJob,
    primaryMeta: HttpResponseMeta,
    controller: AbortController
  ): Promise<void> {
    job.activeUrl = primaryMeta.finalUrl;
    job.totalBytes = primaryMeta.contentLength;
    job.selectedBytes = primaryMeta.contentLength;
    job.rangeSupported = primaryMeta.acceptRanges;
    job.totalBlocksExact = Math.max(1, Math.ceil(job.totalBytes / 16384));

    if (await this.trySwitchToDirectStreamMode(job, primaryMeta.contentLength)) {
      return;
    }
    await ensureDiskHeadroom(primaryMeta.contentLength, job.cacheKey);

    if (job.blocks.length === 0) {
      job.blocks = this.buildVisualBlocks(job.totalBytes, job.blockSize, 'pending');
    }

    const partPath = resolveConfinedCachePath(CACHE_DIR, job.cacheKey, '.part');
    const finalPath = resolveConfinedCachePath(CACHE_DIR, job.cacheKey, '.bin');
    job.partPath = partPath;
    job.finalPath = finalPath;

    const exists = fs.existsSync(partPath) && fs.statSync(partPath).size === job.totalBytes;
    const fh = await fsp.open(partPath, exists ? 'r+' : 'w+');
    if (!exists) await fh.truncate(job.totalBytes);

    try {
      const numPieces = job.pieceHashes.length;
      const requiredPieces = new Set<number>();
      for (let p = 0; p < numPieces; p++) {
        if (!job.completedPieces.has(p)) requiredPieces.add(p);
      }

      // Block-level cache hydration before network fetch
      await this.hydratePiecesFromBlockCache(job, requiredPieces, async (pieceIdx, buf) => {
        const offset = pieceIdx * job.pieceLength;
        await fh.write(buf, 0, buf.length, offset);
        job.completedPieces.add(pieceIdx);
        this.markVisualBlocks(job, offset, offset + buf.length, 'cached');
      });

      job.status = 'downloading';
      job.startedAt = Date.now();
      job.statusNote = `Hybrid race: ${job.verifiedMirrors.length} HTTP mirror(s) + BitTorrent swarm peers`;
      this.emit('update', this.getSnapshot());

      const remainingPieces = Array.from(requiredPieces).filter((p) => !job.completedPieces.has(p));
      if (remainingPieces.length > 0) {
        const httpWorkers = Math.max(1, Math.floor(job.concurrency / 2));
        const swarmWorkers = Math.max(4, job.concurrency - httpWorkers);
        const claimedByHttp = new Set<number>();

        const httpRacePromise = (async () => {
          let cursor = remainingPieces.length - 1; // HTTP starts from tail while swarm pulls rarest/head!
          const nextPiece = () => {
            while (cursor >= 0) {
              const idx = remainingPieces[cursor--];
              if (!job.completedPieces.has(idx) && !claimedByHttp.has(idx)) {
                claimedByHttp.add(idx);
                return idx;
              }
            }
            return null;
          };

          await Promise.all(
            Array.from({ length: httpWorkers }, async (_, wIdx) => {
              const worker = job.workers[wIdx];
              while (!controller.signal.aborted) {
                const pIdx = nextPiece();
                if (pIdx === null) return;
                const start = pIdx * job.pieceLength;
                const len = Math.min(job.pieceLength, job.totalBytes - start);
                const end = start + len - 1;
                const mirror = job.verifiedMirrors[(pIdx + wIdx) % job.verifiedMirrors.length];
                worker.status = 'fetching';
                worker.currentBlock = pIdx;
                try {
                  const { res } = await requestWithSafeRedirects(
                    mirror,
                    'GET',
                    { Range: `bytes=${start}-${end}` },
                    controller.signal
                  );
                  const chunks: Buffer[] = [];
                  for await (const c of res) {
                    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
                    chunks.push(buf);
                    worker.bytesTransferred += buf.length;
                    worker.windowBytes += buf.length;
                  }
                  const pieceBuf = Buffer.concat(chunks);
                  if (pieceBuf.length === len && !job.completedPieces.has(pIdx)) {
                    const actual = await sha1Pool.hashAsync(pieceBuf);
                    if (actual === job.pieceHashes[pIdx]) {
                      await fh.write(pieceBuf, 0, pieceBuf.length, start);
                      job.completedPieces.add(pIdx);
                      job.verifiedPieces = job.completedPieces.size;
                      job.downloadedBytes = Math.min(job.totalBytes, job.downloadedBytes + pieceBuf.length);
                      worker.blocksCompleted += 1;
                      this.markVisualBlocks(job, start, start + len, 'completed');
                    }
                  }
                } catch {
                  // Let swarm pick up if mirror errored
                }
              }
            })
          );
        })();

        const swarmRacePromise = runBitTorrentSwarm({
          infoHashHex: job.infoHash,
          totalLength: job.totalBytes,
          pieceLength: job.pieceLength,
          pieceHashes: job.pieceHashes,
          requiredPieces,
          completedPieces: job.completedPieces,
          trackers: job.trackers,
          concurrency: swarmWorkers,
          strategy: job.strategy,
          getStrategy: () => job.strategy,
          signal: controller.signal,
          hooks: {
            onPieceVerified: async (pieceIndex, data) => {
              const offset = pieceIndex * job.pieceLength;
              await fh.write(data, 0, data.length, offset);
              job.verifiedPieces = job.completedPieces.size;
              job.downloadedBytes = Math.min(job.totalBytes, job.downloadedBytes + data.length);
              this.markVisualBlocks(job, offset, offset + data.length, 'completed');
            },
            onReadVerifiedPiece: async (pieceIndex) => {
              const offset = pieceIndex * job.pieceLength;
              const len = Math.min(job.pieceLength, job.totalBytes - offset);
              if (len <= 0) return null;
              const buf = Buffer.allocUnsafe(len);
              const { bytesRead } = await fh.read(buf, 0, len, offset);
              return bytesRead === len ? buf : null;
            },
            onStatsTick: (stats) => {
              job.swarmPeersFound = stats.swarmPeersFound;
              job.connectedPeers = stats.connectedPeers;
              job.unchokedPeers = stats.unchokedPeers;
              job.pexPeersDiscovered = stats.pexPeersDiscovered;
              job.statusNote = `Hybrid: ${job.verifiedMirrors.length} mirror(s) + ${stats.connectedPeers} peers (${stats.unchokedPeers} unchoked)`;
            },
          },
        }).catch(() => {
          // If swarm fails while HTTP mirrors finish all pieces, HTTP race completes cleanly
        });

        await Promise.all([httpRacePromise, swarmRacePromise]);
      }
    } finally {
      await fh.close();
    }

    if (controller.signal.aborted) return;

    await fsp.rename(partPath, finalPath);
    this.registerPiecesInBlockCache(job, finalPath, null);
    await this.finalizeJobSuccess(job, finalPath);
  }

  private async runHttpRangePipeline(
    job: InternalJob,
    probedMeta: HttpResponseMeta,
    controller: AbortController
  ): Promise<void> {
    job.activeUrl = probedMeta.finalUrl;
    job.totalBytes = probedMeta.contentLength;
    job.selectedBytes = probedMeta.contentLength;
    job.rangeSupported = probedMeta.acceptRanges;
    job.totalBlocksExact = Math.max(1, Math.ceil(job.totalBytes / job.blockSize));

    if (!job.rangeSupported) {
      job.concurrency = 1;
      job.workers = job.workers.slice(0, 1);
    }

    if (await this.trySwitchToDirectStreamMode(job, probedMeta.contentLength)) {
      return;
    }
    await ensureDiskHeadroom(probedMeta.contentLength, job.cacheKey);

    if (job.blocks.length === 0) {
      job.blocks = this.buildVisualBlocks(job.totalBytes, job.blockSize, 'pending');
    }

    const partPath = resolveConfinedCachePath(CACHE_DIR, job.cacheKey, '.part');
    const finalPath = resolveConfinedCachePath(CACHE_DIR, job.cacheKey, '.bin');
    job.partPath = partPath;
    job.finalPath = finalPath;

    let fh: fsp.FileHandle;
    let resumeOffset = 0;
    const hasExistingPart = fs.existsSync(partPath) && fs.statSync(partPath).size === job.totalBytes;
    if (hasExistingPart && job.httpResumeOffset > 0) {
      fh = await fsp.open(partPath, 'r+');
      resumeOffset = Math.min(job.totalBytes, Math.max(0, job.httpResumeOffset));
      job.httpResumeOffset = resumeOffset;
      job.downloadedBytes = resumeOffset;
      for (const b of job.blocks) {
        if (b.end < resumeOffset) {
          b.status = 'completed';
          b.bytesDone = b.size;
        } else {
          b.status = 'pending';
          b.bytesDone = 0;
        }
      }
    } else {
      fh = await fsp.open(partPath, 'w+');
      await fh.truncate(job.totalBytes);
      job.httpResumeOffset = 0;
      job.downloadedBytes = 0;
    }

    try {
      job.status = 'downloading';
      const mirrorLabel =
        job.verifiedMirrors.length > 1
          ? ` across ${job.verifiedMirrors.length} mirrors`
          : '';
      job.statusNote = `Fetching ${job.totalBlocksExact} blocks across ${job.concurrency} HTTP connections${mirrorLabel}`;
      job.startedAt = Date.now();
      this.emit('update', this.getSnapshot());

      if (job.rangeSupported) {
        await this.executeMultiConnectionBlocks(job, fh, controller.signal, resumeOffset);
      } else {
        await this.executeSingleStreamFallback(job, fh, controller.signal);
      }
    } finally {
      await fh.close();
    }

    if (controller.signal.aborted) return;

    if (this.config.verifyChecksums && job.pieceHashes.length > 0 && job.pieceLength > 0) {
      job.status = 'verifying';
      this.emit('update', this.getSnapshot());
      await this.verifyTorrentPieces(job, partPath);
    } else {
      job.verifiedPieces = job.totalPieces;
    }

    await fsp.rename(partPath, finalPath);
    if (job.pieceHashes.length > 0) {
      this.registerPiecesInBlockCache(job, finalPath, null);
    }
    await this.finalizeJobSuccess(job, finalPath);
  }

  private async hydratePiecesFromBlockCache(
    job: InternalJob,
    requiredPieces: Set<number>,
    writePiece: (pieceIndex: number, data: Buffer) => Promise<void>
  ): Promise<void> {
    if (!this.config.useCloudCache || job.pieceHashes.length === 0) return;

    let hits = 0;
    let bytesFromCache = 0;

    for (const pieceIdx of requiredPieces) {
      if (job.completedPieces.has(pieceIdx)) continue;
      const hash = job.pieceHashes[pieceIdx];
      if (!hash) continue;
      const ptr = this.pieceCacheIndex.get(hash);
      if (!ptr) continue;

      try {
        const sourcePath =
          ptr.fileIndex === null
            ? resolveConfinedCachePath(CACHE_DIR, ptr.cacheKey, '.bin')
            : resolveConfinedCachePath(CACHE_DIR, `${ptr.cacheKey}_f${ptr.fileIndex}`, '.bin');
        if (!fs.existsSync(sourcePath)) continue;

        const fh = await fsp.open(sourcePath, 'r');
        try {
          const buf = Buffer.allocUnsafe(ptr.length);
          const { bytesRead } = await fh.read(buf, 0, ptr.length, ptr.offsetInFile);
          if (bytesRead === ptr.length) {
            const actual = crypto.createHash('sha1').update(buf).digest('hex');
            if (actual === hash) {
              await writePiece(pieceIdx, buf);
              hits += 1;
              bytesFromCache += ptr.length;
            }
          }
        } finally {
          await fh.close();
        }
      } catch {
        // Ignore stale cache pointer
      }
    }

    if (hits > 0) {
      job.blockCacheHits += hits;
      this.bytesSavedByCache += bytesFromCache;
      job.verifiedPieces = job.completedPieces.size;
      this.emit('update', this.getSnapshot());
    }
  }

  private registerPiecesInBlockCache(
    job: InternalJob,
    _filePath: string,
    fileHandles: Map<number, { file: TorrentFileEntry }> | null
  ): void {
    if (job.pieceHashes.length === 0 || job.pieceLength <= 0) return;
    if (job.files.length === 1 || !fileHandles) {
      for (const pieceIdx of job.completedPieces) {
        const hash = job.pieceHashes[pieceIdx];
        if (!hash) continue;
        const offset = pieceIdx * job.pieceLength;
        const length = Math.min(job.pieceLength, job.totalBytes - offset);
        if (length > 0) {
          this.pieceCacheIndex.set(hash, {
            cacheKey: job.cacheKey,
            fileIndex: null,
            offsetInFile: offset,
            length,
          });
        }
      }
    } else {
      // Index pieces that lie completely inside a single selected file
      for (const pieceIdx of job.completedPieces) {
        const hash = job.pieceHashes[pieceIdx];
        if (!hash) continue;
        const pStart = pieceIdx * job.pieceLength;
        const pLen = Math.min(job.pieceLength, job.totalBytes - pStart);
        const pEnd = pStart + pLen;
        for (const [fIdx, entry] of fileHandles.entries()) {
          const fStart = entry.file.offset;
          const fEnd = fStart + entry.file.length;
          if (pStart >= fStart && pEnd <= fEnd) {
            this.pieceCacheIndex.set(hash, {
              cacheKey: job.cacheKey,
              fileIndex: fIdx,
              offsetInFile: pStart - fStart,
              length: pLen,
            });
            break;
          }
        }
      }
    }
  }

  private markVisualBlocks(
    job: InternalJob,
    byteStart: number,
    byteEnd: number,
    status: BlockInfo['status']
  ): void {
    for (const vb of job.blocks) {
      if (vb.end >= byteStart && vb.start < byteEnd) {
        vb.status = status;
        vb.bytesDone = vb.size;
      }
    }
  }

  private async runBitTorrentSwarmPipeline(
    job: InternalJob,
    controller: AbortController
  ): Promise<void> {
    const peerId = Buffer.concat([Buffer.from('-VS1000-'), crypto.randomBytes(12)]);
    job.statusNote = 'Discovering BitTorrent peers via UDP/HTTP trackers & DHT…';
    this.emit('update', this.getSnapshot());

    let preDiscoveredPeers: Awaited<ReturnType<typeof discoverSwarmPeers>> | undefined;

    if (job.totalBytes === 0 || job.pieceHashes.length === 0) {
      const peers = await discoverSwarmPeers(job.trackers, job.infoHash, peerId);
      preDiscoveredPeers = peers;
      job.swarmPeersFound = peers.length;
      if (peers.length === 0) {
        throw new Error(
          'No active BitTorrent peers responded on UDP/HTTP trackers or DHT for this magnet link. You can attach an HTTP WebSeed/mirror URL below.'
        );
      }
      job.statusNote = `Discovered ${peers.length} peers — requesting torrent metadata (BEP-9)…`;
      this.emit('update', this.getSnapshot());

      const rawInfo = await fetchMagnetMetadataFromPeers(
        peers,
        job.infoHash,
        peerId,
        controller.signal
      );
      if (controller.signal.aborted) return;
      if (!rawInfo) {
        throw new Error(
          `Found ${peers.length} swarm peers, but none supplied BEP-9 magnet metadata. Try uploading the .torrent file directly or attaching a WebSeed mirror.`
        );
      }
      const meta = parseInfoDictBuffer(rawInfo);
      job.name = meta.name;
      job.totalBytes = meta.totalLength;
      job.pieceLength = meta.pieceLength;
      job.pieceHashes = meta.pieceHashes;
      job.totalPieces = meta.pieceHashes.length;
      job.files = meta.files;
      job.selectedBytes = meta.totalLength;
    }

    const selectedFiles = job.files.filter((f) => f.selected !== false);
    if (selectedFiles.length === 0) {
      throw new Error('Select at least one file in the torrent manifest to download.');
    }

    const selectedBytes = selectedFiles.reduce((acc, f) => acc + f.length, 0);
    job.selectedBytes = selectedBytes;
    if (await this.trySwitchToDirectStreamMode(job, selectedBytes)) {
      return;
    }
    await ensureDiskHeadroom(selectedBytes, job.cacheKey);

    const numPieces = job.pieceHashes.length || Math.ceil(job.totalBytes / job.pieceLength);
    const requiredPieces = new Set<number>();
    for (const f of selectedFiles) {
      if (f.length <= 0) continue;
      const startPiece = Math.floor(f.offset / job.pieceLength);
      const endPiece = Math.floor((f.offset + f.length - 1) / job.pieceLength);
      for (let p = startPiece; p <= endPiece && p < numPieces; p++) {
        requiredPieces.add(p);
      }
    }

    job.totalBlocksExact = Math.max(1, Math.ceil(job.totalBytes / 16384));
    if (job.blocks.length === 0) {
      job.blocks = this.buildVisualBlocks(job.totalBytes, job.blockSize, 'pending');
    }

    const isSingleFile = job.files.length === 1;
    const fileHandles = new Map<number, { fh: fsp.FileHandle; file: TorrentFileEntry; path: string }>();

    try {
      if (isSingleFile) {
        const partPath = resolveConfinedCachePath(CACHE_DIR, job.cacheKey, '.part');
        const finalPath = resolveConfinedCachePath(CACHE_DIR, job.cacheKey, '.bin');
        job.partPath = partPath;
        job.finalPath = finalPath;
        const exists = fs.existsSync(partPath) && fs.statSync(partPath).size === job.totalBytes;
        const fh = await fsp.open(partPath, exists ? 'r+' : 'w+');
        if (!exists) await fh.truncate(job.totalBytes);
        fileHandles.set(0, { fh, file: job.files[0], path: partPath });
      } else {
        for (let i = 0; i < job.files.length; i++) {
          const f = job.files[i];
          if (f.selected === false) continue;
          const fPath = resolveConfinedCachePath(CACHE_DIR, `${job.cacheKey}_f${i}`, '.bin');
          const exists = fs.existsSync(fPath) && fs.statSync(fPath).size === f.length;
          const fh = await fsp.open(fPath, exists ? 'r+' : 'w+');
          if (!exists) await fh.truncate(f.length);
          fileHandles.set(i, { fh, file: f, path: fPath });
        }
      }

      const sortedEntries = Array.from(fileHandles.values()).sort(
        (a, b) => a.file.offset - b.file.offset
      );
      let verifiedBytesAccum = sortedEntries.reduce(
        (acc, e) => acc + (e.file.downloadedBytes ?? 0),
        0
      );

      const writePieceToFiles = async (
        pieceIndex: number,
        data: Buffer,
        visualStatus: BlockInfo['status'] = 'completed'
      ) => {
        const pieceGlobalStart = pieceIndex * job.pieceLength;
        const pieceGlobalEnd = pieceGlobalStart + data.length;

        // Binary search for the first file whose end > pieceGlobalStart
        let lo = 0;
        let hi = sortedEntries.length - 1;
        let firstIdx = sortedEntries.length;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const entry = sortedEntries[mid];
          if (entry.file.offset + entry.file.length > pieceGlobalStart) {
            firstIdx = mid;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }

        for (let k = firstIdx; k < sortedEntries.length; k++) {
          const entry = sortedEntries[k];
          const fStart = entry.file.offset;
          if (fStart >= pieceGlobalEnd) break;
          const fEnd = fStart + entry.file.length;
          const overlapStart = Math.max(pieceGlobalStart, fStart);
          const overlapEnd = Math.min(pieceGlobalEnd, fEnd);
          if (overlapStart < overlapEnd) {
            const slice = data.subarray(overlapStart - pieceGlobalStart, overlapEnd - pieceGlobalStart);
            await entry.fh.write(slice, 0, slice.length, overlapStart - fStart);
            const prevDownloaded = entry.file.downloadedBytes ?? 0;
            const nextDownloaded = Math.min(entry.file.length, prevDownloaded + slice.length);
            entry.file.downloadedBytes = nextDownloaded;
            verifiedBytesAccum += nextDownloaded - prevDownloaded;
          }
        }

        job.verifiedPieces = job.completedPieces.size;
        job.downloadedBytes = Math.min(job.selectedBytes, verifiedBytesAccum);
        job.completedBlocksExact = Math.min(
          job.totalBlocksExact,
          Math.floor(job.downloadedBytes / 16384)
        );
        this.markVisualBlocks(job, pieceGlobalStart, pieceGlobalEnd, visualStatus);
      };

      // Hydrate any matching pieces from Block-Level Cloud Cache first!
      await this.hydratePiecesFromBlockCache(job, requiredPieces, async (pieceIdx, data) => {
        job.completedPieces.add(pieceIdx);
        await writePieceToFiles(pieceIdx, data, 'cached');
      });

      job.status = 'downloading';
      job.startedAt = Date.now();
      job.statusNote =
        job.blockCacheHits > 0
          ? `${job.blockCacheHits} pieces hydrated from Cloud Block Cache · fetching remaining from swarm…`
          : `Connecting to BitTorrent swarm peers (${requiredPieces.size - job.completedPieces.size} pieces)…`;
      this.emit('update', this.getSnapshot());

      await runBitTorrentSwarm({
        infoHashHex: job.infoHash,
        totalLength: job.totalBytes,
        pieceLength: job.pieceLength,
        pieceHashes: job.pieceHashes,
        requiredPieces,
        completedPieces: job.completedPieces,
        trackers: job.trackers,
        initialPeers: preDiscoveredPeers,
        concurrency: job.concurrency,
        strategy: job.strategy,
        getStrategy: () => job.strategy,
        signal: controller.signal,
        hooks: {
          onPieceVerified: async (pieceIndex, data) => {
            await writePieceToFiles(pieceIndex, data, 'completed');
          },
          onReadVerifiedPiece: isSingleFile
            ? async (pieceIndex) => {
                const entry = fileHandles.get(0);
                if (!entry) return null;
                const offset = pieceIndex * job.pieceLength;
                const len = Math.min(job.pieceLength, job.totalBytes - offset);
                if (len <= 0) return null;
                const buf = Buffer.allocUnsafe(len);
                const { bytesRead } = await entry.fh.read(buf, 0, len, offset);
                return bytesRead === len ? buf : null;
              }
            : undefined,
          onStatsTick: (stats) => {
            job.swarmPeersFound = stats.swarmPeersFound;
            job.connectedPeers = stats.connectedPeers;
            job.unchokedPeers = stats.unchokedPeers;
            job.pexPeersDiscovered = stats.pexPeersDiscovered;

            const liveTotal = Math.min(job.selectedBytes, verifiedBytesAccum + stats.liveInFlightBytes);
            if (liveTotal > job.downloadedBytes) {
              job.downloadedBytes = liveTotal;
              job.completedBlocksExact = Math.min(job.totalBlocksExact, Math.floor(liveTotal / 16384));
            }

            let aggSpeed = 0;
            let activeCount = 0;
            for (let i = 0; i < job.workers.length; i++) {
              const slot = stats.slots[i];
              const w = job.workers[i];
              if (slot) {
                w.status = slot.status;
                w.currentBlock = slot.currentPiece;
                w.bytesTransferred = slot.bytesTransferred;
                w.speedBps = slot.speedBps;
                w.blocksCompleted = slot.blocksCompleted;
                w.pipelineDepth = slot.pipelineDepth;
                if (slot.status === 'fetching') {
                  aggSpeed += slot.speedBps;
                  activeCount++;
                }
              } else {
                w.status = 'idle';
                w.currentBlock = null;
                w.speedBps = 0;
              }
            }

            job.speedBps = aggSpeed;
            if (aggSpeed > job.peakSpeedBps) job.peakSpeedBps = aggSpeed;
            if (activeCount > 0) {
              const single = aggSpeed / activeCount;
              job.singleStreamBaselineBps =
                job.singleStreamBaselineBps > 0
                  ? Math.round(job.singleStreamBaselineBps * 0.7 + single * 0.3)
                  : Math.round(single);
            }
            const pexNote = stats.pexPeersDiscovered > 0 ? ` (+${stats.pexPeersDiscovered} PEX)` : '';
            job.statusNote = `${stats.connectedPeers} peers (${stats.unchokedPeers} unchoked) · ${stats.swarmPeersFound} discovered${pexNote}`;
          },
        },
      });
    } finally {
      for (const entry of fileHandles.values()) {
        await entry.fh.close();
      }
    }

    if (controller.signal.aborted) return;

    if (isSingleFile && job.partPath && job.finalPath) {
      await fsp.rename(job.partPath, job.finalPath);
      this.registerPiecesInBlockCache(job, job.finalPath, null);
      await this.finalizeJobSuccess(job, job.finalPath);
    } else {
      const manifestPath = resolveConfinedCachePath(CACHE_DIR, job.cacheKey, '.manifest.json');
      await fsp.writeFile(
        manifestPath,
        JSON.stringify({ name: job.name, infoHash: job.infoHash, files: job.files }, null, 2),
        'utf8'
      );
      job.finalPath = manifestPath;
      this.registerPiecesInBlockCache(job, manifestPath, fileHandles);
      await this.finalizeJobSuccess(job, manifestPath, true);
    }
  }

  private async finalizeJobSuccess(
    job: InternalJob,
    _finalPath: string,
    isMultiFile = false
  ): Promise<void> {
    const durationMs = Math.max(50, Date.now() - job.startedAt);
    const effectiveBytes = job.selectedBytes > 0 ? job.selectedBytes : job.totalBytes;
    const avgTotalBps = Math.round(effectiveBytes / (durationMs / 1000));
    if (job.peakSpeedBps < avgTotalBps) {
      job.peakSpeedBps = avgTotalBps;
    }
    if (job.singleStreamBaselineBps === 0 && job.concurrency > 0) {
      job.singleStreamBaselineBps = Math.round(avgTotalBps / Math.max(1, job.concurrency));
    }
    job.history.push({
      timestamp: Date.now(),
      aggregateBps: job.peakSpeedBps,
      singleStreamBps: job.singleStreamBaselineBps,
      activeConnections: 0,
    });

    const exportedPath = await this.exportJobToDownloadsDir(job, isMultiFile);

    const entry: CacheEntry = {
      key: job.cacheKey,
      name: job.name,
      infoHash: job.infoHash,
      sourceType: job.sourceType,
      sourceUrl: job.sourceUrl,
      totalBytes: effectiveBytes,
      blockSize: job.blockSize,
      totalBlocks: job.totalBlocksExact || job.blocks.length,
      hitCount: 0,
      originalDurationMs: durationMs,
      originalPeakBps: job.peakSpeedBps,
      verified: true,
      cachedAt: Date.now(),
      lastAccessedAt: Date.now(),
    };

    if (effectiveBytes <= this.config.maxCacheBytes) {
      this.cacheIndex.set(entry.key, entry);
      await this.evictCacheIfNeeded(entry.key);
    }
    await this.persistIndex();

    job.status = 'completed';
    job.httpResumeOffset = effectiveBytes;
    job.completedBlocksExact = job.totalBlocksExact;
    job.speedBps = 0;
    job.etaSeconds = 0;
    job.completedAt = Date.now();
    job.statusNote = exportedPath
      ? `Saved locally in ${USER_DOWNLOADS_SUBDIR ? 'Downloads/VeloStream' : 'downloads'}/${sanitizeDownloadFilename(job.name)}`
      : 'Completed & verified in Cloud Cache';
    for (const w of job.workers) {
      w.status = 'idle';
      w.currentBlock = null;
      w.speedBps = 0;
    }

    await this.persistJobsNow();
    this.emit('update', this.getSnapshot());
  }

  private async linkOrCopyFile(srcPath: string, destPath: string): Promise<void> {
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    try {
      await fsp.unlink(destPath);
    } catch {
      // Destination does not exist yet
    }
    try {
      // Instant 0-extra-byte hardlink so Cloud Cache eviction never deletes the user's downloaded file
      await fsp.link(srcPath, destPath);
    } catch {
      await fsp.copyFile(srcPath, destPath);
    }
  }

  private async exportJobToDownloadsDir(job: InternalJob, isMultiFile: boolean): Promise<string | null> {
    const targetDirs = USER_DOWNLOADS_SUBDIR ? [DOWNLOADS_DIR, USER_DOWNLOADS_SUBDIR] : [DOWNLOADS_DIR];
    let primarySaved: string | null = null;
    for (const baseDir of targetDirs) {
      try {
        await fsp.mkdir(baseDir, { recursive: true });
        if (!isMultiFile && job.files.length <= 1) {
          const srcPath = job.finalPath || resolveConfinedCachePath(CACHE_DIR, job.cacheKey, '.bin');
          if (!fs.existsSync(srcPath)) continue;
          const safeName = sanitizeDownloadFilename(job.name);
          const destPath = resolveConfinedRelativePath(baseDir, safeName);
          await this.linkOrCopyFile(srcPath, destPath);
          primarySaved = destPath;
        } else {
          const folderName = sanitizeDownloadFilename(job.name);
          for (let i = 0; i < job.files.length; i++) {
            const f = job.files[i];
            if (f.selected === false) continue;
            const srcPath = resolveConfinedCachePath(CACHE_DIR, `${job.cacheKey}_f${i}`, '.bin');
            if (!fs.existsSync(srcPath)) continue;
            const destPath = resolveConfinedRelativePath(baseDir, `${folderName}/${f.path}`);
            await this.linkOrCopyFile(srcPath, destPath);
            primarySaved = destPath;
          }
        }
      } catch {
        // Ignore cross-directory export error and continue
      }
    }
    return primarySaved;
  }

  private async executeMultiConnectionBlocks(
    job: InternalJob,
    fh: fsp.FileHandle,
    signal: AbortSignal,
    initialOffset = 0
  ): Promise<void> {
    interface ActiveHttpRange {
      id: number;
      start: number;
      end: number;
      size: number;
      startedAt: number;
      completed: boolean;
      controllers: Set<AbortController>;
    }

    const batchAbort = new AbortController();
    const onParentSignal = () => batchAbort.abort();
    if (signal.aborted) batchAbort.abort();
    else signal.addEventListener('abort', onParentSignal, { once: true });

    let nextOffset = Math.max(0, Math.min(initialOffset, job.totalBytes));
    let rangeSeq = 0;
    const activeRanges = new Map<number, ActiveHttpRange>();
    const mirrors =
      job.verifiedMirrors.length > 0 ? job.verifiedMirrors : [job.activeUrl || job.webSeeds[0]].filter(Boolean);

    const chooseChunkSize = (worker: InternalWorker): number => {
      const base = job.blockSize;
      if (worker.speedBps > 6 * 1024 * 1024) return Math.min(4 * 1024 * 1024, Math.max(base * 4, 2 * 1024 * 1024));
      if (worker.speedBps > 2 * 1024 * 1024) return Math.min(2 * 1024 * 1024, Math.max(base * 2, 1024 * 1024));
      return base;
    };

    const claimNextRange = async (
      worker: InternalWorker
    ): Promise<{ range: ActiveHttpRange; hedged: boolean } | null> => {
      while (!batchAbort.signal.aborted) {
        if (nextOffset < job.totalBytes) {
          const size = Math.min(chooseChunkSize(worker), job.totalBytes - nextOffset);
          const start = nextOffset;
          const end = start + size - 1;
          nextOffset += size;
          const range: ActiveHttpRange = {
            id: rangeSeq++,
            start,
            end,
            size,
            startedAt: Date.now(),
            completed: false,
            controllers: new Set(),
          };
          activeRanges.set(range.id, range);
          return { range, hedged: false };
        }

        if (activeRanges.size === 0) return null;

        // Speculative Hedging: steal slow tail ranges running > 900ms so fast lanes never sit idle
        const now = Date.now();
        let slowest: ActiveHttpRange | null = null;
        for (const r of activeRanges.values()) {
          if (!r.completed && r.controllers.size < 2 && now - r.startedAt > 900) {
            if (!slowest || r.startedAt < slowest.startedAt) slowest = r;
          }
        }
        if (slowest) return { range: slowest, hedged: true };

        // Wait briefly instead of killing fast workers while tail ranges approach hedge threshold
        worker.status = 'idle';
        worker.currentBlock = null;
        worker.speedBps = 0;
        await new Promise((r) => setTimeout(r, 150));
      }
      return null;
    };

    const syncVisualRange = (start: number, end: number, status: BlockInfo['status'], workerId: number | null) => {
      for (const vb of job.blocks) {
        if (vb.end >= start && vb.start <= end) {
          vb.status = status;
          vb.workerId = workerId;
          if (status === 'completed') vb.bytesDone = vb.size;
        }
      }
    };

    const runWorker = async (worker: InternalWorker): Promise<void> => {
      worker.windowStart = Date.now();
      worker.windowBytes = 0;

      while (!batchAbort.signal.aborted) {
        const claimed = await claimNextRange(worker);
        if (!claimed) {
          worker.status = 'idle';
          worker.currentBlock = null;
          worker.speedBps = 0;
          return;
        }

        const { range } = claimed;
        worker.status = 'fetching';
        worker.currentBlock = range.id;
        syncVisualRange(range.start, range.end, 'active', worker.id);

        let success = false;
        let lastErr: unknown;

        for (let attempt = 0; attempt < 3 && !batchAbort.signal.aborted && !range.completed; attempt++) {
          const mirrorUrl = mirrors[(range.id + attempt + worker.id) % mirrors.length];
          const rangeAbort = new AbortController();
          const onParentAbort = () => rangeAbort.abort();
          batchAbort.signal.addEventListener('abort', onParentAbort, { once: true });
          range.controllers.add(rangeAbort);

          let streamedBytes = 0;
          try {
            const { statusCode, body } = await fetchRangeBody(
              mirrorUrl,
              { Range: `bytes=${range.start}-${range.end}` },
              rangeAbort.signal,
              (chunk) => {
                if (range.completed || batchAbort.signal.aborted) return;
                const counted = Math.min(chunk.length, Math.max(0, range.size - streamedBytes));
                if (counted > 0) {
                  streamedBytes += counted;
                  worker.bytesTransferred += counted;
                  worker.windowBytes += counted;
                  if (!claimed.hedged) {
                    job.downloadedBytes = Math.min(job.totalBytes, job.downloadedBytes + counted);
                  }
                }
              }
            );

            if (range.completed) {
              success = true;
              break;
            }
            if (statusCode !== 206 && statusCode !== 200) {
              throw new Error(`Unexpected HTTP ${statusCode} for range #${range.id}.`);
            }
            if (body.length < range.size) {
              throw new Error(`Incomplete range #${range.id}: expected ${range.size} bytes, got ${body.length}.`);
            }

            if (batchAbort.signal.aborted) return;
            const slice = body.length > range.size ? body.subarray(0, range.size) : body;
            await fh.write(slice, 0, slice.length, range.start);

            if (!range.completed) {
              range.completed = true;
              activeRanges.delete(range.id);
              let minActiveStart = nextOffset;
              for (const r of activeRanges.values()) {
                if (r.start < minActiveStart) minActiveStart = r.start;
              }
              if (minActiveStart > job.httpResumeOffset) {
                job.httpResumeOffset = minActiveStart;
              }
              if (claimed.hedged) {
                job.downloadedBytes = Math.min(job.totalBytes, job.downloadedBytes + slice.length);
              }
              job.completedBlocksExact = Math.min(
                job.totalBlocksExact,
                job.completedBlocksExact + Math.max(1, Math.round(range.size / job.blockSize))
              );
              worker.blocksCompleted += 1;
              syncVisualRange(range.start, range.end, 'completed', worker.id);

              // Cancel any slower duplicate hedged controllers on this range
              for (const c of range.controllers) {
                if (c !== rangeAbort) c.abort();
              }
            }
            success = true;
            break;
          } catch (err) {
            lastErr = err;
            if (range.completed) {
              success = true;
              break;
            }
            if (!claimed.hedged && streamedBytes > 0) {
              job.downloadedBytes = Math.max(0, job.downloadedBytes - streamedBytes);
            }
            if (batchAbort.signal.aborted) break;
            await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
          } finally {
            range.controllers.delete(rangeAbort);
            batchAbort.signal.removeEventListener('abort', onParentAbort);
          }
        }

        if (batchAbort.signal.aborted) {
          if (!range.completed) syncVisualRange(range.start, range.end, 'pending', null);
          return;
        }

        if (!success && !range.completed) {
          syncVisualRange(range.start, range.end, 'error', worker.id);
          worker.status = 'error';
          batchAbort.abort();
          throw lastErr instanceof Error ? lastErr : new Error(`Range #${range.id} failed after retries.`);
        }
      }
    };

    try {
      await Promise.all(job.workers.map((w) => runWorker(w)));
    } finally {
      batchAbort.abort();
      signal.removeEventListener('abort', onParentSignal);
    }
  }

  private async executeSingleStreamFallback(
    job: InternalJob,
    fh: fsp.FileHandle,
    signal: AbortSignal
  ): Promise<void> {
    const targetUrl = job.activeUrl || job.webSeeds[0];
    if (!targetUrl) throw new Error('No active upstream URL.');
    const worker = job.workers[0];
    worker.status = 'fetching';
    worker.windowStart = Date.now();
    worker.windowBytes = 0;

    const { res } = await requestWithSafeRedirects(targetUrl, 'GET', {}, signal);
    const status = res.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      res.resume();
      throw new Error(`Upstream returned HTTP ${status}.`);
    }

    let offset = 0;
    for await (const rawChunk of res) {
      if (signal.aborted) {
        res.destroy();
        throw new Error('Aborted');
      }
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      await fh.write(chunk, 0, chunk.length, offset);
      offset += chunk.length;
      job.downloadedBytes = Math.min(job.totalBytes, offset);
      worker.bytesTransferred += chunk.length;
      worker.windowBytes += chunk.length;

      for (const b of job.blocks) {
        if (b.end < offset) {
          b.status = 'completed';
          b.bytesDone = b.size;
        } else if (b.start < offset) {
          b.status = 'active';
          b.bytesDone = offset - b.start;
        }
      }
    }

    for (const b of job.blocks) {
      b.status = 'completed';
      b.bytesDone = b.size;
    }
    job.completedBlocksExact = job.totalBlocksExact;
  }

  private async verifyTorrentPieces(job: InternalJob, filePath: string): Promise<void> {
    const fh = await fsp.open(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(Math.min(job.pieceLength, 4 * 1024 * 1024));
      let verified = 0;
      for (let i = 0; i < job.pieceHashes.length; i++) {
        const pieceOffset = i * job.pieceLength;
        const pieceLen = Math.min(job.pieceLength, job.totalBytes - pieceOffset);
        if (pieceLen <= 0) break;

        const hasher = crypto.createHash('sha1');
        let readSoFar = 0;
        while (readSoFar < pieceLen) {
          const toRead = Math.min(buf.length, pieceLen - readSoFar);
          const { bytesRead } = await fh.read(buf, 0, toRead, pieceOffset + readSoFar);
          if (bytesRead <= 0) break;
          hasher.update(buf.subarray(0, bytesRead));
          readSoFar += bytesRead;
        }

        const digest = hasher.digest('hex');
        if (digest !== job.pieceHashes[i]) {
          throw new Error(`SHA-1 verification failed at piece #${i}.`);
        }
        verified++;
        job.verifiedPieces = verified;
        if (i % 10 === 0) {
          this.emit('update', this.getSnapshot());
        }
      }
    } finally {
      await fh.close();
    }
  }

  private async evictCacheIfNeeded(protectedKey?: string): Promise<void> {
    let total = Array.from(this.cacheIndex.values()).reduce((acc, e) => acc + e.totalBytes, 0);
    if (total <= this.config.maxCacheBytes) return;

    const sorted = Array.from(this.cacheIndex.values()).sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
    for (const entry of sorted) {
      if (total <= this.config.maxCacheBytes) break;
      if (protectedKey && entry.key === protectedKey) continue;
      try {
        const p = resolveConfinedCachePath(CACHE_DIR, entry.key, '.bin');
        await fsp.unlink(p);
      } catch {
        // Ignore
      }
      this.cacheIndex.delete(entry.key);
      total -= entry.totalBytes;
    }
  }

  async updateSelectedFiles(id: string, selectedIndices: number[]): Promise<DownloadJobView | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    const set = new Set(selectedIndices);
    for (let i = 0; i < job.files.length; i++) {
      job.files[i].selected = set.has(i);
    }
    job.selectedBytes = job.files.reduce((acc, f) => acc + (f.selected !== false ? f.length : 0), 0);

    if (job.status === 'downloading' || job.status === 'probing') {
      job.abortController?.abort();
      setTimeout(() => void this.runJobPipeline(job), 150);
    } else if (job.status === 'error' || job.status === 'paused') {
      void this.runJobPipeline(job);
    }
    this.schedulePersistJobs();
    this.emit('update', this.getSnapshot());
    return this.serializeJob(job);
  }

  async updateJobStrategy(id: string, strategy: PieceStrategy): Promise<DownloadJobView | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    job.strategy = strategy;
    this.schedulePersistJobs();
    this.emit('update', this.getSnapshot());
    return this.serializeJob(job);
  }

  async pauseJob(id: string): Promise<DownloadJobView | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (job.status === 'downloading' || job.status === 'probing' || job.status === 'verifying') {
      job.status = 'paused';
      job.abortController?.abort();
      job.speedBps = 0;
      job.statusNote = 'Paused — click Resume to continue';
      for (const w of job.workers) {
        w.status = 'idle';
        w.currentBlock = null;
        w.speedBps = 0;
      }
      await this.persistJobsNow();
      this.emit('update', this.getSnapshot());
    }
    return this.serializeJob(job);
  }

  async resumeJob(id: string): Promise<DownloadJobView | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (job.directStreamOnly) {
      job.statusNote = 'Click "Stream to PC" to save directly to your computer without filling server RAM.';
      this.emit('update', this.getSnapshot());
      return this.serializeJob(job);
    }
    if (job.status === 'paused' || job.status === 'error') {
      void this.runJobPipeline(job);
    }
    return this.serializeJob(job);
  }

  async streamJobDirectToResponse(
    id: string,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'Job not found.' }));
      return;
    }

    if (job.abortController) {
      job.abortController.abort();
    }
    if (job.activeRunPromise) {
      await job.activeRunPromise.catch(() => {});
    }

    const controller = new AbortController();
    job.abortController = controller;
    job.errorMessage = null;
    job.speedBps = 0;

    let clientClosed = false;
    const onClose = () => {
      if (!res.writableEnded) {
        clientClosed = true;
        controller.abort();
      }
    };
    req.on('close', onClose);
    res.on('close', onClose);

    const run = (async () => {
      try {
        const candidateUrl = job.activeUrl || job.verifiedMirrors[0] || job.webSeeds[0];
        const selectedFiles = job.files.filter((f) => f.selected !== false);
        const canHttpStream = Boolean(candidateUrl) && (job.sourceType === 'url' || job.files.length <= 1);

        if (canHttpStream && candidateUrl) {
          if (job.totalBytes <= 0 || job.verifiedMirrors.length === 0) {
            job.status = 'probing';
            this.emit('update', this.getSnapshot());
            const probed = await Promise.all(
              job.webSeeds.map(async (u) => {
                try {
                  const m = await probeRemoteFile(u, controller.signal);
                  return m.contentLength > 0 ? m : null;
                } catch {
                  return null;
                }
              })
            );
            const validMetas = probed.filter((m): m is HttpResponseMeta => m !== null);
            const primary = validMetas[0];
            if (!primary) {
              throw new Error('Unable to reach upstream URL for direct streaming.');
            }
            job.activeUrl = primary.finalUrl;
            job.totalBytes = primary.contentLength;
            job.selectedBytes = primary.contentLength;
            job.rangeSupported = primary.acceptRanges;
            job.verifiedMirrors = validMetas
              .filter((m) => m.contentLength === primary.contentLength && m.acceptRanges)
              .map((m) => m.finalUrl);
            if (job.verifiedMirrors.length === 0) {
              job.verifiedMirrors = [primary.finalUrl];
            }
          }

          if (controller.signal.aborted || clientClosed) return;

          if (!job.rangeSupported) {
            job.concurrency = 1;
            job.workers = job.workers.slice(0, 1);
          }

          job.downloadedBytes = 0;
          job.completedBlocksExact = 0;
          job.totalBlocksExact = Math.max(1, Math.ceil(job.totalBytes / job.blockSize));
          job.blocks = this.buildVisualBlocks(job.totalBytes, job.blockSize, 'pending');
          job.status = 'downloading';
          job.startedAt = Date.now();
          job.statusNote = `Streaming direct to PC across ${job.concurrency} parallel connections (48 MB rolling buffer)`;

          const safeName = sanitizeDownloadFilename(job.name);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
          if (job.totalBytes > 0) {
            res.setHeader('Content-Length', String(job.totalBytes));
          }
          res.setHeader('Cache-Control', 'no-store');
          if (typeof (res as { flushHeaders?: () => void }).flushHeaders === 'function') {
            (res as { flushHeaders: () => void }).flushHeaders();
          }

          this.emit('update', this.getSnapshot());

          if (job.rangeSupported && job.totalBytes > 0) {
            await this.executeDirectHttpStream(job, res, controller.signal);
          } else {
            await this.executeDirectSingleHttpStream(job, res, controller.signal);
          }

          if (!controller.signal.aborted && !clientClosed) {
            if (!res.writableEnded) res.end();
            job.status = 'completed';
            job.speedBps = 0;
            job.etaSeconds = 0;
            job.completedAt = Date.now();
            job.completedBlocksExact = job.totalBlocksExact;
            job.statusNote = 'Streamed straight to your PC Downloads (0 cloud storage used)';
            for (const w of job.workers) {
              w.status = 'idle';
              w.currentBlock = null;
              w.speedBps = 0;
            }
            this.schedulePersistJobs();
            this.emit('update', this.getSnapshot());
          }
          return;
        }

        // Single-file (or 1 selected file) BitTorrent swarm sliding-window direct stream
        if (job.sourceType === 'torrent' || job.sourceType === 'magnet') {
          const peerId = Buffer.concat([Buffer.from('-VS1000-'), crypto.randomBytes(12)]);
          let preDiscoveredPeers: Awaited<ReturnType<typeof discoverSwarmPeers>> | undefined;
          if (job.totalBytes === 0 || job.pieceHashes.length === 0) {
            job.status = 'probing';
            this.emit('update', this.getSnapshot());
            const peers = await discoverSwarmPeers(job.trackers, job.infoHash, peerId);
            preDiscoveredPeers = peers;
            job.swarmPeersFound = peers.length;
            const rawInfo = await fetchMagnetMetadataFromPeers(peers, job.infoHash, peerId, controller.signal);
            if (!rawInfo) throw new Error('Unable to retrieve magnet metadata for streaming.');
            const meta = parseInfoDictBuffer(rawInfo);
            job.name = meta.name;
            job.totalBytes = meta.totalLength;
            job.pieceLength = meta.pieceLength;
            job.pieceHashes = meta.pieceHashes;
            job.totalPieces = meta.pieceHashes.length;
            job.files = meta.files;
            job.selectedBytes = meta.totalLength;
          }

          const targetFile =
            selectedFiles[0] ??
            job.files[0] ?? {
              index: 0,
              path: job.name,
              length: job.totalBytes,
              offset: 0,
              selected: true,
              downloadedBytes: 0,
            };

          const targetStart = targetFile.offset;
          const targetEnd = targetStart + targetFile.length;
          const numPieces = job.pieceHashes.length || Math.ceil(job.totalBytes / job.pieceLength);
          const startPiece = Math.floor(targetStart / job.pieceLength);
          const endPiece = Math.floor(Math.max(targetStart, targetEnd - 1) / job.pieceLength);
          const requiredPieces = new Set<number>();
          for (let p = startPiece; p <= endPiece && p < numPieces; p++) {
            requiredPieces.add(p);
          }

          job.downloadedBytes = 0;
          job.completedBlocksExact = 0;
          job.totalBlocksExact = Math.max(1, Math.ceil(targetFile.length / 16384));
          job.blocks = this.buildVisualBlocks(job.totalBytes, job.blockSize, 'pending');
          job.status = 'downloading';
          job.startedAt = Date.now();
          job.statusNote = 'Streaming verified BitTorrent pieces directly to PC (48 MB rolling window)';

          const outName = sanitizeDownloadFilename(path.basename(targetFile.path) || job.name);
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Disposition', `attachment; filename="${outName}"`);
          res.setHeader('Content-Length', String(targetFile.length));
          res.setHeader('Cache-Control', 'no-store');
          if (typeof (res as { flushHeaders?: () => void }).flushHeaders === 'function') {
            (res as { flushHeaders: () => void }).flushHeaders();
          }

          this.emit('update', this.getSnapshot());

          const windowPieces = Math.max(4, Math.floor((48 * 1024 * 1024) / Math.max(1, job.pieceLength)));
          let cursorPiece = startPiece;
          const readyPieces = new Map<number, Buffer>();
          let flushChain = Promise.resolve();
          const swarmCompleted = new Set<number>();

          const writeWithBackpressure = async (buf: Buffer): Promise<void> => {
            if (controller.signal.aborted || clientClosed || res.destroyed) return;
            if (!res.write(buf)) {
              await new Promise<void>((resolve) => {
                const done = () => {
                  res.off('drain', done);
                  controller.signal.removeEventListener('abort', done);
                  resolve();
                };
                res.once('drain', done);
                controller.signal.addEventListener('abort', done, { once: true });
              });
            }
          };

          await runBitTorrentSwarm({
            infoHashHex: job.infoHash,
            totalLength: job.totalBytes,
            pieceLength: job.pieceLength,
            pieceHashes: job.pieceHashes,
            requiredPieces,
            completedPieces: swarmCompleted,
            trackers: job.trackers,
            initialPeers: preDiscoveredPeers,
            concurrency: job.concurrency,
            strategy: 'sequential',
            getStrategy: () => 'sequential',
            getMaxAllowedPiece: () => cursorPiece + windowPieces,
            signal: controller.signal,
            hooks: {
              onPieceVerified: async (pieceIndex, data) => {
                readyPieces.set(pieceIndex, data);
                flushChain = flushChain.then(async () => {
                  while (readyPieces.has(cursorPiece) && !controller.signal.aborted && !clientClosed) {
                    const pData = readyPieces.get(cursorPiece)!;
                    readyPieces.delete(cursorPiece);
                    const pStart = cursorPiece * job.pieceLength;
                    const pEnd = pStart + pData.length;
                    const overlapStart = Math.max(pStart, targetStart);
                    const overlapEnd = Math.min(pEnd, targetEnd);
                    if (overlapStart < overlapEnd) {
                      const slice = pData.subarray(overlapStart - pStart, overlapEnd - pStart);
                      await writeWithBackpressure(slice);
                      job.downloadedBytes = Math.min(targetFile.length, job.downloadedBytes + slice.length);
                      job.completedBlocksExact = Math.min(
                        job.totalBlocksExact,
                        Math.round(job.downloadedBytes / 16384)
                      );
                      this.markVisualBlocks(job, overlapStart, overlapEnd, 'completed');
                    }
                    job.verifiedPieces += 1;
                    cursorPiece++;
                  }
                });
                await flushChain;
              },
              onStatsTick: (stats) => {
                job.swarmPeersFound = stats.swarmPeersFound;
                job.connectedPeers = stats.connectedPeers;
                job.unchokedPeers = stats.unchokedPeers;
                job.pexPeersDiscovered = stats.pexPeersDiscovered;
                let aggBps = 0;
                let laneSum = 0;
                let fetchingCount = 0;
                for (let i = 0; i < job.workers.length; i++) {
                  const slot = stats.slots[i];
                  const w = job.workers[i];
                  if (slot) {
                    w.status = slot.status;
                    w.currentBlock = slot.currentPiece;
                    w.speedBps = slot.speedBps;
                    w.bytesTransferred = slot.bytesTransferred;
                    w.blocksCompleted = slot.blocksCompleted;
                    w.pipelineDepth = slot.pipelineDepth;
                    if (slot.status === 'fetching') {
                      aggBps += slot.speedBps;
                      laneSum += slot.speedBps;
                      fetchingCount++;
                    }
                  } else {
                    w.status = 'idle';
                    w.speedBps = 0;
                  }
                }
                job.speedBps = Math.round(aggBps);
                if (job.speedBps > job.peakSpeedBps) job.peakSpeedBps = job.speedBps;
                if (fetchingCount > 0) {
                  job.singleStreamBaselineBps = Math.round(laneSum / fetchingCount);
                }
              },
            },
          });

          await flushChain;
          readyPieces.clear();

          if (!controller.signal.aborted && !clientClosed) {
            if (!res.writableEnded) res.end();
            job.status = 'completed';
            job.speedBps = 0;
            job.etaSeconds = 0;
            job.completedAt = Date.now();
            job.completedBlocksExact = job.totalBlocksExact;
            job.statusNote = 'Streamed straight to your PC Downloads via BitTorrent (0 cloud storage used)';
            for (const w of job.workers) {
              w.status = 'idle';
              w.currentBlock = null;
              w.speedBps = 0;
            }
            this.schedulePersistJobs();
            this.emit('update', this.getSnapshot());
          }
          return;
        }

        throw new Error('Selected job cannot be streamed directly.');
      } catch (err) {
        if (controller.signal.aborted || clientClosed) {
          job.status = 'paused';
          job.speedBps = 0;
          job.statusNote = job.directStreamOnly
            ? 'Direct stream cancelled — click Stream to PC to restart'
            : 'Paused';
          for (const w of job.workers) {
            w.status = 'idle';
            w.currentBlock = null;
            w.speedBps = 0;
          }
          this.schedulePersistJobs();
          this.emit('update', this.getSnapshot());
        } else {
          job.status = 'error';
          job.speedBps = 0;
          job.errorMessage = err instanceof Error ? err.message : 'Direct stream failed.';
          for (const w of job.workers) {
            w.status = 'idle';
            w.currentBlock = null;
            w.speedBps = 0;
          }
          this.schedulePersistJobs();
          this.emit('update', this.getSnapshot());
        }
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: job.errorMessage || 'Direct stream failed.' }));
        } else if (!res.destroyed) {
          res.destroy();
        }
      } finally {
        req.off('close', onClose);
        res.off('close', onClose);
      }
    })().finally(() => {
      if (job.activeRunPromise === run) job.activeRunPromise = null;
    });
    job.activeRunPromise = run;
    return run;
  }

  private async executeDirectHttpStream(
    job: InternalJob,
    res: http.ServerResponse,
    signal: AbortSignal
  ): Promise<void> {
    interface ActiveHttpRange {
      id: number;
      start: number;
      end: number;
      size: number;
      startedAt: number;
      completed: boolean;
      controllers: Set<AbortController>;
    }

    const MAX_STREAM_WINDOW_BYTES = 48 * 1024 * 1024;
    const batchAbort = new AbortController();
    const onParentSignal = () => batchAbort.abort();
    if (signal.aborted) batchAbort.abort();
    else signal.addEventListener('abort', onParentSignal, { once: true });

    let nextOffset = 0;
    let flushOffset = 0;
    let bufferedBytes = 0;
    let rangeSeq = 0;
    const activeRanges = new Map<number, ActiveHttpRange>();
    const readyChunks = new Map<number, Buffer>();
    const windowWaiters: Array<() => void> = [];
    const mirrors =
      job.verifiedMirrors.length > 0 ? job.verifiedMirrors : [job.activeUrl || job.webSeeds[0]].filter(Boolean);

    const notifyWaiters = () => {
      while (windowWaiters.length > 0) {
        const w = windowWaiters.shift();
        if (w) w();
      }
    };

    const waitWindowOrAbort = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        if (batchAbort.signal.aborted) {
          resolve();
          return;
        }
        const onDone = () => {
          clearTimeout(timer);
          batchAbort.signal.removeEventListener('abort', onDone);
          resolve();
        };
        const timer = setTimeout(() => {
          const idx = windowWaiters.indexOf(onDone);
          if (idx >= 0) windowWaiters.splice(idx, 1);
          batchAbort.signal.removeEventListener('abort', onDone);
          resolve();
        }, ms);
        windowWaiters.push(onDone);
        batchAbort.signal.addEventListener('abort', onDone, { once: true });
      });

    let pumping = false;
    let pumpPromise: Promise<void> | null = null;
    const pumpFlush = async (): Promise<void> => {
      if (pumping) return pumpPromise ?? Promise.resolve();
      pumping = true;
      pumpPromise = (async () => {
        try {
          while (readyChunks.has(flushOffset) && !batchAbort.signal.aborted && !res.destroyed) {
            const buf = readyChunks.get(flushOffset)!;
            readyChunks.delete(flushOffset);
            bufferedBytes = Math.max(0, bufferedBytes - buf.length);
            const start = flushOffset;
            flushOffset += buf.length;
            syncVisualRange(start, flushOffset - 1, 'completed', null);
            notifyWaiters();
            if (!res.write(buf)) {
              await new Promise<void>((resolve) => {
                const done = () => {
                  res.off('drain', done);
                  res.off('close', done);
                  batchAbort.signal.removeEventListener('abort', done);
                  resolve();
                };
                res.once('drain', done);
                res.once('close', done);
                batchAbort.signal.addEventListener('abort', done, { once: true });
              });
            }
          }
        } finally {
          pumping = false;
          pumpPromise = null;
        }
      })();
      return pumpPromise;
    };

    const chooseChunkSize = (worker: InternalWorker): number => {
      const base = Math.max(job.blockSize, 512 * 1024);
      if (worker.speedBps > 6 * 1024 * 1024) return Math.min(2 * 1024 * 1024, base * 4);
      if (worker.speedBps > 2 * 1024 * 1024) return Math.min(1024 * 1024, base * 2);
      return Math.min(1024 * 1024, base);
    };

    const claimNextRange = async (
      worker: InternalWorker
    ): Promise<{ range: ActiveHttpRange; hedged: boolean } | null> => {
      while (!batchAbort.signal.aborted) {
        const windowFull =
          nextOffset - flushOffset >= MAX_STREAM_WINDOW_BYTES || bufferedBytes >= MAX_STREAM_WINDOW_BYTES;

        if (!windowFull && nextOffset < job.totalBytes) {
          const size = Math.min(chooseChunkSize(worker), job.totalBytes - nextOffset);
          const start = nextOffset;
          const end = start + size - 1;
          nextOffset += size;
          const range: ActiveHttpRange = {
            id: rangeSeq++,
            start,
            end,
            size,
            startedAt: Date.now(),
            completed: false,
            controllers: new Set(),
          };
          activeRanges.set(range.id, range);
          return { range, hedged: false };
        }

        if (nextOffset >= job.totalBytes && activeRanges.size === 0) return null;

        // Speculatively hedge head-of-line / slow tail ranges so the sliding window never stalls
        const now = Date.now();
        let candidate: ActiveHttpRange | null = null;
        for (const r of activeRanges.values()) {
          if (r.completed || r.controllers.size >= 2) continue;
          const threshold = r.start === flushOffset ? 650 : 900;
          if (now - r.startedAt > threshold) {
            if (!candidate || r.start < candidate.start) candidate = r;
          }
        }
        if (candidate) return { range: candidate, hedged: true };

        worker.status = 'idle';
        worker.currentBlock = null;
        worker.speedBps = 0;
        await waitWindowOrAbort(120);
      }
      return null;
    };

    const syncVisualRange = (start: number, end: number, status: BlockInfo['status'], workerId: number | null) => {
      for (const vb of job.blocks) {
        if (vb.end >= start && vb.start <= end) {
          vb.status = status;
          vb.workerId = workerId;
          if (status === 'completed') vb.bytesDone = vb.size;
        }
      }
    };

    const runWorker = async (worker: InternalWorker): Promise<void> => {
      worker.windowStart = Date.now();
      worker.windowBytes = 0;

      while (!batchAbort.signal.aborted) {
        const claimed = await claimNextRange(worker);
        if (!claimed) {
          worker.status = 'idle';
          worker.currentBlock = null;
          worker.speedBps = 0;
          return;
        }

        const { range } = claimed;
        worker.status = 'fetching';
        worker.currentBlock = range.id;
        syncVisualRange(range.start, range.end, 'active', worker.id);

        let success = false;
        let lastErr: unknown;

        for (let attempt = 0; attempt < 3 && !batchAbort.signal.aborted && !range.completed; attempt++) {
          const mirrorUrl = mirrors[(range.id + attempt + worker.id) % mirrors.length];
          const rangeAbort = new AbortController();
          const onAbort = () => rangeAbort.abort();
          batchAbort.signal.addEventListener('abort', onAbort, { once: true });
          range.controllers.add(rangeAbort);

          let streamedBytes = 0;
          try {
            const { statusCode, body } = await fetchRangeBody(
              mirrorUrl,
              { Range: `bytes=${range.start}-${range.end}` },
              rangeAbort.signal,
              (chunk) => {
                if (range.completed || batchAbort.signal.aborted) return;
                const counted = Math.min(chunk.length, Math.max(0, range.size - streamedBytes));
                if (counted > 0) {
                  streamedBytes += counted;
                  worker.bytesTransferred += counted;
                  worker.windowBytes += counted;
                  if (!claimed.hedged) {
                    job.downloadedBytes = Math.min(job.totalBytes, job.downloadedBytes + counted);
                  }
                }
              }
            );

            if (range.completed) {
              success = true;
              break;
            }
            if (statusCode !== 206 && statusCode !== 200) {
              throw new Error(`Unexpected HTTP ${statusCode} for range #${range.id}.`);
            }
            if (body.length < range.size) {
              throw new Error(`Incomplete range #${range.id}: expected ${range.size} bytes, got ${body.length}.`);
            }

            if (batchAbort.signal.aborted) return;
            const slice = body.length > range.size ? body.subarray(0, range.size) : body;

            if (!range.completed) {
              range.completed = true;
              activeRanges.delete(range.id);
              readyChunks.set(range.start, slice);
              bufferedBytes += slice.length;
              if (claimed.hedged) {
                job.downloadedBytes = Math.min(job.totalBytes, job.downloadedBytes + slice.length);
              }
              job.completedBlocksExact = Math.min(
                job.totalBlocksExact,
                job.completedBlocksExact + Math.max(1, Math.round(range.size / job.blockSize))
              );
              worker.blocksCompleted += 1;

              for (const c of range.controllers) {
                if (c !== rangeAbort) c.abort();
              }
              void pumpFlush();
            }
            success = true;
            break;
          } catch (err) {
            lastErr = err;
            if (range.completed) {
              success = true;
              break;
            }
            if (!claimed.hedged && streamedBytes > 0) {
              job.downloadedBytes = Math.max(0, job.downloadedBytes - streamedBytes);
            }
            if (batchAbort.signal.aborted) break;
            await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
          } finally {
            range.controllers.delete(rangeAbort);
            batchAbort.signal.removeEventListener('abort', onAbort);
          }
        }

        if (batchAbort.signal.aborted) return;

        if (!success && !range.completed) {
          syncVisualRange(range.start, range.end, 'error', worker.id);
          worker.status = 'error';
          batchAbort.abort();
          notifyWaiters();
          throw lastErr instanceof Error ? lastErr : new Error(`Range #${range.id} failed after retries.`);
        }
      }
    };

    try {
      await Promise.all(job.workers.map((w) => runWorker(w)));
      await pumpFlush();
    } finally {
      readyChunks.clear();
      batchAbort.abort();
      notifyWaiters();
      signal.removeEventListener('abort', onParentSignal);
    }
  }

  private async executeDirectSingleHttpStream(
    job: InternalJob,
    res: http.ServerResponse,
    signal: AbortSignal
  ): Promise<void> {
    const targetUrl = job.activeUrl || job.webSeeds[0];
    if (!targetUrl) throw new Error('No active upstream URL.');
    const worker = job.workers[0];
    worker.status = 'fetching';
    worker.windowStart = Date.now();
    worker.windowBytes = 0;

    const { res: upstream } = await requestWithSafeRedirects(targetUrl, 'GET', {}, signal);
    const status = upstream.statusCode ?? 0;
    if (status < 200 || status >= 300) {
      upstream.resume();
      throw new Error(`Upstream returned HTTP ${status}.`);
    }

    let offset = 0;
    for await (const rawChunk of upstream) {
      if (signal.aborted || res.destroyed) {
        upstream.destroy();
        throw new Error('Aborted');
      }
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (!res.write(chunk)) {
        await new Promise<void>((resolve) => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            signal.removeEventListener('abort', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
          signal.addEventListener('abort', done, { once: true });
        });
      }
      offset += chunk.length;
      job.downloadedBytes = job.totalBytes > 0 ? Math.min(job.totalBytes, offset) : offset;
      worker.bytesTransferred += chunk.length;
      worker.windowBytes += chunk.length;
      for (const b of job.blocks) {
        if (b.end < offset) {
          b.status = 'completed';
          b.bytesDone = b.size;
        } else if (b.start < offset) {
          b.status = 'active';
          b.bytesDone = offset - b.start;
        }
      }
    }

    for (const b of job.blocks) {
      b.status = 'completed';
      b.bytesDone = b.size;
    }
    job.completedBlocksExact = job.totalBlocksExact;
  }

  async attachWebSeed(id: string, mirrorInput: string): Promise<DownloadJobView | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    const rawList = mirrorInput.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    if (rawList.length === 0) throw new Error('Mirror URL is required.');

    for (const raw of rawList) {
      const validated = await validateOutboundUrl(raw);
      const cleanUrl = validated.toString();
      if (!job.webSeeds.includes(cleanUrl)) {
        job.webSeeds.unshift(cleanUrl);
      }
      if (!job.sourceUrl) job.sourceUrl = cleanUrl;
    }

    if (job.status === 'error' || job.status === 'paused') {
      void this.runJobPipeline(job);
    }
    this.schedulePersistJobs();
    this.emit('update', this.getSnapshot());
    return this.serializeJob(job);
  }

  async deleteJob(id: string): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job) return false;
    job.abortController?.abort();
    if (job.partPath && (job.status === 'downloading' || job.status === 'paused' || job.status === 'error')) {
      try {
        await fsp.unlink(job.partPath);
      } catch {
        // Ignore
      }
    }
    this.jobs.delete(id);
    await this.persistJobsNow();
    this.emit('update', this.getSnapshot());
    return true;
  }

  getJobDownloadFile(id: string): { path: string; name: string; size: number } | null {
    const job = this.jobs.get(id);
    if (!job || (job.status !== 'completed' && job.status !== 'cache_hit')) {
      return null;
    }
    const exportDirs = USER_DOWNLOADS_SUBDIR ? [DOWNLOADS_DIR, USER_DOWNLOADS_SUBDIR] : [DOWNLOADS_DIR];
    if (job.files.length > 1) {
      const folderName = sanitizeDownloadFilename(job.name);
      for (let idx = 0; idx < job.files.length; idx++) {
        const f = job.files[idx];
        const cachePath = resolveConfinedCachePath(CACHE_DIR, `${job.cacheKey}_f${idx}`, '.bin');
        if (fs.existsSync(cachePath)) {
          return { path: cachePath, name: path.basename(f.path), size: f.length };
        }
        for (const baseDir of exportDirs) {
          try {
            const dlPath = resolveConfinedRelativePath(baseDir, `${folderName}/${f.path}`);
            if (fs.existsSync(dlPath)) {
              return { path: dlPath, name: path.basename(f.path), size: f.length };
            }
          } catch {
            // Ignore
          }
        }
      }
      return null;
    }
    if (job.finalPath && fs.existsSync(job.finalPath)) {
      return { path: job.finalPath, name: job.name, size: job.totalBytes };
    }
    for (const baseDir of exportDirs) {
      try {
        const dlPath = resolveConfinedRelativePath(baseDir, sanitizeDownloadFilename(job.name));
        if (fs.existsSync(dlPath)) {
          return { path: dlPath, name: job.name, size: fs.statSync(dlPath).size };
        }
      } catch {
        // Ignore
      }
    }
    return null;
  }

  getJobTarEntries(id: string): { archiveName: string; files: Array<{ archivePath: string; diskPath: string; size: number }> } | null {
    const job = this.jobs.get(id);
    if (!job) return null;

    const exportDirs = USER_DOWNLOADS_SUBDIR ? [DOWNLOADS_DIR, USER_DOWNLOADS_SUBDIR] : [DOWNLOADS_DIR];
    const files: Array<{ archivePath: string; diskPath: string; size: number }> = [];
    if (job.files.length === 1) {
      const single = this.getJobDownloadFile(id);
      if (single) {
        files.push({
          archivePath: job.files[0].path,
          diskPath: single.path,
          size: job.files[0].length || single.size,
        });
      }
    } else {
      const folderName = sanitizeDownloadFilename(job.name);
      for (let i = 0; i < job.files.length; i++) {
        const f = job.files[i];
        if (f.selected === false) continue;
        const p = resolveConfinedCachePath(CACHE_DIR, `${job.cacheKey}_f${i}`, '.bin');
        if (fs.existsSync(p)) {
          files.push({
            archivePath: f.path,
            diskPath: p,
            size: fs.statSync(p).size,
          });
          continue;
        }
        for (const baseDir of exportDirs) {
          try {
            const dlPath = resolveConfinedRelativePath(baseDir, `${folderName}/${f.path}`);
            if (fs.existsSync(dlPath)) {
              files.push({
                archivePath: f.path,
                diskPath: dlPath,
                size: fs.statSync(dlPath).size,
              });
              break;
            }
          } catch {
            // Ignore
          }
        }
      }
    }

    if (files.length === 0) return null;
    return { archiveName: `${job.name}.tar`, files };
  }

  getJobSingleFile(id: string, fileIndex: number): { path: string; name: string; size: number } | null {
    const job = this.jobs.get(id);
    if (!job || fileIndex < 0 || fileIndex >= job.files.length) return null;
    const f = job.files[fileIndex];
    if (job.files.length === 1) {
      const single = this.getJobDownloadFile(id);
      if (single) return { path: single.path, name: path.basename(f.path), size: f.length || single.size };
    }
    const p = resolveConfinedCachePath(CACHE_DIR, `${job.cacheKey}_f${fileIndex}`, '.bin');
    if (fs.existsSync(p)) {
      return { path: p, name: path.basename(f.path), size: f.length };
    }
    const exportDirs = USER_DOWNLOADS_SUBDIR ? [DOWNLOADS_DIR, USER_DOWNLOADS_SUBDIR] : [DOWNLOADS_DIR];
    const folderName = sanitizeDownloadFilename(job.name);
    for (const baseDir of exportDirs) {
      try {
        const dlPath = resolveConfinedRelativePath(baseDir, `${folderName}/${f.path}`);
        if (fs.existsSync(dlPath)) {
          return { path: dlPath, name: path.basename(f.path), size: f.length };
        }
      } catch {
        // Ignore
      }
    }
    return null;
  }

  getCacheDownloadFile(key: string): { path: string; name: string; size: number } | null {
    const entry = this.cacheIndex.get(key);
    if (!entry) return null;
    const p = resolveConfinedCachePath(CACHE_DIR, entry.key, '.bin');
    if (!fs.existsSync(p)) return null;
    entry.hitCount += 1;
    entry.lastAccessedAt = Date.now();
    this.totalHits += 1;
    this.bytesSavedByCache += entry.totalBytes;
    void this.persistIndex();
    this.emit('update', this.getSnapshot());
    return { path: p, name: entry.name, size: entry.totalBytes };
  }

  async verifyCacheEntry(key: string): Promise<{ key: string; exists: boolean; sizeMatches: boolean; sha256: string | null }> {
    const entry = this.cacheIndex.get(key);
    if (!entry) return { key, exists: false, sizeMatches: false, sha256: null };
    const p = resolveConfinedCachePath(CACHE_DIR, entry.key, '.bin');
    try {
      const st = await fsp.stat(p);
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(p);
      for await (const chunk of stream) {
        hash.update(chunk);
      }
      return {
        key,
        exists: true,
        sizeMatches: st.size === entry.totalBytes,
        sha256: hash.digest('hex'),
      };
    } catch {
      return { key, exists: false, sizeMatches: false, sha256: null };
    }
  }

  async deleteCacheEntry(key: string): Promise<boolean> {
    const entry = this.cacheIndex.get(key);
    if (!entry) return false;
    try {
      const p = resolveConfinedCachePath(CACHE_DIR, entry.key, '.bin');
      await fsp.unlink(p);
    } catch {
      // Ignore
    }
    for (const [hash, ptr] of this.pieceCacheIndex.entries()) {
      if (ptr.cacheKey === key) this.pieceCacheIndex.delete(hash);
    }
    this.cacheIndex.delete(key);
    await this.persistIndex();
    this.emit('update', this.getSnapshot());
    return true;
  }

  async clearAllCache(): Promise<void> {
    for (const entry of this.cacheIndex.values()) {
      try {
        const p = resolveConfinedCachePath(CACHE_DIR, entry.key, '.bin');
        await fsp.unlink(p);
      } catch {
        // Ignore
      }
    }
    if (CLOUD_CONTAINER_SAFE_BYTES !== null) {
      const activeKeys = new Set(
        Array.from(this.jobs.values())
          .filter((j) => j.status === 'downloading' || j.status === 'probing' || j.status === 'verifying')
          .map((j) => j.cacheKey)
      );
      try {
        for (const f of await fsp.readdir(CACHE_DIR)) {
          if (f === 'index.json' || f === 'jobs.json') continue;
          const isProtected = Array.from(activeKeys).some((k) => f.startsWith(k));
          if (!isProtected) {
            await fsp.rm(path.join(CACHE_DIR, f), { recursive: true, force: true }).catch(() => {});
          }
        }
      } catch {
        // Ignore
      }
    }
    this.cacheIndex.clear();
    this.pieceCacheIndex.clear();
    await this.persistIndex();
    this.emit('update', this.getSnapshot());
  }

  async triggerCacheReplay(key: string): Promise<DownloadJobView> {
    const entry = this.cacheIndex.get(key);
    if (!entry) {
      throw new Error('Cache entry not found.');
    }
    return this.createAndStartJob({
      name: entry.name,
      infoHash: entry.infoHash,
      cacheKey: entry.key,
      sourceType: entry.sourceType,
      sourceUrl: entry.sourceUrl,
      webSeeds: entry.sourceUrl ? [entry.sourceUrl] : [],
      trackers: [],
      files: [{ index: 0, path: entry.name, length: entry.totalBytes, offset: 0, selected: true, downloadedBytes: entry.totalBytes }],
      totalLength: entry.totalBytes,
      pieceLength: entry.blockSize,
      pieceHashes: [],
      concurrency: this.config.defaultConcurrency,
      blockSize: entry.blockSize,
      strategy: this.config.defaultStrategy,
      checkCache: true,
    });
  }

  shutdown(): void {
    if (this.telemetryTimer) clearInterval(this.telemetryTimer);
    if (this.persistJobsTimer) clearTimeout(this.persistJobsTimer);
    for (const job of this.jobs.values()) {
      job.abortController?.abort();
    }
    for (const p of http2Sessions.values()) {
      void p.then((sess) => {
        try {
          sess?.close();
        } catch {
          // Ignore
        }
      });
    }
    http2Sessions.clear();
    sha1Pool.shutdown();
  }
}

export function buildSampleTorrentBuffer(sample: SampleSource, approxBytes: number): Buffer {
  const bencodeStr = (s: string | Buffer): Buffer => {
    const b = Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8');
    return Buffer.concat([Buffer.from(`${b.length}:`), b]);
  };
  const bencodeInt = (n: number): Buffer => Buffer.from(`i${n}e`);

  const pieceLength = 524288;
  const numPieces = Math.max(1, Math.ceil(approxBytes / pieceLength));
  const filename = path.basename(new URL(sample.url).pathname) || `${sample.id}.bin`;

  const infoDict = Buffer.concat([
    Buffer.from('d'),
    bencodeStr('length'),
    bencodeInt(approxBytes),
    bencodeStr('name'),
    bencodeStr(filename),
    bencodeStr('piece length'),
    bencodeInt(pieceLength),
    bencodeStr('pieces'),
    bencodeStr(Buffer.alloc(numPieces * 20, 0)),
    Buffer.from('e'),
  ]);

  return Buffer.concat([
    Buffer.from('d'),
    bencodeStr('announce'),
    bencodeStr('https://tracker.opentrackr.org:443/announce'),
    bencodeStr('comment'),
    bencodeStr(`VeloStream BEP-19 WebSeed Torrent for ${sample.name}`),
    bencodeStr('created by'),
    bencodeStr('VeloStream'),
    bencodeStr('info'),
    infoDict,
    bencodeStr('url-list'),
    bencodeStr(sample.url),
    Buffer.from('e'),
  ]);
}
