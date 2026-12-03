import { CheckCircle2, Cloud, Download, Play, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { CacheEntry, CacheStats } from '../types';
import { formatBytes, formatSpeedMBps, formatTimeAgo } from '../utils/format';

interface CacheVaultViewProps {
  entries: CacheEntry[];
  stats: CacheStats;
  onReplay: (key: string) => Promise<void>;
  onDelete: (key: string) => Promise<void>;
  onClearAll: () => Promise<void>;
  onNavigateAccelerate: () => void;
}

export function CacheVaultView({
  entries,
  stats,
  onReplay,
  onDelete,
  onClearAll,
  onNavigateAccelerate,
}: CacheVaultViewProps) {
  const [search, setSearch] = useState('');
  const [verifyingKey, setVerifyingKey] = useState<string | null>(null);
  const [verifyResults, setVerifyResults] = useState<Record<string, { sha256: string | null; ok: boolean }>>({});
  const [confirmClear, setConfirmClear] = useState(false);

  const filtered = entries.filter((e) => {
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return e.name.toLowerCase().includes(q) || e.infoHash.toLowerCase().includes(q);
  });

  const handleVerify = async (key: string) => {
    setVerifyingKey(key);
    try {
      const res = await fetch(`/api/cache/${encodeURIComponent(key)}/verify`, { method: 'POST' });
      const data = (await res.json()) as { exists: boolean; sizeMatches: boolean; sha256: string | null };
      setVerifyResults((prev) => ({
        ...prev,
        [key]: { sha256: data.sha256, ok: data.exists && data.sizeMatches },
      }));
    } finally {
      setVerifyingKey(null);
    }
  };

  const usagePct = stats.maxCacheBytes > 0 ? Math.min(100, (stats.totalBytes / stats.maxCacheBytes) * 100) : 0;

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 sm:grid-cols-3 border border-slate-200 bg-white rounded-xl divide-y sm:divide-y-0 sm:divide-x divide-slate-200">
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500">Cloud Cache Storage</div>
          <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-slate-900">
            {formatBytes(stats.totalBytes)}
          </div>
          <div className="mt-2 w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
            <div className="h-full bg-blue-600 transition-all" style={{ width: `${usagePct}%` }} />
          </div>
          <div className="mt-1.5 text-xs text-slate-500 font-mono tabular-nums">
            {usagePct.toFixed(1)}% of {formatBytes(stats.maxCacheBytes)} quota
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-slate-500">Instant Cache Hits</div>
          <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-slate-900">
            {stats.totalHits}
          </div>
          <div className="mt-2 text-xs text-slate-500 font-mono tabular-nums">
            {stats.indexedPieceBlocks.toLocaleString()} SHA-1 piece blocks indexed for deduplication
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs font-medium text-slate-500">Bandwidth Saved</div>
          <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-emerald-700">
            {formatBytes(stats.bytesSavedByCache)}
          </div>
          <div className="mt-2 text-xs text-slate-500">
            Delivered directly from verified cloud cache blocks
          </div>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="relative flex-1 min-w-60 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter cached assets by filename or infoHash..."
              className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 focus:bg-white"
            />
          </div>

          {entries.length > 0 && (
            <div className="flex items-center gap-2">
              {confirmClear ? (
                <>
                  <button
                    type="button"
                    onClick={async () => {
                      await onClearAll();
                      setConfirmClear(false);
                    }}
                    className="px-3 py-2 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Confirm Clear Vault
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClear(false)}
                    className="px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 bg-slate-100 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClear(true)}
                  className="px-3 py-2 text-xs font-medium text-slate-700 hover:text-red-700 border border-slate-200 hover:border-red-200 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Clear All Cache
                </button>
              )}
            </div>
          )}
        </div>

        {filtered.length === 0 ? (
          <div className="p-12 text-center">
            <Cloud className="w-8 h-8 text-slate-300 mx-auto mb-3" />
            <h3 className="text-sm font-semibold text-slate-900">
              {entries.length === 0 ? 'Cloud Cache Vault is empty' : 'No matching cached entries'}
            </h3>
            <p className="mt-1 text-sm text-slate-500 max-w-md mx-auto">
              {entries.length === 0
                ? 'Complete any multi-connection download or torrent WebSeed fetch to automatically index its verified blocks here for instant future retrieval.'
                : 'Try adjusting your filename or infoHash filter.'}
            </p>
            {entries.length === 0 && (
              <button
                type="button"
                onClick={onNavigateAccelerate}
                className="mt-4 px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
              >
                Start First Download
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-3 px-4">Asset & InfoHash</th>
                  <th className="py-3 px-4 text-right">Size</th>
                  <th className="py-3 px-4 text-right">Blocks</th>
                  <th className="py-3 px-4 text-right">Original Peak</th>
                  <th className="py-3 px-4 text-right">Cache Hits</th>
                  <th className="py-3 px-4 text-right">Cached</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filtered.map((entry) => {
                  const verified = verifyResults[entry.key];
                  return (
                    <tr key={entry.key} className="hover:bg-slate-50/80 transition-colors">
                      <td className="py-3 px-4">
                        <div className="font-medium text-slate-900 truncate max-w-xs" title={entry.name}>
                          {entry.name}
                        </div>
                        <div className="mt-0.5 text-xs text-slate-500 font-mono">
                          {entry.sourceType} · {entry.infoHash.slice(0, 16)}…
                          {verified && (
                            <span className={verified.ok ? 'text-emerald-700 ml-2' : 'text-red-600 ml-2'}>
                              · {verified.ok ? `SHA-256 ${verified.sha256?.slice(0, 12)}…` : 'Integrity mismatch'}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                        {formatBytes(entry.totalBytes)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-600 whitespace-nowrap">
                        {entry.totalBlocks} × {formatBytes(entry.blockSize)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                        {formatSpeedMBps(entry.originalPeakBps)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                        {entry.hitCount}
                      </td>
                      <td className="py-3 px-4 text-right text-xs text-slate-500 whitespace-nowrap">
                        {formatTimeAgo(entry.cachedAt)}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => void onReplay(entry.key)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded-md cursor-pointer whitespace-nowrap"
                            title="Test instant cloud cache retrieval in queue"
                          >
                            <Play className="w-3.5 h-3.5" />
                            <span>Instant Hit</span>
                          </button>
                          <a
                            href={`/api/cache/${encodeURIComponent(entry.key)}/download`}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md whitespace-nowrap"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>Download</span>
                          </a>
                          <button
                            type="button"
                            onClick={() => void handleVerify(entry.key)}
                            disabled={verifyingKey === entry.key}
                            className="p-1.5 text-slate-500 hover:text-emerald-700 hover:bg-emerald-50 rounded-md cursor-pointer"
                            title="Verify SHA-256 integrity on disk"
                            aria-label="Verify SHA-256 integrity"
                          >
                            {verified?.ok ? (
                              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                            ) : (
                              <ShieldCheck className="w-4 h-4" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => void onDelete(entry.key)}
                            className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-md cursor-pointer"
                            title="Evict from cloud cache"
                            aria-label="Evict from cloud cache"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
