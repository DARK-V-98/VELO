import { Activity, Cloud, Download, Layers, Pause, Play } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { DownloadJobView, PieceStrategy } from '../types';
import { formatBytes, formatEta, formatSpeedMBps, formatSpeedMbps } from '../utils/format';
import { BlockGrid } from './BlockGrid';
import { ThroughputChart } from './ThroughputChart';

interface BlockInspectorViewProps {
  jobs: DownloadJobView[];
  selectedJob: DownloadJobView | null;
  onSelectJob: (id: string) => void;
  onPause: (id: string) => Promise<void>;
  onResume: (id: string) => Promise<void>;
  onUpdateSelectedFiles: (id: string, selectedIndices: number[]) => Promise<void>;
  onUpdateStrategy: (id: string, strategy: PieceStrategy) => Promise<void>;
  onNavigateAccelerate: () => void;
}

export function BlockInspectorView({
  jobs,
  selectedJob,
  onSelectJob,
  onPause,
  onResume,
  onUpdateSelectedFiles,
  onUpdateStrategy,
  onNavigateAccelerate,
}: BlockInspectorViewProps) {
  const [selectedSet, setSelectedSet] = useState<Set<number>>(new Set());
  const [applyingFiles, setApplyingFiles] = useState(false);

  useEffect(() => {
    if (!selectedJob) return;
    const next = new Set<number>();
    selectedJob.files.forEach((f, idx) => {
      if (f.selected !== false) next.add(idx);
    });
    setSelectedSet(next);
  }, [selectedJob?.id, selectedJob?.files.length]);

  if (!selectedJob) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-12 text-center">
        <Layers className="w-8 h-8 text-slate-300 mx-auto mb-3" />
        <h3 className="text-sm font-semibold text-slate-900">No download selected for inspection</h3>
        <p className="mt-1 text-sm text-slate-500 max-w-md mx-auto">
          Start a multi-connection torrent or file download to inspect small-block partitioning, parallel socket speeds, and cloud cache hits.
        </p>
        <button
          type="button"
          onClick={onNavigateAccelerate}
          className="mt-4 px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
        >
          Go to Accelerate Queue
        </button>
      </div>
    );
  }

  const targetBytes = selectedJob.selectedBytes > 0 ? selectedJob.selectedBytes : selectedJob.totalBytes;
  const pct = targetBytes > 0 ? Math.min(100, (selectedJob.downloadedBytes / targetBytes) * 100) : 0;
  const speedup =
    selectedJob.singleStreamBaselineBps > 0 && (selectedJob.speedBps > 0 || selectedJob.peakSpeedBps > 0)
      ? Math.max(1, (selectedJob.speedBps || selectedJob.peakSpeedBps) / selectedJob.singleStreamBaselineBps)
      : null;

  const toggleFile = (idx: number) => {
    setSelectedSet((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  return (
    <div className="space-y-6">
      {/* Job Selector & Summary Header */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-3">
            <label htmlFor="inspector-job-select" className="text-xs font-medium text-slate-500">
              Inspecting Task
            </label>
            <select
              id="inspector-job-select"
              value={selectedJob.id}
              onChange={(e) => onSelectJob(e.target.value)}
              className="text-sm font-semibold text-slate-900 bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5 max-w-md truncate focus:outline-none focus:border-blue-600"
            >
              {jobs.map((j) => (
                <option key={j.id} value={j.id}>
                  {j.name} ({j.status === 'cache_hit' ? 'Cache Hit' : j.status})
                </option>
              ))}
            </select>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-500 font-mono">
            <span>InfoHash: {selectedJob.infoHash}</span>
            <span aria-hidden="true">·</span>
            <span>{selectedJob.concurrency} parallel connections</span>
            {selectedJob.swarmPeersFound > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  {selectedJob.connectedPeers}/{selectedJob.swarmPeersFound} swarm peers ({selectedJob.unchokedPeers} unchoked
                  {selectedJob.pexPeersDiscovered > 0 ? `, +${selectedJob.pexPeersDiscovered} PEX` : ''})
                </span>
              </>
            )}
            {selectedJob.blockCacheHits > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-teal-700">{selectedJob.blockCacheHits} piece block cache hits</span>
              </>
            )}
            {selectedJob.statusNote && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-slate-700">{selectedJob.statusNote}</span>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="inline-flex items-center gap-0.5 p-1 bg-slate-100 rounded-lg text-xs">
            <button
              type="button"
              onClick={() => void onUpdateStrategy(selectedJob.id, 'rarest')}
              className={`px-2.5 py-1 font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                selectedJob.strategy === 'rarest'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Rarest-First
            </button>
            <button
              type="button"
              onClick={() => void onUpdateStrategy(selectedJob.id, 'sequential')}
              className={`px-2.5 py-1 font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                selectedJob.strategy === 'sequential'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Sequential
            </button>
          </div>

          {(selectedJob.status === 'downloading' || selectedJob.status === 'probing') && (
            <button
              type="button"
              onClick={() => void onPause(selectedJob.id)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg cursor-pointer whitespace-nowrap"
            >
              <Pause className="w-3.5 h-3.5" />
              <span>Pause</span>
            </button>
          )}
          {(selectedJob.status === 'paused' || selectedJob.status === 'error') &&
            (selectedJob.directStreamOnly ? (
              <a
                href={`/api/jobs/${encodeURIComponent(selectedJob.id)}/stream-download`}
                download={selectedJob.name}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Stream to PC</span>
              </a>
            ) : (
              <button
                type="button"
                onClick={() => void onResume(selectedJob.id)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer whitespace-nowrap"
              >
                <Play className="w-3.5 h-3.5" />
                <span>Resume</span>
              </button>
            ))}
          {(selectedJob.status === 'completed' || selectedJob.status === 'cache_hit') && (
            <a
              href={
                selectedJob.directStreamOnly
                  ? `/api/jobs/${encodeURIComponent(selectedJob.id)}/stream-download`
                  : `/api/jobs/${encodeURIComponent(selectedJob.id)}/download`
              }
              download={!selectedJob.directStreamOnly && selectedJob.files.length > 1 ? undefined : selectedJob.name}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{selectedJob.directStreamOnly ? 'Stream Again' : 'Download File'}</span>
            </a>
          )}
        </div>
      </div>

      {/* Metrics Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 border border-slate-200 bg-white rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-4">
          <div className="text-xs text-slate-500">Current / Peak Speed</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
            {selectedJob.cacheHit ? 'Instant' : formatSpeedMBps(selectedJob.speedBps || selectedJob.peakSpeedBps)}
          </div>
          <div className="mt-0.5 text-xs font-mono tabular-nums text-slate-500">
            {selectedJob.cacheHit
              ? `Served from cache (${selectedJob.cacheLookupMs ?? 0.2} ms)`
              : `${formatSpeedMbps(selectedJob.speedBps || selectedJob.peakSpeedBps)} · Peak ${formatSpeedMBps(selectedJob.peakSpeedBps)}`}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-slate-500">Multi-Stream Acceleration</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-blue-700">
            {speedup ? `${speedup.toFixed(1)}×` : selectedJob.cacheHit ? 'Cache' : '—'}
          </div>
          <div className="mt-0.5 text-xs font-mono tabular-nums text-slate-500">
            {selectedJob.singleStreamBaselineBps > 0
              ? `vs ${formatSpeedMBps(selectedJob.singleStreamBaselineBps)} single-lane`
              : `${selectedJob.activeConnections}/${selectedJob.concurrency} active sockets`}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-slate-500">Small Blocks Completed</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
            {selectedJob.completedBlocks} / {selectedJob.totalBlocks}
          </div>
          <div className="mt-0.5 text-xs font-mono tabular-nums text-slate-500">
            {pct.toFixed(1)}% · {formatBytes(selectedJob.downloadedBytes)} / {formatBytes(targetBytes)}
          </div>
        </div>

        <div className="p-4">
          <div className="text-xs text-slate-500">Integrity & ETA</div>
          <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
            {selectedJob.status === 'completed' || selectedJob.status === 'cache_hit'
              ? 'Verified'
              : formatEta(selectedJob.etaSeconds)}
          </div>
          <div className="mt-0.5 text-xs font-mono tabular-nums text-slate-500">
            {selectedJob.totalPieces > 0
              ? `${selectedJob.verifiedPieces}/${selectedJob.totalPieces} SHA-1 pieces`
              : selectedJob.rangeSupported
              ? 'HTTP Byte-Range blocks'
              : 'Single-stream fallback'}
          </div>
        </div>
      </div>

      {/* Throughput Comparison Chart */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <div className="flex items-center justify-between gap-4 mb-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <Activity className="w-4 h-4 text-blue-600" />
              <span>Aggregate Throughput Telemetry</span>
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Comparing combined parallel block streams against single-connection TCP lane speed.
            </p>
          </div>
        </div>
        <ThroughputChart
          history={selectedJob.history}
          peakSpeedBps={selectedJob.peakSpeedBps}
          singleStreamBaselineBps={selectedJob.singleStreamBaselineBps}
        />
      </div>

      {/* Interactive Small-Block Partition Map */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <div className="flex items-center justify-between gap-4 mb-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              {selectedJob.cacheHit ? (
                <Cloud className="w-4 h-4 text-teal-600" />
              ) : (
                <Layers className="w-4 h-4 text-blue-600" />
              )}
              <span>Small-Block Partition Map</span>
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Segmented payload mapped across {selectedJob.blocks.length} visual segments ({selectedJob.totalBlocks.toLocaleString()} total blocks) and {selectedJob.concurrency} concurrent connections.
            </p>
          </div>
        </div>
        <BlockGrid blocks={selectedJob.blocks} blockSize={selectedJob.blockSize} />
      </div>

      {/* Parallel Worker Connection Lanes */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200">
          <h3 className="text-sm font-semibold text-slate-900">Parallel Connection Lanes</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Real-time per-socket telemetry for each concurrent peer or HTTP range connection.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="py-2.5 px-4">Connection</th>
                <th className="py-2.5 px-4">State</th>
                <th className="py-2.5 px-4 text-right">Active Piece / Block</th>
                <th className="py-2.5 px-4 text-right">Pipeline</th>
                <th className="py-2.5 px-4 text-right">Lane Speed</th>
                <th className="py-2.5 px-4 text-right">Blocks Completed</th>
                <th className="py-2.5 px-4 text-right">Bytes Fetched</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs font-mono tabular-nums">
              {selectedJob.workers.map((w) => (
                <tr key={w.id} className="hover:bg-slate-50/80">
                  <td className="py-2.5 px-4 font-medium text-slate-900">Conn #{String(w.id).padStart(2, '0')}</td>
                  <td className="py-2.5 px-4 font-sans">
                    {w.status === 'fetching' ? (
                      <span className="text-blue-700 font-medium">Fetching block</span>
                    ) : w.status === 'error' ? (
                      <span className="text-red-600 font-medium">Error</span>
                    ) : (
                      <span className="text-slate-500">Idle</span>
                    )}
                  </td>
                  <td className="py-2.5 px-4 text-right text-slate-700">
                    {w.currentBlock !== null ? `#${w.currentBlock}` : '—'}
                  </td>
                  <td className="py-2.5 px-4 text-right text-slate-600">
                    {w.pipelineDepth ?? 24} reqs
                  </td>
                  <td className="py-2.5 px-4 text-right text-slate-900 font-medium">
                    {formatSpeedMBps(w.speedBps)}
                  </td>
                  <td className="py-2.5 px-4 text-right text-slate-700">{w.blocksCompleted}</td>
                  <td className="py-2.5 px-4 text-right text-slate-700">{formatBytes(w.bytesTransferred)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Interactive Multi-File Torrent Manifest */}
      {selectedJob.files.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Torrent File Manifest ({selectedJob.files.length} {selectedJob.files.length === 1 ? 'file' : 'files'})
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Select specific files to prioritize or download subsets of large torrents.
              </p>
            </div>
            {selectedJob.files.length > 1 && (
              <div className="flex flex-wrap items-center gap-2">
                {(selectedJob.status === 'completed' || selectedJob.status === 'cache_hit') && (
                  <a
                    href={`/api/jobs/${encodeURIComponent(selectedJob.id)}/archive.tar`}
                    download={`${selectedJob.name}.tar`}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download All (.tar)</span>
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => setSelectedSet(new Set(selectedJob.files.map((_, idx) => idx)))}
                  className="px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-md cursor-pointer"
                >
                  Select All
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedSet(new Set())}
                  className="px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-md cursor-pointer"
                >
                  Select None
                </button>
                <button
                  type="button"
                  disabled={applyingFiles || selectedSet.size === 0}
                  onClick={async () => {
                    setApplyingFiles(true);
                    try {
                      await onUpdateSelectedFiles(selectedJob.id, Array.from(selectedSet));
                    } finally {
                      setApplyingFiles(false);
                    }
                  }}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md cursor-pointer"
                >
                  {applyingFiles ? 'Applying…' : 'Apply File Selection'}
                </button>
              </div>
            )}
          </div>
          <div className="overflow-x-auto max-h-96 overflow-y-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 font-medium text-slate-500">
                  {selectedJob.files.length > 1 && <th className="py-2.5 px-4 w-10">Pick</th>}
                  <th className="py-2.5 px-4">File Path</th>
                  <th className="py-2.5 px-4 text-right">Progress</th>
                  <th className="py-2.5 px-4 text-right">Length</th>
                  <th className="py-2.5 px-4 text-right">Save</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                {selectedJob.files.map((f, idx) => {
                  const filePct = f.length > 0 ? Math.min(100, ((f.downloadedBytes ?? 0) / f.length) * 100) : 0;
                  const isReady = selectedJob.status === 'completed' || selectedJob.status === 'cache_hit' || filePct >= 100;
                  return (
                    <tr key={idx} className="hover:bg-slate-50/80">
                      {selectedJob.files.length > 1 && (
                        <td className="py-2.5 px-4">
                          <input
                            type="checkbox"
                            checked={selectedSet.has(idx)}
                            onChange={() => toggleFile(idx)}
                            className="w-4 h-4 accent-blue-600 cursor-pointer"
                            aria-label={`Select ${f.path}`}
                          />
                        </td>
                      )}
                      <td className="py-2.5 px-4 font-sans text-slate-800">{f.path}</td>
                      <td className="py-2.5 px-4 text-right text-slate-600">{filePct.toFixed(0)}%</td>
                      <td className="py-2.5 px-4 text-right text-slate-900">{formatBytes(f.length)}</td>
                      <td className="py-2.5 px-4 text-right">
                        {isReady && f.selected !== false ? (
                          <a
                            href={`/api/jobs/${encodeURIComponent(selectedJob.id)}/files/${idx}/download`}
                            download={f.path.split('/').pop() || f.path}
                            className="inline-flex items-center gap-1 text-blue-700 hover:underline font-sans font-medium"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>Save</span>
                          </a>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
