export type JobSourceType = 'torrent' | 'magnet' | 'url';

export type JobStatus =
  | 'probing'
  | 'downloading'
  | 'verifying'
  | 'paused'
  | 'completed'
  | 'cache_hit'
  | 'error';

export type BlockStatus = 'pending' | 'active' | 'completed' | 'cached' | 'error';

export type PieceStrategy = 'rarest' | 'sequential';

export interface BlockInfo {
  index: number;
  start: number;
  end: number;
  size: number;
  status: BlockStatus;
  workerId: number | null;
  bytesDone: number;
  retries: number;
}

export interface WorkerLane {
  id: number;
  status: 'idle' | 'fetching' | 'error';
  currentBlock: number | null;
  bytesTransferred: number;
  speedBps: number;
  blocksCompleted: number;
  pipelineDepth?: number;
}

export interface ThroughputSample {
  timestamp: number;
  aggregateBps: number;
  singleStreamBps: number;
  activeConnections: number;
}

export interface TorrentFileEntry {
  index?: number;
  path: string;
  length: number;
  offset: number;
  selected?: boolean;
  downloadedBytes?: number;
}

export interface DownloadJobView {
  id: string;
  name: string;
  infoHash: string;
  sourceType: JobSourceType;
  sourceUrl: string | null;
  webSeeds: string[];
  trackers: string[];
  files: TorrentFileEntry[];
  status: JobStatus;
  strategy: PieceStrategy;
  totalBytes: number;
  selectedBytes: number;
  downloadedBytes: number;
  blockSize: number;
  totalBlocks: number;
  completedBlocks: number;
  concurrency: number;
  activeConnections: number;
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
  rangeSupported: boolean;
  directStreamOnly?: boolean;
  errorMessage: string | null;
  statusNote: string | null;
  createdAt: number;
  completedAt: number | null;
  blocks: BlockInfo[];
  workers: WorkerLane[];
  history: ThroughputSample[];
}

export interface CacheEntry {
  key: string;
  name: string;
  infoHash: string;
  sourceType: JobSourceType;
  sourceUrl: string | null;
  totalBytes: number;
  blockSize: number;
  totalBlocks: number;
  hitCount: number;
  originalDurationMs: number;
  originalPeakBps: number;
  verified: boolean;
  cachedAt: number;
  lastAccessedAt: number;
}

export interface EngineConfig {
  defaultConcurrency: number;
  defaultBlockSize: number;
  defaultStrategy: PieceStrategy;
  useCloudCache: boolean;
  verifyChecksums: boolean;
  maxCacheBytes: number;
}

export interface CacheStats {
  totalEntries: number;
  totalBytes: number;
  maxCacheBytes: number;
  totalHits: number;
  bytesSavedByCache: number;
  indexedPieceBlocks: number;
}

export interface SampleSource {
  id: string;
  name: string;
  description: string;
  sourceType: JobSourceType;
  url: string;
  approxSizeLabel: string;
}

export interface RuntimeEnvironmentInfo {
  isCloudContainer: boolean;
  maxContainerStorageBytes: number | null;
  localSaveDir: string;
}

export interface AppSnapshot {
  jobs: DownloadJobView[];
  cache: CacheEntry[];
  cacheStats: CacheStats;
  config: EngineConfig;
  runtimeInfo?: RuntimeEnvironmentInfo;
}

