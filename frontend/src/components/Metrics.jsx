export function TrendSparkline({ values = [], color = "var(--ui-accent)", className = "" }) {
  const pts = (Array.isArray(values) ? values : []).filter((v) => Number.isFinite(v));
  const W = 100, H = 100, pad = 10;
  let line;
  if (pts.length >= 2) {
    const min = Math.min(...pts), max = Math.max(...pts);
    const flat = max === min;
    const range = flat ? 1 : max - min;
    const stepX = W / (pts.length - 1);
    const xy = pts.map((v, i) => {
      const x = i * stepX;
      const y = flat ? H / 2 : pad + (H - 2 * pad) * (1 - (v - min) / range);
      return `${x.toFixed(2)} ${y.toFixed(2)}`;
    });
    line = "M" + xy.join(" L");
  } else {
    const y = (H / 2).toFixed(2);
    line = `M0 ${y} L${W} ${y}`;
  }
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={className} aria-hidden="true">
      <path d={line} fill="none" stroke={color} strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

// Факт в герое: иконка + подпись сверху, крупное значение снизу (с опц. суффиксом).
export function HeroStat({ icon: Icon, label, value, sub, tone = "text-white" }) {
  return (
    <div className="min-w-0 px-4 first:pl-0 lg:px-5">
      <div className="flex items-center gap-1.5 text-slate-400">
        {Icon && <Icon size={14} className="shrink-0" />}
        <span className="truncate text-[11px] font-semibold uppercase tracking-wide">{label}</span>
      </div>
      <p className={`mt-1.5 truncate text-lg font-semibold tabular-nums ${tone}`}>
        {value}
        {sub != null && <span className="ml-1.5 text-xs font-semibold text-slate-500">{sub}</span>}
      </p>
    </div>
  );
}
