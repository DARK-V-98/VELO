import { useState } from 'react';
import type { BlockInfo } from '../types';
import { formatBytes } from '../utils/format';

interface BlockGridProps {
  blocks: BlockInfo[];
  blockSize: number;
}

const STATUS_STYLE: Record<BlockInfo['status'], string> = {
  pending: 'bg-slate-200 hover:bg-slate-300',
  active: 'bg-blue-600 hover:bg-blue-700',
  completed: 'bg-emerald-600 hover:bg-emerald-700',
  cached: 'bg-teal-600 hover:bg-teal-700',
  error: 'bg-red-600 hover:bg-red-700',
};

const STATUS_LABEL: Record<BlockInfo['status'], string> = {
  pending: 'Queued',
  active: 'Downloading',
  completed: 'Completed',
  cached: 'Cloud Cached',
  error: 'Error',
};

export function BlockGrid({ blocks, blockSize }: BlockGridProps) {
  const [hoveredBlock, setHoveredBlock] = useState<BlockInfo | null>(null);

  if (blocks.length === 0) {
    return (
      <div className="py-10 text-center text-sm text-slate-500 border border-dashed border-slate-200 rounded-lg">
        Block partition map appears as soon as the remote file size is probed or matched in the cloud cache.
      </div>
    );
  }

  const counts = {
    completed: blocks.filter((b) => b.status === 'completed').length,
    cached: blocks.filter((b) => b.status === 'cached').length,
    active: blocks.filter((b) => b.status === 'active').length,
    pending: blocks.filter((b) => b.status === 'pending').length,
    error: blocks.filter((b) => b.status === 'error').length,
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-4 text-xs text-slate-600">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-emerald-600 inline-block" aria-hidden="true" />
            <span className="tabular-nums">Completed ({counts.completed})</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-teal-600 inline-block" aria-hidden="true" />
            <span className="tabular-nums">Cloud Cached ({counts.cached})</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-blue-600 inline-block" aria-hidden="true" />
            <span className="tabular-nums">Active ({counts.active})</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-xs bg-slate-200 inline-block" aria-hidden="true" />
            <span className="tabular-nums">Queued ({counts.pending})</span>
          </span>
          {counts.error > 0 && (
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-xs bg-red-600 inline-block" aria-hidden="true" />
              <span className="tabular-nums">Error ({counts.error})</span>
            </span>
          )}
        </div>
        <div className="text-xs font-mono tabular-nums text-slate-500">
          {blocks.length} blocks · {formatBytes(blockSize)} each
        </div>
      </div>

      <div
        className="grid gap-1"
        style={{
          gridTemplateColumns: 'repeat(auto-fill, minmax(14px, 1fr))',
        }}
      >
        {blocks.map((block) => (
          <button
            key={block.index}
            type="button"
            onMouseEnter={() => setHoveredBlock(block)}
            onFocus={() => setHoveredBlock(block)}
            className={`h-3.5 rounded-[2px] transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 ${STATUS_STYLE[block.status]}`}
            aria-label={`Block ${block.index}, ${STATUS_LABEL[block.status]}`}
          />
        ))}
      </div>

      <div className="min-h-8 flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs text-slate-600 font-mono tabular-nums">
        {hoveredBlock ? (
          <>
            <span>
              Block #{hoveredBlock.index} · {STATUS_LABEL[hoveredBlock.status]}
              {hoveredBlock.workerId ? ` · Conn #${hoveredBlock.workerId}` : ''}
            </span>
            <span>
              Bytes {hoveredBlock.start.toLocaleString()}–{hoveredBlock.end.toLocaleString()} ({formatBytes(hoveredBlock.bytesDone)} / {formatBytes(hoveredBlock.size)})
            </span>
          </>
        ) : (
          <span className="font-sans text-slate-400">
            Hover or focus any block cell to inspect its byte offset range and assigned connection lane.
          </span>
        )}
      </div>
    </div>
  );
}
