import {
  AlertCircle,
  CheckCircle2,
  Cloud,
  Database,
  Download,
  FileUp,
  FolderOutput,
  Gauge,
  HardDriveDownload,
  Layers,
  Link2,
  Menu,
  Pause,
  Play,
  SlidersHorizontal,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BlockInspectorView } from './components/BlockInspectorView';
import { CacheVaultView } from './components/CacheVaultView';
import { SettingsView } from './components/SettingsView';
import type { AppSnapshot, DownloadJobView, EngineConfig, PieceStrategy, SampleSource } from './types';
import { formatBytes, formatEta, formatSpeedMBps, formatSpeedMbps } from './utils/format';

type ActiveTab = 'accelerate' | 'inspector' | 'cache' | 'settings';
type StatusFilter = 'all' | 'active' | 'cached' | 'completed';

const STATUS_DISPLAY: Record<
  DownloadJobView['status'],
  { label: string; colorClass: string }
> = {
  probing: { label: 'Probing Source', colorClass: 'text-amber-700' },
  downloading: { label: 'Accelerating', colorClass: 'text-blue-700' },
  verifying: { label: 'Verifying SHA-1', colorClass: 'text-amber-700' },
  paused: { label: 'Paused', colorClass: 'text-slate-600' },
  completed: { label: 'Completed', colorClass: 'text-emerald-700' },
  cache_hit: { label: 'Cloud Cache Hit', colorClass: 'text-teal-700' },
  error: { label: 'Attention Required', colorClass: 'text-red-700' },
};

export default function App() {
  const [snapshot, setSnapshot] = useState<AppSnapshot>({
    jobs: [],
    cache: [],
    cacheStats: {
      totalEntries: 0,
      totalBytes: 0,
      maxCacheBytes: 2 * 1024 * 1024 * 1024,
      totalHits: 0,
      bytesSavedByCache: 0,
      indexedPieceBlocks: 0,
    },
    config: {
      defaultConcurrency: 16,
      defaultBlockSize: 524288,
      defaultStrategy: 'rarest',
      useCloudCache: true,
      verifyChecksums: true,
      maxCacheBytes: 8 * 1024 * 1024 * 1024,
    },
  });
  const [samples, setSamples] = useState<SampleSource[]>([]);
  const [activeTab, setActiveTab] = useState<ActiveTab>('accelerate');
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Launch form state
  const [sourceInput, setSourceInput] = useState('');
  const [concurrency, setConcurrency] = useState(16);
  const [blockSize, setBlockSize] = useState(524288);
  const [strategy, setStrategy] = useState<PieceStrategy>('rarest');
  const [useCloudCache, setUseCloudCache] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [mirrorDrafts, setMirrorDrafts] = useState<Record<string, string>>({});
  const [autoSaveToPc, setAutoSaveToPc] = useState<boolean>(() => {
    try {
      return localStorage.getItem('velostream_auto_save') !== 'false';
    } catch {
      return true;
    }
  });
  const [readyToSaveJob, setReadyToSaveJob] = useState<DownloadJobView | null>(null);
  const [directStreamJob, setDirectStreamJob] = useState<DownloadJobView | null>(null);
  const [savingFolderJobId, setSavingFolderJobId] = useState<string | null>(null);
  const [savedToFolderMessage, setSavedToFolderMessage] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const configInitializedRef = useRef(false);
  const prevStatusesRef = useRef<Map<string, DownloadJobView['status']> | null>(null);
  const autoSavedIdsRef = useRef<Set<string>>(new Set());
  const autoStreamedIdsRef = useRef<Set<string>>(new Set());
  const autoSaveEnabledRef = useRef<boolean>(autoSaveToPc);

  const supportsFilePicker =
    typeof window !== 'undefined' &&
    'showSaveFilePicker' in window &&
    typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function';

  useEffect(() => {
    autoSaveEnabledRef.current = autoSaveToPc;
    try {
      localStorage.setItem('velostream_auto_save', autoSaveToPc ? 'true' : 'false');
    } catch {
      // Ignore
    }
  }, [autoSaveToPc]);

  const getJobSaveUrl = useCallback((job: DownloadJobView) => {
    if (job.directStreamOnly) {
      return `/api/jobs/${encodeURIComponent(job.id)}/stream-download`;
    }
    return job.files.length > 1
      ? `/api/jobs/${encodeURIComponent(job.id)}/archive.tar`
      : `/api/jobs/${encodeURIComponent(job.id)}/download`;
  }, []);

  const triggerBrowserSave = useCallback(
    (job: DownloadJobView) => {
      const url = getJobSaveUrl(job);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = !job.directStreamOnly && job.files.length > 1 ? `${job.name}.tar` : job.name;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
    },
    [getJobSaveUrl]
  );

  const handleChoosePcFolderSave = useCallback(
    async (job: DownloadJobView) => {
      const saveUrl = getJobSaveUrl(job);
      const suggestedName = !job.directStreamOnly && job.files.length > 1 ? `${job.name}.tar` : job.name;
      const pickerFn = (
        window as unknown as {
          showSaveFilePicker?: (opts: { suggestedName?: string }) => Promise<{
            name: string;
            createWritable: () => Promise<WritableStream<Uint8Array>>;
          }>;
        }
      ).showSaveFilePicker;

      if (!pickerFn) {
        triggerBrowserSave(job);
        return;
      }

      setSavingFolderJobId(job.id);
      setFormError(null);
      try {
        const handle = await pickerFn({ suggestedName });
        const res = await fetch(saveUrl);
        if (!res.ok || !res.body) {
          throw new Error('Download stream could not be opened from server.');
        }
        const writable = await handle.createWritable();
        await res.body.pipeTo(writable);
        setSavedToFolderMessage(`Saved "${handle.name}" to your selected PC folder.`);
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
        triggerBrowserSave(job);
      } finally {
        setSavingFolderJobId(null);
      }
    },
    [getJobSaveUrl, triggerBrowserSave]
  );

  const applySnapshot = useCallback(
    (next: AppSnapshot) => {
      setSnapshot(next);
      if (!configInitializedRef.current && next.config) {
        configInitializedRef.current = true;
        setConcurrency(next.config.defaultConcurrency);
        setBlockSize(next.config.defaultBlockSize);
        setStrategy(next.config.defaultStrategy ?? 'rarest');
        setUseCloudCache(next.config.useCloudCache);
      }

      if (prevStatusesRef.current === null) {
        // First load: record existing statuses so refreshing does not re-download old completed items
        const initialMap = new Map<string, DownloadJobView['status']>();
        for (const j of next.jobs) {
          initialMap.set(j.id, j.status);
        }
        prevStatusesRef.current = initialMap;
      } else {
        const nextMap = new Map<string, DownloadJobView['status']>();
        for (const j of next.jobs) {
          const prevStatus = prevStatusesRef.current.get(j.id);
          nextMap.set(j.id, j.status);

          const isDirectReady = Boolean(j.directStreamOnly) && j.status === 'paused';
          if (isDirectReady && prevStatus === 'probing') {
            setDirectStreamJob(j);
            if (autoSaveEnabledRef.current && !autoStreamedIdsRef.current.has(j.id)) {
              autoStreamedIdsRef.current.add(j.id);
              triggerBrowserSave(j);
            }
          }

          const isDoneNow = j.status === 'completed' || j.status === 'cache_hit';
          const transitionedFromActive =
            prevStatus === 'probing' || prevStatus === 'downloading' || prevStatus === 'verifying';
          const newlyAddedCacheHit = prevStatus === undefined && j.status === 'cache_hit';

          if (isDoneNow && (transitionedFromActive || newlyAddedCacheHit)) {
            setDirectStreamJob((prev) => (prev?.id === j.id ? null : prev));
            setReadyToSaveJob(j);
            setSavedToFolderMessage(null);
            if (!j.directStreamOnly && autoSaveEnabledRef.current && !autoSavedIdsRef.current.has(j.id)) {
              autoSavedIdsRef.current.add(j.id);
              triggerBrowserSave(j);
            }
          }
        }
        prevStatusesRef.current = nextMap;
      }

      setDirectStreamJob((prev) => {
        if (!prev) return null;
        const matched = next.jobs.find((j) => j.id === prev.id);
        return matched && matched.directStreamOnly && matched.status === 'paused' ? matched : null;
      });

      setReadyToSaveJob((prev) => {
        if (!prev) return null;
        return next.jobs.find((j) => j.id === prev.id) ?? null;
      });

      setSelectedJobId((prev) => {
        if (prev && next.jobs.some((j) => j.id === prev)) return prev;
        return next.jobs[0]?.id ?? null;
      });
    },
    [triggerBrowserSave]
  );

  useEffect(() => {
    let active = true;

    fetch('/api/snapshot')
      .then((r) => r.json())
      .then((data: AppSnapshot) => {
        if (active) applySnapshot(data);
      })
      .catch(() => {});

    fetch('/api/samples')
      .then((r) => r.json())
      .then((data: { samples: SampleSource[] }) => {
        if (active && Array.isArray(data.samples)) setSamples(data.samples);
      })
      .catch(() => {});

    const es = new EventSource('/api/events');
    es.onmessage = (evt) => {
      if (!active) return;
      try {
        const parsed = JSON.parse(evt.data) as AppSnapshot;
        applySnapshot(parsed);
      } catch {
        // Ignore malformed tick
      }
    };

    return () => {
      active = false;
      es.close();
    };
  }, [applySnapshot]);

  const handleStartUrlOrMagnet = async (overrideSource?: string) => {
    const target = (overrideSource ?? sourceInput).trim();
    if (!target) {
      setFormError('Paste a magnet URI, direct file URL, or drop a .torrent file.');
      return;
    }
    setSubmitting(true);
    setFormError(null);
    try {
      const res = await fetch('/api/jobs/url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: target,
          concurrency,
          blockSize,
          strategy,
          useCloudCache,
        }),
      });
      const data = (await res.json()) as { job?: DownloadJobView; error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to launch download.');
      }
      if (data.job) {
        setSelectedJobId(data.job.id);
      }
      if (!overrideSource) {
        setSourceInput('');
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Download launch failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleTorrentFile = async (file: File) => {
    setSubmitting(true);
    setFormError(null);
    try {
      const arrayBuf = await file.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const contentBase64 = btoa(binary);

      const res = await fetch('/api/jobs/torrent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: file.name,
          contentBase64,
          concurrency,
          blockSize,
          strategy,
          useCloudCache,
        }),
      });
      const data = (await res.json()) as { job?: DownloadJobView; error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Failed to parse .torrent file.');
      }
      if (data.job) {
        setSelectedJobId(data.job.id);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to process .torrent file.');
    } finally {
      setSubmitting(false);
    }
  };

  const handlePause = async (id: string) => {
    await fetch(`/api/jobs/${encodeURIComponent(id)}/pause`, { method: 'POST' });
  };

  const handleResume = async (id: string) => {
    await fetch(`/api/jobs/${encodeURIComponent(id)}/resume`, { method: 'POST' });
  };

  const handleDeleteJob = async (id: string) => {
    await fetch(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
  };

  const handleAttachWebSeed = async (id: string) => {
    const url = (mirrorDrafts[id] || '').trim();
    if (!url) return;
    const res = await fetch(`/api/jobs/${encodeURIComponent(id)}/webseed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) {
      const data = (await res.json()) as { error?: string };
      setFormError(data.error || 'Failed to attach WebSeed mirror.');
    } else {
      setMirrorDrafts((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
  };

  const handleUpdateSelectedFiles = async (id: string, selectedIndices: number[]) => {
    const res = await fetch(`/api/jobs/${encodeURIComponent(id)}/files`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ selectedIndices }),
    });
    if (!res.ok) {
      const data = (await res.json()) as { error?: string };
      setFormError(data.error || 'Failed to update selected files.');
    }
  };

  const handleUpdateStrategy = async (id: string, nextStrategy: PieceStrategy) => {
    const res = await fetch(`/api/jobs/${encodeURIComponent(id)}/strategy`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ strategy: nextStrategy }),
    });
    if (!res.ok) {
      const data = (await res.json()) as { error?: string };
      setFormError(data.error || 'Failed to update piece strategy.');
    }
  };

  const handleReplayCache = async (key: string) => {
    const res = await fetch(`/api/cache/${encodeURIComponent(key)}/replay`, { method: 'POST' });
    const data = (await res.json()) as { job?: DownloadJobView };
    if (data.job) {
      setSelectedJobId(data.job.id);
      setActiveTab('accelerate');
    }
  };

  const handleDeleteCache = async (key: string) => {
    await fetch(`/api/cache/${encodeURIComponent(key)}`, { method: 'DELETE' });
  };

  const handleClearCache = async () => {
    await fetch('/api/cache', { method: 'DELETE' });
  };

  const handleSaveConfig = async (partial: Partial<EngineConfig>) => {
    const res = await fetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(partial),
    });
    const data = (await res.json()) as { config?: EngineConfig };
    if (data.config) {
      setConcurrency(data.config.defaultConcurrency);
      setBlockSize(data.config.defaultBlockSize);
      setStrategy(data.config.defaultStrategy ?? 'rarest');
      setUseCloudCache(data.config.useCloudCache);
    }
  };

  const activeJobs = snapshot.jobs.filter((j) => j.status === 'downloading' || j.status === 'probing' || j.status === 'verifying');
  const totalSpeedBps = activeJobs.reduce((acc, j) => acc + j.speedBps, 0);
  const totalActiveConns = activeJobs.reduce((acc, j) => acc + j.activeConnections, 0);
  const avgSingleLaneBps =
    activeJobs.length > 0
      ? activeJobs.reduce((acc, j) => acc + j.singleStreamBaselineBps, 0) / activeJobs.length
      : 0;
  const totalCompletedBlocks = snapshot.jobs.reduce((acc, j) => acc + j.completedBlocks, 0);
  const totalBlocks = snapshot.jobs.reduce((acc, j) => acc + j.totalBlocks, 0);

  const filteredJobs = snapshot.jobs.filter((j) => {
    if (statusFilter === 'active') return j.status === 'downloading' || j.status === 'probing' || j.status === 'verifying' || j.status === 'paused';
    if (statusFilter === 'cached') return j.cacheHit || j.status === 'cache_hit';
    if (statusFilter === 'completed') return j.status === 'completed' || j.status === 'cache_hit';
    return true;
  });

  const selectedJob = snapshot.jobs.find((j) => j.id === selectedJobId) ?? snapshot.jobs[0] ?? null;
  const cacheUsagePct =
    snapshot.cacheStats.maxCacheBytes > 0
      ? Math.min(100, (snapshot.cacheStats.totalBytes / snapshot.cacheStats.maxCacheBytes) * 100)
      : 0;

  const breadcrumbLabel: Record<ActiveTab, string> = {
    accelerate: 'Workspace / Accelerate Queue',
    inspector: 'Workspace / Small-Block Inspector',
    cache: 'Workspace / Cloud Cache Vault',
    settings: 'Workspace / Engine Tuning',
  };

  return (
    <div className="min-h-screen flex bg-slate-50 text-slate-900">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col w-64 shrink-0 border-r border-slate-200 bg-white">
        <div className="h-16 px-6 flex items-center border-b border-slate-200">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('accelerate');
            }}
            className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            VeloStream
          </a>
        </div>

        <nav className="flex-1 p-4 space-y-1" aria-label="Primary Sidebar Navigation">
          <button
            type="button"
            onClick={() => setActiveTab('accelerate')}
            className={`w-full flex items-center gap-3 px-3.5 py-2.5 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTab === 'accelerate'
                ? 'bg-slate-900 text-white'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Zap className="w-4 h-4 shrink-0" />
            <span>Accelerate</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('inspector')}
            className={`w-full flex items-center gap-3 px-3.5 py-2.5 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTab === 'inspector'
                ? 'bg-slate-900 text-white'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <Layers className="w-4 h-4 shrink-0" />
            <span>Block Inspector</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('cache')}
            className={`w-full flex items-center justify-between gap-3 px-3.5 py-2.5 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTab === 'cache'
                ? 'bg-slate-900 text-white'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <span className="inline-flex items-center gap-3">
              <Database className="w-4 h-4 shrink-0" />
              <span>Cloud Cache</span>
            </span>
            <span className="text-xs font-mono tabular-nums opacity-75">
              {snapshot.cacheStats.totalEntries}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('settings')}
            className={`w-full flex items-center gap-3 px-3.5 py-2.5 text-sm font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTab === 'settings'
                ? 'bg-slate-900 text-white'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            <SlidersHorizontal className="w-4 h-4 shrink-0" />
            <span>Engine Tuning</span>
          </button>
        </nav>

        <div className="p-5 border-t border-slate-200 space-y-2">
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>Cloud Cache Usage</span>
            <span className="font-mono tabular-nums text-slate-700">
              {formatBytes(snapshot.cacheStats.totalBytes)}
            </span>
          </div>
          <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
            <div className="h-full bg-blue-600 transition-all" style={{ width: `${cacheUsagePct}%` }} />
          </div>
          <div className="text-xs text-slate-500 font-mono tabular-nums">
            {snapshot.cacheStats.totalHits} instant hits · {formatBytes(snapshot.cacheStats.bytesSavedByCache)} saved
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setMobileMenuOpen(false)} />
          <aside className="relative w-64 max-w-[80vw] bg-white h-full border-r border-slate-200 flex flex-col z-10">
            <div className="h-16 px-5 flex items-center justify-between border-b border-slate-200">
              <span className="font-display text-lg font-bold text-slate-900">VeloStream</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-2 text-slate-500 hover:text-slate-900"
                aria-label="Close navigation menu"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="p-4 space-y-1">
              {(
                [
                  ['accelerate', 'Accelerate'],
                  ['inspector', 'Block Inspector'],
                  ['cache', 'Cloud Cache'],
                  ['settings', 'Engine Tuning'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    setActiveTab(key);
                    setMobileMenuOpen(false);
                  }}
                  className={`w-full text-left px-3.5 py-2.5 text-sm font-medium rounded-lg ${
                    activeTab === key ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  {label}
                </button>
              ))}
            </nav>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Strict 3-Zone Top Header Bar */}
        <header className="h-16 px-4 sm:px-8 border-b border-slate-200 bg-white flex items-center justify-between gap-8">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 -ml-2 text-slate-600 hover:text-slate-900"
              aria-label="Open navigation menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <span className="text-sm font-medium text-slate-700 truncate">
              {breadcrumbLabel[activeTab]}
            </span>
          </div>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-600">
            <button
              type="button"
              onClick={() => setActiveTab('accelerate')}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'accelerate'
                  ? 'text-slate-900 underline underline-offset-8 decoration-2 decoration-blue-600'
                  : 'hover:text-slate-900'
              }`}
            >
              Queue
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('inspector')}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'inspector'
                  ? 'text-slate-900 underline underline-offset-8 decoration-2 decoration-blue-600'
                  : 'hover:text-slate-900'
              }`}
            >
              Block Map
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('cache')}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'cache'
                  ? 'text-slate-900 underline underline-offset-8 decoration-2 decoration-blue-600'
                  : 'hover:text-slate-900'
              }`}
            >
              Cache Vault
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('settings')}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'settings'
                  ? 'text-slate-900 underline underline-offset-8 decoration-2 decoration-blue-600'
                  : 'hover:text-slate-900'
              }`}
            >
              Tuning
            </button>
          </nav>

          <div className="shrink-0">
            <button
              type="button"
              onClick={() => {
                setActiveTab('accelerate');
                setTimeout(() => inputRef.current?.focus(), 50);
              }}
              className="px-4 py-2 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              New Download
            </button>
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-8 max-w-[1280px] w-full mx-auto space-y-6">
          {activeTab === 'accelerate' && (
            <>
              {/* Hero / Multi-Connection & Torrent Input Panel */}
              <section
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) void handleTorrentFile(file);
                }}
                className={`bg-white border rounded-xl p-6 transition-colors ${
                  dragOver ? 'border-blue-600 bg-blue-50/40' : 'border-slate-200'
                }`}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-4 mb-4">
                  <div>
                    <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 text-balance">
                      Multi-Connection Block Accelerator & Cloud Cache
                    </h1>
                    <p className="mt-1 text-sm text-slate-500">
                      Split torrents and large files into small byte-range blocks across up to 32 parallel connections, then cache verified payloads for instant retrieval.
                    </p>
                  </div>
                </div>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleStartUrlOrMagnet();
                  }}
                  className="space-y-4"
                >
                  <div className="flex flex-col sm:flex-row gap-3">
                    <div className="relative flex-1">
                      <Link2 className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        ref={inputRef}
                        type="text"
                        value={sourceInput}
                        onChange={(e) => setSourceInput(e.target.value)}
                        placeholder="Paste magnet:?xt=urn:btih:… or direct HTTP/HTTPS file / WebSeed URL, or drop a .torrent file"
                        className="w-full pl-10 pr-4 py-2.5 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 focus:bg-white font-mono"
                      />
                    </div>

                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".torrent,application/x-bittorrent"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        if (file) void handleTorrentFile(file);
                        e.target.value = '';
                      }}
                    />

                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={submitting}
                      className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <FileUp className="w-4 h-4" />
                      <span>Upload .torrent</span>
                    </button>

                    <button
                      type="submit"
                      disabled={submitting}
                      className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Zap className="w-4 h-4" />
                      <span>{submitting ? 'Launching…' : 'Accelerate'}</span>
                    </button>
                  </div>

                  {/* Inline Small-Block & Parallel Connection Controls */}
                  <div className="flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-slate-100 text-xs">
                    <div className="flex flex-wrap items-center gap-5">
                      <label className="inline-flex items-center gap-2 text-slate-600">
                        <span className="font-medium">Connections</span>
                        <select
                          value={concurrency}
                          onChange={(e) => setConcurrency(Number(e.target.value))}
                          className="font-mono bg-slate-50 border border-slate-200 rounded-md px-2.5 py-1 text-slate-900 focus:outline-none focus:border-blue-600"
                        >
                          <option value={4}>4 parallel</option>
                          <option value={8}>8 parallel</option>
                          <option value={16}>16 parallel</option>
                          <option value={24}>24 parallel</option>
                          <option value={32}>32 parallel</option>
                        </select>
                      </label>

                      <label className="inline-flex items-center gap-2 text-slate-600">
                        <span className="font-medium">Small Block Size</span>
                        <select
                          value={blockSize}
                          onChange={(e) => setBlockSize(Number(e.target.value))}
                          className="font-mono bg-slate-50 border border-slate-200 rounded-md px-2.5 py-1 text-slate-900 focus:outline-none focus:border-blue-600"
                        >
                          <option value={131072}>128 KB</option>
                          <option value={262144}>256 KB</option>
                          <option value={524288}>512 KB</option>
                          <option value={1048576}>1 MB</option>
                          <option value={2097152}>2 MB</option>
                        </select>
                      </label>

                      <label className="inline-flex items-center gap-2 text-slate-600">
                        <span className="font-medium">Piece Order</span>
                        <select
                          value={strategy}
                          onChange={(e) => setStrategy(e.target.value as PieceStrategy)}
                          className="font-mono bg-slate-50 border border-slate-200 rounded-md px-2.5 py-1 text-slate-900 focus:outline-none focus:border-blue-600"
                        >
                          <option value="rarest">Rarest-First</option>
                          <option value="sequential">Sequential</option>
                        </select>
                      </label>

                      <label className="inline-flex items-center gap-2 text-slate-600 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={useCloudCache}
                          onChange={(e) => setUseCloudCache(e.target.checked)}
                          className="w-4 h-4 accent-blue-600"
                        />
                        <span className="font-medium">Check Cloud Cache first</span>
                      </label>

                      <label className="inline-flex items-center gap-2 text-slate-600 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={autoSaveToPc}
                          onChange={(e) => setAutoSaveToPc(e.target.checked)}
                          className="w-4 h-4 accent-blue-600"
                        />
                        <span className="font-medium">Auto-save to PC when complete</span>
                      </label>
                    </div>

                    <span className="text-slate-400">
                      Drag & drop any .torrent file anywhere in this panel
                    </span>
                  </div>
                </form>

                {snapshot.runtimeInfo && (
                  <div className="mt-3 text-xs text-slate-500 flex flex-wrap items-center justify-between gap-2">
                    {snapshot.runtimeInfo.isCloudContainer ? (
                      <>
                        <span>
                          Cloud preview temp cache:{' '}
                          <strong className="font-mono text-slate-700">
                            {formatBytes(snapshot.runtimeInfo.maxContainerStorageBytes ?? 0)}
                          </strong>{' '}
                          RAM limit — larger files (e.g. 6 GB+) automatically use{' '}
                          <strong>Direct-to-PC Streaming</strong> straight to your computer without filling server RAM.
                        </span>
                        {snapshot.cacheStats.totalBytes > 0 && (
                          <button
                            type="button"
                            onClick={() => void handleClearCache()}
                            className="text-xs font-medium text-blue-700 hover:underline cursor-pointer whitespace-nowrap"
                          >
                            Clear Cloud Cache ({formatBytes(snapshot.cacheStats.totalBytes)})
                          </button>
                        )}
                      </>
                    ) : (
                      <span>
                        Local PC mode — completed downloads save automatically in{' '}
                        <span className="font-mono text-slate-700">{snapshot.runtimeInfo.localSaveDir}</span>
                      </span>
                    )}
                  </div>
                )}

                {directStreamJob && directStreamJob.status === 'paused' && (
                  <div className="mt-4 p-3.5 bg-blue-50 border border-blue-200 rounded-lg flex flex-wrap items-center justify-between gap-3 text-sm text-blue-950">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Zap className="w-4 h-4 shrink-0 text-blue-600" />
                      <div className="min-w-0">
                        <div className="truncate">
                          Ready for Direct-to-PC Stream: <strong>{directStreamJob.name}</strong> (
                          {formatBytes(directStreamJob.totalBytes)}) — streams via 48 MB rolling buffer straight to your PC without filling cloud RAM.
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <a
                        href={`/api/jobs/${encodeURIComponent(directStreamJob.id)}/stream-download`}
                        download={directStreamJob.name}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md whitespace-nowrap"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Stream Straight to PC ({formatBytes(directStreamJob.totalBytes)})</span>
                      </a>
                      {supportsFilePicker && (
                        <button
                          type="button"
                          disabled={savingFolderJobId === directStreamJob.id}
                          onClick={() => void handleChoosePcFolderSave(directStreamJob)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-900 bg-white border border-blue-300 hover:bg-blue-100 rounded-md cursor-pointer whitespace-nowrap disabled:opacity-60"
                        >
                          <FolderOutput className="w-3.5 h-3.5" />
                          <span>
                            {savingFolderJobId === directStreamJob.id ? 'Streaming…' : 'Choose PC Folder…'}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setDirectStreamJob(null)}
                        className="text-blue-700 hover:text-blue-900 p-1 cursor-pointer"
                        aria-label="Dismiss direct stream notice"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                )}

                {readyToSaveJob && (readyToSaveJob.status === 'completed' || readyToSaveJob.status === 'cache_hit') && (
                  <div className="mt-4 p-3.5 bg-emerald-50 border border-emerald-200 rounded-lg flex flex-wrap items-center justify-between gap-3 text-sm text-emerald-950">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                      <div className="min-w-0">
                        <div className="truncate">
                          {savedToFolderMessage ? (
                            <strong>{savedToFolderMessage}</strong>
                          ) : readyToSaveJob.directStreamOnly ? (
                            <>
                              Direct stream completed: <strong>{readyToSaveJob.name}</strong> ({formatBytes(readyToSaveJob.totalBytes)}) was streamed directly to your PC Downloads.
                            </>
                          ) : snapshot.runtimeInfo?.isCloudContainer ? (
                            <>
                              Ready on server: <strong>{readyToSaveJob.name}</strong> ({formatBytes(readyToSaveJob.totalBytes)}) — browsers often block background auto-save inside preview tabs, so click <strong>Save to PC Now</strong> below.
                            </>
                          ) : (
                            <>
                              Completed <strong>{readyToSaveJob.name}</strong> — saved in{' '}
                              <span className="font-mono text-xs">{snapshot.runtimeInfo?.localSaveDir ?? 'downloads/'}</span>.
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <a
                        href={getJobSaveUrl(readyToSaveJob)}
                        download={
                          !readyToSaveJob.directStreamOnly && readyToSaveJob.files.length > 1
                            ? `${readyToSaveJob.name}.tar`
                            : readyToSaveJob.name
                        }
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-md whitespace-nowrap"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>{readyToSaveJob.directStreamOnly ? 'Stream Again' : 'Save to PC Now'}</span>
                      </a>
                      {supportsFilePicker && (
                        <button
                          type="button"
                          disabled={savingFolderJobId === readyToSaveJob.id}
                          onClick={() => void handleChoosePcFolderSave(readyToSaveJob)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-900 bg-white border border-emerald-300 hover:bg-emerald-100 rounded-md cursor-pointer whitespace-nowrap disabled:opacity-60"
                        >
                          <FolderOutput className="w-3.5 h-3.5" />
                          <span>
                            {savingFolderJobId === readyToSaveJob.id ? 'Saving…' : 'Choose PC Folder…'}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setReadyToSaveJob(null);
                          setSavedToFolderMessage(null);
                        }}
                        className="text-emerald-700 hover:text-emerald-900 p-1 cursor-pointer"
                        aria-label="Dismiss save notice"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                )}

                {formError && (
                  <div className="mt-4 p-3 bg-red-50 border border-red-200 rounded-lg flex items-start gap-2.5 text-sm text-red-800">
                    <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-red-600" />
                    <span>{formError}</span>
                  </div>
                )}

                {/* Curated Verified Open-Source Quick Benchmarks */}
                {samples.length > 0 && (
                  <div className="mt-5 pt-4 border-t border-slate-100">
                    <div className="text-xs font-medium text-slate-500 mb-2.5">
                      Verified Open-Source Payloads & Generated .torrent Files
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                      {samples.map((s) => (
                        <div
                          key={s.id}
                          className="flex items-center justify-between gap-3 px-3.5 py-2.5 bg-slate-50 border border-slate-200/80 rounded-lg"
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-slate-900 truncate">{s.name}</div>
                            <div className="text-xs text-slate-500 font-mono tabular-nums">
                              {s.approxSizeLabel} · Multi-Range CDN
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <a
                              href={`/api/sample-torrent/${encodeURIComponent(s.id)}`}
                              className="px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 bg-white rounded-md whitespace-nowrap"
                              title="Download a real .torrent file with BEP-19 WebSeed"
                            >
                              .torrent
                            </a>
                            <button
                              type="button"
                              onClick={() => void handleStartUrlOrMagnet(s.url)}
                              disabled={submitting}
                              className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md whitespace-nowrap cursor-pointer"
                            >
                              Launch
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </section>

              {/* 4-Column Live Telemetry Strip */}
              <section className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 border border-slate-200 bg-white rounded-xl divide-y sm:divide-y-0 sm:divide-x divide-slate-200">
                <div className="p-5">
                  <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                    <span>Aggregate Throughput</span>
                    <Gauge className="w-4 h-4 text-slate-400" />
                  </div>
                  <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-slate-900">
                    {formatSpeedMBps(totalSpeedBps)}
                  </div>
                  <div className="mt-1 text-xs font-mono tabular-nums text-slate-500">
                    {formatSpeedMbps(totalSpeedBps)}
                    {avgSingleLaneBps > 0 && totalSpeedBps > 0
                      ? ` · ${(totalSpeedBps / avgSingleLaneBps).toFixed(1)}× single-stream`
                      : ' · Idle'}
                  </div>
                </div>

                <div className="p-5">
                  <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                    <span>Parallel Connections</span>
                    <Zap className="w-4 h-4 text-slate-400" />
                  </div>
                  <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-slate-900">
                    {totalActiveConns}
                  </div>
                  <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
                    Across {activeJobs.length} active {activeJobs.length === 1 ? 'task' : 'tasks'}
                  </div>
                </div>

                <div className="p-5">
                  <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                    <span>Small Blocks</span>
                    <Layers className="w-4 h-4 text-slate-400" />
                  </div>
                  <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-slate-900">
                    {totalCompletedBlocks} / {totalBlocks}
                  </div>
                  <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
                    Default {formatBytes(blockSize)} block size
                  </div>
                </div>

                <div className="p-5">
                  <div className="flex items-center justify-between text-xs font-medium text-slate-500">
                    <span>Cloud Cache Savings</span>
                    <Cloud className="w-4 h-4 text-slate-400" />
                  </div>
                  <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-emerald-700">
                    {formatBytes(snapshot.cacheStats.bytesSavedByCache)}
                  </div>
                  <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
                    {snapshot.cacheStats.totalHits} instant hits · {snapshot.cacheStats.totalEntries} cached
                  </div>
                </div>
              </section>

              {/* Active & Recent Downloads Queue */}
              <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                <div className="p-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900">Download Queue</h2>
                    <p className="text-xs text-slate-500">
                      Click any task to inspect its small-block partition map and per-socket speeds.
                    </p>
                  </div>

                  <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                    {(
                      [
                        ['all', 'All'],
                        ['active', 'Active'],
                        ['cached', 'Cache Hits'],
                        ['completed', 'Ready'],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setStatusFilter(key)}
                        className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          statusFilter === key
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {filteredJobs.length === 0 ? (
                  <div className="p-12 text-center">
                    <HardDriveDownload className="w-8 h-8 text-slate-300 mx-auto mb-3" />
                    <h3 className="text-sm font-semibold text-slate-900">No downloads in queue</h3>
                    <p className="mt-1 text-sm text-slate-500 max-w-md mx-auto">
                      Upload a .torrent file, paste a magnet or HTTP URL above, or launch one of the verified open-source payloads to see multi-connection block acceleration in action.
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                          <th className="py-3 px-4">Asset & InfoHash</th>
                          <th className="py-3 px-4">Status</th>
                          <th className="py-3 px-4 w-52">Blocks & Progress</th>
                          <th className="py-3 px-4 text-right">Conns</th>
                          <th className="py-3 px-4 text-right">Speed</th>
                          <th className="py-3 px-4 text-right">ETA</th>
                          <th className="py-3 px-4 text-right">Size</th>
                          <th className="py-3 px-4 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 text-sm">
                        {filteredJobs.map((job) => {
                          const targetBytes = job.selectedBytes > 0 ? job.selectedBytes : job.totalBytes;
                          const pct =
                            targetBytes > 0
                              ? Math.min(100, (job.downloadedBytes / targetBytes) * 100)
                              : 0;
                          const st = STATUS_DISPLAY[job.status];
                          const isSelected = selectedJob?.id === job.id;

                          return (
                            <tr
                              key={job.id}
                              onClick={() => setSelectedJobId(job.id)}
                              className={`cursor-pointer transition-colors ${
                                isSelected ? 'bg-blue-50/50' : 'hover:bg-slate-50/80'
                              }`}
                            >
                              <td className="py-3.5 px-4">
                                <div className="font-medium text-slate-900 truncate max-w-xs" title={job.name}>
                                  {job.name}
                                </div>
                                <div className="mt-0.5 text-xs text-slate-500 font-mono">
                                  {job.sourceType} · {job.infoHash.slice(0, 12)}… · {formatBytes(job.blockSize)} blocks
                                  {job.files.length > 1 ? ` · ${job.files.length} files` : ''}
                                  {job.blockCacheHits > 0 ? ` · ${job.blockCacheHits} block cache hits` : ''}
                                  {job.pexPeersDiscovered > 0 ? ` · +${job.pexPeersDiscovered} PEX` : ''}
                                </div>
                                {job.statusNote && !job.errorMessage && (
                                  <div className="mt-0.5 text-xs text-slate-500">{job.statusNote}</div>
                                )}
                                {job.errorMessage && (
                                  <div
                                    className="mt-2 space-y-2"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <div className="text-xs text-red-700 max-w-md">{job.errorMessage}</div>
                                    {(job.sourceType === 'torrent' || job.sourceType === 'magnet') && (
                                      <div className="flex items-center gap-2 max-w-md">
                                        <input
                                          type="text"
                                          value={mirrorDrafts[job.id] ?? ''}
                                          onChange={(e) =>
                                            setMirrorDrafts((prev) => ({ ...prev, [job.id]: e.target.value }))
                                          }
                                          placeholder="Attach HTTP WebSeed / mirror URL(s) (comma-separated)…"
                                          className="flex-1 px-2.5 py-1 text-xs bg-white border border-slate-200 rounded-md font-mono focus:outline-none focus:border-blue-600"
                                        />
                                        <button
                                          type="button"
                                          onClick={() => void handleAttachWebSeed(job.id)}
                                          className="px-2.5 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md whitespace-nowrap cursor-pointer"
                                        >
                                          Attach & Run
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                )}
                              </td>

                              <td className="py-3.5 px-4 whitespace-nowrap">
                                <div
                                  className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                                    job.directStreamOnly && job.status === 'paused'
                                      ? 'text-blue-700'
                                      : st.colorClass
                                  }`}
                                >
                                  {job.status === 'cache_hit' ? (
                                    <Cloud className="w-3.5 h-3.5" />
                                  ) : job.status === 'completed' ? (
                                    <CheckCircle2 className="w-3.5 h-3.5" />
                                  ) : job.status === 'error' ? (
                                    <AlertCircle className="w-3.5 h-3.5" />
                                  ) : (
                                    <Zap className="w-3.5 h-3.5" />
                                  )}
                                  <span>
                                    {job.directStreamOnly && job.status === 'paused' ? 'Direct Stream Ready' : st.label}
                                  </span>
                                </div>
                                {job.cacheHit && job.cacheLookupMs !== null && (
                                  <div className="text-xs font-mono text-slate-500 mt-0.5">
                                    {job.cacheLookupMs} ms lookup
                                  </div>
                                )}
                              </td>

                              <td className="py-3.5 px-4">
                                <div className="flex items-center justify-between text-xs font-mono tabular-nums text-slate-600 mb-1">
                                  <span>
                                    {job.completedBlocks}/{job.totalBlocks} blocks
                                  </span>
                                  <span>{pct.toFixed(0)}%</span>
                                </div>
                                <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
                                  <div
                                    className={`h-full transition-all ${
                                      job.status === 'cache_hit'
                                        ? 'bg-teal-600'
                                        : job.status === 'completed'
                                        ? 'bg-emerald-600'
                                        : job.status === 'error'
                                        ? 'bg-red-600'
                                        : 'bg-blue-600'
                                    }`}
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                              </td>

                              <td className="py-3.5 px-4 text-right font-mono tabular-nums text-xs text-slate-700 whitespace-nowrap">
                                {job.cacheHit ? 'Cache' : `${job.activeConnections}/${job.concurrency}`}
                              </td>

                              <td className="py-3.5 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                                <div className="text-xs font-semibold text-slate-900">
                                  {job.cacheHit
                                    ? 'Instant'
                                    : job.status === 'downloading'
                                    ? formatSpeedMBps(job.speedBps)
                                    : job.peakSpeedBps > 0
                                    ? `Peak ${formatSpeedMBps(job.peakSpeedBps)}`
                                    : '—'}
                                </div>
                                {job.status === 'downloading' && (
                                  <div className="text-[11px] text-slate-500">{formatSpeedMbps(job.speedBps)}</div>
                                )}
                              </td>

                              <td className="py-3.5 px-4 text-right font-mono tabular-nums text-xs text-slate-600 whitespace-nowrap">
                                {job.status === 'completed' || job.status === 'cache_hit'
                                  ? 'Ready'
                                  : formatEta(job.etaSeconds)}
                              </td>

                              <td className="py-3.5 px-4 text-right font-mono tabular-nums text-xs text-slate-700 whitespace-nowrap">
                                {job.totalBytes > 0 ? formatBytes(job.totalBytes) : '—'}
                              </td>

                              <td
                                className="py-3.5 px-4 text-right whitespace-nowrap"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <div className="inline-flex items-center justify-end gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setSelectedJobId(job.id);
                                      setActiveTab('inspector');
                                    }}
                                    className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md cursor-pointer whitespace-nowrap"
                                  >
                                    Inspect
                                  </button>

                                  {(job.status === 'downloading' || job.status === 'probing') && (
                                    <button
                                      type="button"
                                      onClick={() => void handlePause(job.id)}
                                      className="p-1.5 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-md cursor-pointer"
                                      title="Pause download"
                                      aria-label="Pause download"
                                    >
                                      <Pause className="w-4 h-4" />
                                    </button>
                                  )}

                                  {(job.status === 'paused' || job.status === 'error') &&
                                    (job.directStreamOnly ? (
                                      <a
                                        href={`/api/jobs/${encodeURIComponent(job.id)}/stream-download`}
                                        download={job.name}
                                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md whitespace-nowrap"
                                      >
                                        <Download className="w-3.5 h-3.5" />
                                        <span>Stream to PC</span>
                                      </a>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => void handleResume(job.id)}
                                        className="p-1.5 text-blue-600 hover:bg-blue-50 rounded-md cursor-pointer"
                                        title="Resume download"
                                        aria-label="Resume download"
                                      >
                                        <Play className="w-4 h-4" />
                                      </button>
                                    ))}

                                  {(job.status === 'completed' || job.status === 'cache_hit') && (
                                    <>
                                      <a
                                        href={getJobSaveUrl(job)}
                                        download={!job.directStreamOnly && job.files.length > 1 ? undefined : job.name}
                                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md whitespace-nowrap"
                                      >
                                        <Download className="w-3.5 h-3.5" />
                                        <span>{job.directStreamOnly ? 'Stream Again' : 'Save'}</span>
                                      </a>
                                      {supportsFilePicker && (
                                        <button
                                          type="button"
                                          disabled={savingFolderJobId === job.id}
                                          onClick={() => void handleChoosePcFolderSave(job)}
                                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md whitespace-nowrap cursor-pointer disabled:opacity-60"
                                          title="Pick exact folder on your PC to save this file"
                                        >
                                          <FolderOutput className="w-3.5 h-3.5" />
                                          <span>{savingFolderJobId === job.id ? 'Saving…' : 'Folder…'}</span>
                                        </button>
                                      )}
                                      {!job.directStreamOnly && job.files.length > 1 && (
                                        <a
                                          href={`/api/jobs/${encodeURIComponent(job.id)}/archive.tar`}
                                          download={`${job.name}.tar`}
                                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md whitespace-nowrap"
                                          title="Download all selected files as a streamed .tar archive"
                                        >
                                          <Download className="w-3.5 h-3.5" />
                                          <span>Archive (.tar)</span>
                                        </a>
                                      )}
                                    </>
                                  )}

                                  <button
                                    type="button"
                                    onClick={() => void handleDeleteJob(job.id)}
                                    className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-md cursor-pointer"
                                    title="Remove from queue"
                                    aria-label="Remove from queue"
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
              </section>
            </>
          )}

          {activeTab === 'inspector' && (
            <BlockInspectorView
              jobs={snapshot.jobs}
              selectedJob={selectedJob}
              onSelectJob={(id) => setSelectedJobId(id)}
              onPause={handlePause}
              onResume={handleResume}
              onUpdateSelectedFiles={handleUpdateSelectedFiles}
              onUpdateStrategy={handleUpdateStrategy}
              onNavigateAccelerate={() => setActiveTab('accelerate')}
            />
          )}

          {activeTab === 'cache' && (
            <CacheVaultView
              entries={snapshot.cache}
              stats={snapshot.cacheStats}
              onReplay={handleReplayCache}
              onDelete={handleDeleteCache}
              onClearAll={handleClearCache}
              onNavigateAccelerate={() => setActiveTab('accelerate')}
            />
          )}

          {activeTab === 'settings' && (
            <SettingsView config={snapshot.config} onSave={handleSaveConfig} />
          )}
        </main>
      </div>
    </div>
  );
}
