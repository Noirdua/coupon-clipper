import { useState } from "react";
import type { PriceHistoryDetail } from "../api";

interface PriceChartProps {
  detail: PriceHistoryDetail;
}

function fmtMoney(v: number | null): string {
  return v !== null ? `$${v.toFixed(2)}` : "—";
}

function fmtShortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function PriceChart({ detail }: PriceChartProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const points = detail.snapshots.filter((s) => s.price !== null);

  if (points.length === 0) {
    return <div className="empty-state">No numeric price points recorded yet for this item.</div>;
  }

  const width = 680;
  const height = 260;
  const padLeft = 54;
  const padRight = 24;
  const padTop = 24;
  const padBottom = 36;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const prices = points.map((p) => p.price as number);
  const minVal = Math.min(...prices);
  const maxVal = Math.max(...prices);
  const span = Math.max(0.5, maxVal - minVal);
  const yMin = Math.max(0, minVal - span * 0.15);
  const yMax = maxVal + span * 0.15;

  const xFor = (i: number) =>
    points.length === 1 ? padLeft + plotW / 2 : padLeft + (i / (points.length - 1)) * plotW;
  const yFor = (val: number) => padTop + plotH - ((val - yMin) / (yMax - yMin)) * plotH;

  const linePath = points
    .map((p, i) => `${i === 0 ? "M" : "L"} ${xFor(i).toFixed(1)} ${yFor(p.price as number).toFixed(1)}`)
    .join(" ");

  const areaPath = `${linePath} L ${xFor(points.length - 1).toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${xFor(0).toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`;

  const avg = detail.item.average_price;
  const avgY = avg !== null ? yFor(avg) : null;
  const yTicks = [yMin, (yMin + yMax) / 2, yMax];
  const hovered = hoveredIdx !== null ? points[hoveredIdx] : null;

  return (
    <div className="chart-wrap">
      <div className="chart-stats-row">
        <div className="mini-stat">
          <span className="mini-label">Current</span>
          <strong>{fmtMoney(detail.item.current_price)}</strong>
        </div>
        <div className="mini-stat">
          <span className="mini-label">All-Time Low</span>
          <strong className="accent-good">{fmtMoney(detail.item.all_time_low)}</strong>
        </div>
        <div className="mini-stat">
          <span className="mini-label">Average</span>
          <strong>{fmtMoney(detail.item.average_price)}</strong>
        </div>
        <div className="mini-stat">
          <span className="mini-label">High</span>
          <strong>{fmtMoney(detail.item.all_time_high)}</strong>
        </div>
        {detail.item.percent_below_average !== null && (
          <div className="mini-stat">
            <span className="mini-label">vs. Avg</span>
            <strong className={detail.item.percent_below_average > 0 ? "accent-good" : ""}>
              {detail.item.percent_below_average > 0
                ? `${detail.item.percent_below_average.toFixed(0)}% below`
                : `${Math.abs(detail.item.percent_below_average).toFixed(0)}% above`}
            </strong>
          </div>
        )}
      </div>

      <svg viewBox={`0 0 ${width} ${height}`} className="price-svg" role="img" aria-label="Price history chart">
        <defs>
          <linearGradient id="priceAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.02" />
          </linearGradient>
        </defs>

        {yTicks.map((tick, idx) => {
          const y = yFor(tick);
          return (
            <g key={idx}>
              <line x1={padLeft} y1={y} x2={width - padRight} y2={y} className="chart-grid" />
              <text x={padLeft - 8} y={y + 4} textAnchor="end" className="chart-axis-text">
                ${tick.toFixed(2)}
              </text>
            </g>
          );
        })}

        {avgY !== null && (
          <g>
            <line
              x1={padLeft}
              y1={avgY}
              x2={width - padRight}
              y2={avgY}
              className="chart-avg-line"
            />
            <text x={width - padRight} y={avgY - 6} textAnchor="end" className="chart-avg-label">
              Avg ${avg!.toFixed(2)}
            </text>
          </g>
        )}

        <path d={areaPath} fill="url(#priceAreaGrad)" />
        <path d={linePath} fill="none" className="chart-line" />

        {points.map((p, i) => {
          const cx = xFor(i);
          const cy = yFor(p.price as number);
          const isLow = detail.item.all_time_low !== null && (p.price as number) <= detail.item.all_time_low + 0.001;
          return (
            <g
              key={p.id}
              onMouseEnter={() => setHoveredIdx(i)}
              onMouseLeave={() => setHoveredIdx(null)}
              style={{ cursor: "pointer" }}
            >
              <circle
                cx={cx}
                cy={cy}
                r={hoveredIdx === i ? 6.5 : 4.5}
                className={isLow ? "chart-dot chart-dot-low" : "chart-dot"}
              />
              {(points.length <= 8 || i === 0 || i === points.length - 1 || i % Math.ceil(points.length / 6) === 0) && (
                <text x={cx} y={height - 10} textAnchor="middle" className="chart-axis-text">
                  {fmtShortDate(p.captured_at)}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {hovered && (
        <div className="chart-tooltip">
          <strong>{fmtShortDate(hovered.captured_at)}</strong>: {fmtMoney(hovered.price)}
          {hovered.regular_price ? ` (Reg. ${fmtMoney(hovered.regular_price)})` : ""}
          {hovered.discount_percent ? ` · ${hovered.discount_percent.toFixed(0)}% off` : ""}
        </div>
      )}
    </div>
  );
}
