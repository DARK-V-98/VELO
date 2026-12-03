import type { ThroughputSample } from '../types';

interface ThroughputChartProps {
  history: ThroughputSample[];
  peakSpeedBps: number;
  singleStreamBaselineBps: number;
}

export function ThroughputChart({
  history,
  peakSpeedBps,
  singleStreamBaselineBps,
}: ThroughputChartProps) {
  const width = 680;
  const height = 190;
  const padLeft = 48;
  const padRight = 16;
  const padTop = 16;
  const padBottom = 26;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const points = history.length > 0 ? history : [{ timestamp: Date.now(), aggregateBps: 0, singleStreamBps: 0, activeConnections: 0 }];
  const maxBps = Math.max(
    10 * 1024 * 1024,
    peakSpeedBps * 1.15,
    ...points.map((p) => p.aggregateBps * 1.15)
  );
  const maxMBs = maxBps / (1024 * 1024);

  const toX = (idx: number) => {
    if (points.length <= 1) return padLeft + plotW;
    return padLeft + (idx / (points.length - 1)) * plotW;
  };
  const toY = (bps: number) => {
    const ratio = Math.min(1, Math.max(0, bps / maxBps));
    return padTop + plotH - ratio * plotH;
  };

  const aggPath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${toX(i).toFixed(1)} ${toY(p.aggregateBps).toFixed(1)}`)
    .join(' ');

  const areaPath =
    points.length > 1
      ? `${aggPath} L ${toX(points.length - 1).toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${toX(0).toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`
      : '';

  const singlePath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${toX(i).toFixed(1)} ${toY(p.singleStreamBps).toFixed(1)}`)
    .join(' ');

  const yTicks = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div className="w-full">
      <div className="flex flex-wrap items-center justify-between gap-4 mb-3">
        <div className="flex items-center gap-5 text-xs text-slate-600">
          <span className="inline-flex items-center gap-2">
            <span className="w-3 h-0.5 bg-blue-600 inline-block" aria-hidden="true" />
            <span>Multi-connection aggregate</span>
          </span>
          <span className="inline-flex items-center gap-2">
            <span className="w-3 h-0.5 border-t border-dashed border-slate-500 inline-block" aria-hidden="true" />
            <span>Single-stream lane baseline</span>
          </span>
        </div>
        <div className="text-xs font-mono tabular-nums text-slate-500">
          Baseline: {(singleStreamBaselineBps / (1024 * 1024)).toFixed(2)} MB/s · Peak: {(peakSpeedBps / (1024 * 1024)).toFixed(2)} MB/s
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-48 overflow-visible"
        role="img"
        aria-label="Multi-connection aggregate throughput versus single-stream lane baseline"
      >
        <defs>
          <linearGradient id="velostreamArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#2563EB" stopOpacity="0.18" />
            <stop offset="100%" stopColor="#2563EB" stopOpacity="0.0" />
          </linearGradient>
        </defs>

        {yTicks.map((tick) => {
          const y = padTop + plotH - tick * plotH;
          const val = (maxMBs * tick).toFixed(1);
          return (
            <g key={tick}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={y}
                y2={y}
                stroke="#E2E8F0"
                strokeWidth="1"
              />
              <text
                x={padLeft - 8}
                y={y + 4}
                textAnchor="end"
                className="fill-slate-400 text-[10px] font-mono"
              >
                {val}
              </text>
            </g>
          );
        })}

        <text
          x={padLeft - 8}
          y={padTop - 4}
          textAnchor="end"
          className="fill-slate-400 text-[10px] font-mono"
        >
          MB/s
        </text>

        {areaPath && <path d={areaPath} fill="url(#velostreamArea)" />}

        {points.length > 1 && (
          <path
            d={singlePath}
            fill="none"
            stroke="#64748B"
            strokeWidth="1.5"
            strokeDasharray="4 4"
          />
        )}

        {points.length > 1 && (
          <path
            d={aggPath}
            fill="none"
            stroke="#2563EB"
            strokeWidth="2.25"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        )}

        <text
          x={padLeft}
          y={height - 6}
          className="fill-slate-400 text-[10px] font-mono"
        >
          -30s
        </text>
        <text
          x={width - padRight}
          y={height - 6}
          textAnchor="end"
          className="fill-slate-400 text-[10px] font-mono"
        >
          Live
        </text>
      </svg>
    </div>
  );
}
