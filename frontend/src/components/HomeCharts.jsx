import { useState } from 'react';
import { NavLink } from 'react-router-dom';
import { ArrowUpRight, ArrowDownRight, ChartNoAxesCombined, ReceiptText, Wallet, Banknote, ScanLine } from 'lucide-react';
import { formatMoney } from '../utils/format';
import { salesPercent, shortSalesDate } from '../utils/sales';
import { roundMoney } from '../utils/checkout';

export function Money({ value }) {
  if (value == null) return "—";
  return <>{formatMoney(value)}<small> ₽</small></>;
}

function Comparison({ current, previous, count }) {
  const change = current != null && previous > 0 ? (current - previous) / previous * 100 : null;
  const Icon = change < 0 ? ArrowDownRight : ArrowUpRight;
  return <div className="home-comparison">
    {change != null && <span className={change > 0 ? "is-up" : change < 0 ? "is-down" : ""}>
      {change !== 0 && <Icon size={14} aria-hidden="true" />}
      {salesPercent(Math.abs(change))}%
    </span>}
    <span>Вчера {previous == null ? "—" : count ? formatMoney(previous) : <Money value={previous} />}</span>
  </div>;
}

export function TodayMetrics({ stats, previous }) {
  const rows = [
    ["Выручка сегодня", Wallet, stats.revenue, previous.revenue],
    ["Валовая прибыль", ChartNoAxesCombined, stats.profit, previous.profit],
    ["Чеков", ReceiptText, stats.count, previous.count, true],
    ["Средний чек", Banknote, stats.count ? stats.average : null, previous.count ? previous.revenue / previous.count : null],
  ];
  return <section className="home-summary" aria-label="Сводка за сегодня">
    {rows.map(([label, Icon, current, yesterday, count]) => (
      <article key={label} className="home-panel home-stat">
        <h2><Icon size={18} aria-hidden="true" />{label}</h2>
        <strong className={current < 0 ? "is-down" : ""}>{count ? formatMoney(current) : <Money value={current} />}</strong>
        <Comparison current={current} previous={yesterday} count={count} />
      </article>
    ))}
  </section>;
}

// Соединяем измерения без пиков выше или ниже фактических продаж.
function curve(points) {
  const slope = points.slice(1).map((p, i) => p.y - points[i].y);
  const tangent = i => {
    if (!i) return slope[0];
    if (i === slope.length) return slope[i - 1];
    const a = slope[i - 1], b = slope[i];
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  };
  return points.slice(1).reduce((path, p, i) => {
    const prev = points[i], dx = (p.x - prev.x) / 3;
    return path + ` C${prev.x + dx} ${prev.y + tangent(i) / 3} ${p.x - dx} ${p.y - tangent(i + 1) / 3} ${p.x} ${p.y}`;
  }, `M0 ${points[0].y}`);
}

function RevenuePlot({ days }) {
  const [selected, setSelected] = useState(null);
  const peak = Math.max(.01, ...days.map(day => day.revenue));
  const rawStep = Math.max(.01, peak * 1.05 / 4);
  const order = 10 ** Math.floor(Math.log10(rawStep));
  const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(n => n * order >= rawStep);
  const upper = Math.ceil(step * order * 100) * 4 / 100;
  const points = days.map((d, i) => ({ ...d, x: i * 100 / (days.length - 1), y: 100 - 100 * d.revenue / upper }));
  const current = points[selected ?? points.length - 1];
  const ticks = Array.from({ length: 7 }, (_, i) => points[Math.round((points.length - 1) * i / 6)]);
  const path = curve(points);
  const move = event => {
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    setSelected(Math.round(fraction * (days.length - 1)));
  };
  const keyDown = event => {
    const last = days.length - 1;
    const i = selected ?? last;
    const keys = { ArrowLeft: i - 1, ArrowDown: i - 1, ArrowRight: i + 1, ArrowUp: i + 1, Home: 0, End: last };
    if (event.key === 'Escape') setSelected(null);
    const next = keys[event.key];
    if (next == null) return;
    event.preventDefault();
    setSelected(Math.max(0, Math.min(last, next)));
  };
  return <div className="home-plot-wrap">
    <div className="home-plot" role="slider" tabIndex={0} aria-label="Выручка по дням" aria-valuemin={1}
      aria-valuemax={points.length} aria-valuenow={selected == null ? points.length : selected + 1}
      aria-valuetext={`${current.displayDate}, ${formatMoney(current.revenue)} ₽`}
      onPointerMove={move} onPointerDown={move} onPointerLeave={e => { if (e.pointerType === 'mouse') setSelected(null); }}
      onFocus={() => setSelected(i => i ?? points.length - 1)} onBlur={() => setSelected(null)} onKeyDown={keyDown}>
      {[0, 1, 2, 3, 4].map(i => {
        const amount = upper * (4 - i) / 4;
        return <span aria-hidden="true" key={i} className="home-grid-line" style={{ top: `${i * 25}%` }}>
          <span>{amount.toLocaleString("ru-RU", { notation: "compact", maximumFractionDigits: 2 }).replace(/\s*тыс\./, ' тыс.')}</span>
        </span>;
      })}
      <svg className="home-curve" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <path d={path} fill="none" stroke="currentColor" strokeWidth="2.7" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      </svg>
      <span className="home-plot-guide" style={{left:`${current.x}%`, top: `${current.y}%`}} aria-hidden="true" />
      {selected != null && <span className="home-plot-tip" aria-hidden="true" style={{ top: current.y < 42 ? "50%" : undefined, left: `clamp(4.5rem, ${current.x}%, 100% - 4.5rem)` }}>
        {current.displayDate}<b>{formatMoney(current.revenue)} ₽</b>
      </span>}
      {ticks.map(({ date, x }) => <span className="home-tick" key={date} style={{left:`${x}%`}} aria-hidden="true">{shortSalesDate(date).replace('.', '')}</span>)}
    </div>
  </div>;
}

export function RevenueHistory({ history }) {
  const [range, setRange] = useState(14);
  const days = history.slice(-range);
  const total = roundMoney(days.reduce((n, d) => n + d.revenue, 0));
  return <section className="home-panel home-history" aria-labelledby="home-history-title">
    <header className="home-panel-heading">
      <h2 id="home-history-title">Динамика выручки</h2>
      <div className="home-range" role="group" aria-label="Период графика выручки">
        {[7,14,30].map(n => <button key={n} type="button" aria-pressed={range === n} onClick={() => setRange(n)}>{n} дней</button>)}
      </div>
    </header>
    <div className="home-plot-stats"><strong><Money value={total}/></strong><span>В среднем {formatMoney(total / range)} ₽ в день</span></div>
    {days.some(day => day.count || day.revenue)
      ? <RevenuePlot key={range} days={days} />
      : <div className="home-empty"><ChartNoAxesCombined size={25} aria-hidden="true" />За этот период продаж не было</div>}
  </section>;
}

export function PaymentSplit({ stats }) {
  const rows = [
    ["Наличные", stats.cash, "var(--report-main)"],
    ["Переводы", stats.transfer, "var(--report-secondary)"],
    ["В долг", stats.debt, "var(--report-expense)"],
    ["Другие", stats.other, "var(--text-muted)"],
  ].filter(([, value], i) => i < 2 || value > 0);
  const total = rows.reduce((sum, [, value]) => sum + value, 0);
  const nonempty = rows.filter(([, value]) => value > 0);
  const parts = rows.map(([label, value, color], i) => ({
    label, value, color,
    percent: total ? 100 * value / total : 0,
    start: total ? rows.slice(0, i).reduce((n, [, v]) => n + v, 0) * 100 / total : 0
  }));
  return <section className="home-panel home-payment" aria-labelledby="home-payment-title">
    <header className="home-panel-heading">
      <h2 id="home-payment-title">Способы оплаты</h2>
      <NavLink className="home-panel-link" to="/sales-analytics" title="Открыть продажи" aria-label="Открыть продажи"><ArrowUpRight size={19}/></NavLink>
    </header>
    <div className="home-payment-content">
      <div className="home-donut">
        <svg viewBox="0 0 120 120" aria-hidden="true">
          <circle cx="60" cy="60" r="52" stroke="var(--surface-hover)" strokeWidth="12" fill="none" />
          {parts.map(({label, percent, start, color}) => {
            const gap = nonempty.length > 1 ? Math.min(percent * .25, .65) : 0;
            return percent > 0 && <circle key={label} cx="60" cy="60" r="52" pathLength="100" transform="rotate(-90 60 60)"
              fill="none" stroke={color} strokeWidth="12.2" strokeDasharray={`${percent-gap} ${100-percent+gap}`} strokeDashoffset={-start} />;
          })}
        </svg>
        <div><ScanLine size={17} aria-hidden="true" /><strong>{formatMoney(stats.count)}</strong><span>Чеков сегодня</span></div>
      </div>
      <dl>{parts.map(({label, value, percent, color}) => <div key={label}>
        <dt><i style={{ backgroundColor: color }} />{label}</dt>
        <dd><span>{total ? salesPercent(percent) + "%" : "—"}</span><b><Money value={value} /></b></dd>
      </div>)}</dl>
    </div>
  </section>;
}
