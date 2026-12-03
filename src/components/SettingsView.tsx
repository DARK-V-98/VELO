import { useState } from 'react';
import type { EngineConfig } from '../types';

interface SettingsViewProps {
  config: EngineConfig;
  onSave: (partial: Partial<EngineConfig>) => Promise<void>;
}

const CONCURRENCY_OPTIONS = [4, 8, 16, 24, 32];
const BLOCK_SIZE_OPTIONS = [
  { label: '128 KB', value: 131072 },
  { label: '256 KB', value: 262144 },
  { label: '512 KB', value: 524288 },
  { label: '1 MB', value: 1048576 },
  { label: '2 MB', value: 2097152 },
];
const CACHE_QUOTA_OPTIONS = [
  { label: '512 MB', value: 512 * 1024 * 1024 },
  { label: '1 GB', value: 1024 * 1024 * 1024 },
  { label: '2 GB', value: 2 * 1024 * 1024 * 1024 },
  { label: '4 GB', value: 4 * 1024 * 1024 * 1024 },
];

export function SettingsView({ config, onSave }: SettingsViewProps) {
  const [draft, setDraft] = useState<EngineConfig>(config);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState(false);

  const handleSave = async () => {
    setSaving(true);
    setSavedMsg(false);
    try {
      await onSave(draft);
      setSavedMsg(true);
      setTimeout(() => setSavedMsg(false), 2500);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-3xl bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
      <div className="p-6">
        <h2 className="text-base font-semibold text-slate-900">Parallel Connections</h2>
        <p className="mt-1 text-sm text-slate-500">
          Open multiple simultaneous HTTP byte-range sockets per download to bypass single-stream TCP window limits and multiply aggregate throughput.
        </p>
        <div className="mt-4 inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
          {CONCURRENCY_OPTIONS.map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => setDraft((d) => ({ ...d, defaultConcurrency: n }))}
              className={`px-3.5 py-1.5 text-xs font-mono font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                draft.defaultConcurrency === n
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {n} connections
            </button>
          ))}
        </div>
      </div>

      <div className="p-6">
        <h2 className="text-base font-semibold text-slate-900">Small-Block Partition Size</h2>
        <p className="mt-1 text-sm text-slate-500">
          Smaller blocks keep all parallel connections saturated and prevent slow tail-blocks from stalling completion.
        </p>
        <div className="mt-4 inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
          {BLOCK_SIZE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setDraft((d) => ({ ...d, defaultBlockSize: opt.value }))}
              className={`px-3.5 py-1.5 text-xs font-mono font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                draft.defaultBlockSize === opt.value
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="p-6">
        <h2 className="text-base font-semibold text-slate-900">Default Piece Selection Strategy</h2>
        <p className="mt-1 text-sm text-slate-500">
          Choose Rarest-First to maximize swarm health across peers, or Sequential to fetch file headers and media frames in playback order.
        </p>
        <div className="mt-4 inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
          {(
            [
              { value: 'rarest', label: 'Rarest-First (Swarm Health)' },
              { value: 'sequential', label: 'Sequential (Streaming Order)' },
            ] as const
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setDraft((d) => ({ ...d, defaultStrategy: opt.value }))}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                (draft.defaultStrategy ?? 'rarest') === opt.value
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="p-6 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">Cloud Cache Pre-Lookup</h2>
            <p className="mt-0.5 text-sm text-slate-500">
              Automatically match incoming torrent infoHashes and URLs against the cloud cache for instant zero-fetch retrieval.
            </p>
          </div>
          <input
            type="checkbox"
            checked={draft.useCloudCache}
            onChange={(e) => setDraft((d) => ({ ...d, useCloudCache: e.target.checked }))}
            className="w-5 h-5 mt-1 accent-blue-600 cursor-pointer"
            aria-label="Enable Cloud Cache Pre-Lookup"
          />
        </div>

        <div className="flex items-start justify-between gap-4 pt-4 border-t border-slate-100">
          <div>
            <h2 className="text-base font-semibold text-slate-900">BitTorrent SHA-1 Piece Verification</h2>
            <p className="mt-0.5 text-sm text-slate-500">
              Verify every assembled torrent piece against the .torrent SHA-1 digest list before committing to the cloud cache.
            </p>
          </div>
          <input
            type="checkbox"
            checked={draft.verifyChecksums}
            onChange={(e) => setDraft((d) => ({ ...d, verifyChecksums: e.target.checked }))}
            className="w-5 h-5 mt-1 accent-blue-600 cursor-pointer"
            aria-label="Enable BitTorrent SHA-1 Piece Verification"
          />
        </div>
      </div>

      <div className="p-6">
        <h2 className="text-base font-semibold text-slate-900">Cloud Cache Quota (LRU Eviction)</h2>
        <p className="mt-1 text-sm text-slate-500">
          Maximum disk space allocated to cached torrents and payloads before least-recently-used entries are rotated.
        </p>
        <div className="mt-4 inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
          {CACHE_QUOTA_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setDraft((d) => ({ ...d, maxCacheBytes: opt.value }))}
              className={`px-3.5 py-1.5 text-xs font-mono font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                draft.maxCacheBytes === opt.value
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="p-6 bg-slate-50/70 flex items-center justify-between gap-4">
        <div className="text-xs text-slate-500">
          {savedMsg ? 'Engine defaults updated and persisted.' : 'Changes apply immediately to all subsequent downloads.'}
        </div>
        <button
          type="button"
          onClick={() => void handleSave()}
          disabled={saving}
          className="px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
        >
          {saving ? 'Saving…' : 'Save Configuration'}
        </button>
      </div>
    </div>
  );
}
