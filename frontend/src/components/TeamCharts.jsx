import { useState } from 'react';
import { Bar, BarChart, CartesianGrid, Cell, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ArrowLeftRight, Banknote, CalendarDays, Clock3, CreditCard, TrendingUp } from 'lucide-react';
import { formatMoney } from '../utils/format';
import ReportShareBar from './ReportShareBar';
import { teamChartNumber, teamPayments, teamPercent, teamQuantity } from '../utils/team';

const METRICS = { revenue: { label: 'Выручка', unit: '₽' }, orders: { label: 'Чеки', unit: '' }, aov: { label: 'Средний чек', unit: '₽' } };
function TeamTooltip({ active, payload, label, unit = '₽' }) {
  if (!active || !payload?.length) return null;
  const row = payload[0];
  return <div className="tm-tooltip"><strong>{row.payload?.tooltipLabel || label}</strong><p>{row.name}<b>{row.value == null ? '—' : formatMoney(row.value)} {unit}</b></p></div>;
}
export function TeamTrend({ series }) {
  const [metric, setMetric] = useState('revenue');
  const m = METRICS[metric];
  return <section className="tm-panel tm-trend"><header className="tm-section-heading"><div><h2>Динамика продаж</h2><p>{series.label} · по рабочей дате точки</p></div><TrendingUp size={20} /></header><div className="tm-choices" role="group" aria-label="Показатель динамики">{Object.entries(METRICS).map(([key, v]) => <button type="button" key={key} aria-pressed={metric === key} onClick={() => setMetric(key)}>{v.label}</button>)}</div><div className="tm-trend-chart" role="group" aria-label={`Динамика: ${m.label}`}><ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={{ width: 600, height: 280 }}><LineChart data={series.rows} margin={{ top: 15, right: 10, bottom: 3, left: 0 }} accessibilityLayer><CartesianGrid vertical={false} strokeDasharray="3 5" stroke="var(--ui-rule, var(--border))" /><XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: 'var(--text-muted)', fontSize: 11 }} minTickGap={28} tickMargin={12} /><YAxis width={48} tickFormatter={teamChartNumber} tick={{ fill: 'var(--text-muted)', fontSize: 11 }} axisLine={false} tickLine={false} allowDecimals={metric !== 'orders'} /><Tooltip isAnimationActive={false} content={<TeamTooltip unit={m.unit} />} cursor={{ stroke: 'var(--report-main)', strokeDasharray: '4 4' }} /><ReferenceLine y={0} stroke="var(--ui-rule, var(--border))" /><Line type="monotoneX" strokeLinecap="round" strokeLinejoin="round" dataKey={metric} name={m.label} stroke="var(--report-main)" strokeWidth={2.5} dot={series.rows.length === 1 ? { r: 4, fill: "var(--report-main)", stroke: "none" } : false} activeDot={{ r: 5, fill: "var(--report-main)", stroke: "none" }} isAnimationActive={false} connectNulls={false} /></LineChart></ResponsiveContainer></div><footer className="tm-chart-footer"><span><i />{m.label}{m.unit && `, ${m.unit}`}</span><small>{metric === 'aov' ? 'В дни без чеков средний чек не рассчитывается' : 'Дни без продаж учтены в выбранном периоде'}</small></footer><details className="tm-chart-data"><summary>Данные графика</summary><div className="tm-data-scroll"><table><caption className="sr-only">Продажи команды по периодам</caption><thead><tr><th>Период</th><th>Выручка, ₽</th><th>Чеки</th><th>Средний чек, ₽</th></tr></thead><tbody>{series.rows.map(r => <tr key={r.key}><th scope="row">{r.label}</th><td>{formatMoney(r.revenue)}</td><td>{r.orders}</td><td>{r.aov == null ? '—' : formatMoney(r.aov)}</td></tr>)}</tbody></table></div></details></section>;
}
export function TeamPayments({ totals }) {
  const palette = {
    cash: 'var(--report-main)',
    transfer: 'var(--report-secondary)',
    debt: 'var(--report-expense)',
    other: 'var(--report-neutral)',
  };
  const icons = { cash: Banknote, transfer: ArrowLeftRight, debt: Clock3, other: CreditCard };
  const rows = teamPayments(totals).map((row) => ({ ...row, color: palette[row.key] }));
  const signed = rows.some((row) => row.value < 0);

  return (
    <section className="tm-panel tm-payments">
      <header className="tm-section-heading"><h2>Способы оплаты</h2><CreditCard size={20} /></header>
      <div className="report-payment-total">
        <span>Выручка</span>
        <strong>{formatMoney(totals.revenue)}<small>₽</small></strong>
      </div>
      <ReportShareBar rows={rows} label="Распределение положительных сумм по способам оплаты" />
      <dl className="tm-payment-list">
        {rows.map((row) => {
          const Icon = icons[row.key];
          return (
            <div key={row.key}>
              <dt><Icon size={16} style={{ color: row.color }} />{row.label}</dt>
              <dd className={row.value < 0 ? 'tm-negative' : undefined}>
                {formatMoney(row.value)} ₽
                {!signed && totals.revenue > 0 && <small>{teamPercent(row.value / totals.revenue * 100)}%</small>}
              </dd>
            </div>
          );
        })}
      </dl>
      {signed && <p className="tm-note">Полоса показывает доли положительных сумм.</p>}
      <div className="tm-discount">
        <span>Скидки за период<strong>{formatMoney(totals.discounts)} ₽</strong></span>
      </div>
    </section>
  );
}
export function TeamRhythmChart({ type, rows }) {
  const [metric, setMetric] = useState('revenue');
  const hours = type === 'hour', selected = hours ? metric : 'revenue';
  const peak = rows.reduce((best, row) => row[selected] > (best?.[selected] ?? 0) ? row : best, null);
  return <section className="tm-panel"><header className="tm-section-heading"><div><h2>{hours ? 'По часам' : 'По дням недели'}</h2><p>{hours ? 'Местное время · за весь период' : 'Суммарная выручка, не среднее за день'}</p></div>{hours ? <Clock3 size={20} /> : <CalendarDays size={20} />}</header>{hours && <div className="tm-choices" role="group" aria-label="Показатель по часам">{['revenue', 'orders'].map(key => <button type="button" key={key} aria-pressed={metric === key} onClick={() => setMetric(key)}>{METRICS[key].label}</button>)}</div>}<div className="tm-rhythm-highlight"><strong>{peak?.label || '—'}</strong><span>{peak ? `${selected === 'orders' ? teamQuantity(peak.orders) + ' чеков' : formatMoney(peak.revenue) + ' ₽'} · максимум за период` : 'Нет положительных значений'}</span></div><div className="tm-rhythm-chart" role="group" aria-label={hours ? 'Продажи по часам' : 'Выручка по дням недели'}><ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={{ width: 500, height: 220 }}><BarChart data={rows} margin={{ top: 10, right: 4, left: 0, bottom: 2 }} accessibilityLayer><CartesianGrid vertical={false} strokeDasharray="3 5" stroke="var(--ui-rule, var(--border))" /><XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: 'var(--text-muted)', fontSize: 11 }} interval={hours ? 3 : 0} tickMargin={12} /><YAxis width={48} axisLine={false} tickLine={false} tick={{ fill: 'var(--text-muted)', fontSize: 11 }} tickFormatter={teamChartNumber} allowDecimals={selected !== 'orders'} /><Tooltip isAnimationActive={false} content={<TeamTooltip unit={selected === 'orders' ? '' : '₽'} />} cursor={{ fill: 'var(--brand-soft)' }} /><ReferenceLine y={0} stroke="var(--ui-rule, var(--border))" /><Bar radius={[4, 4, 0, 0]} dataKey={selected} name={METRICS[selected].label} maxBarSize={hours ? 18 : 34} isAnimationActive={false}>{rows.map(r => <Cell key={r.label} fill={r[selected] < 0 ? 'var(--color-rose-400)' : peak?.label === r.label ? 'var(--report-secondary)' : 'var(--report-main)'} />)}</Bar></BarChart></ResponsiveContainer></div><details className="tm-chart-data"><summary>Точные значения</summary><dl className="tm-rhythm-values">{rows.map(r => <div key={r.label}><dt>{r.label}</dt><dd>{formatMoney(r.revenue)} ₽{hours && <small>{teamQuantity(r.orders)} чеков</small>}</dd></div>)}</dl></details></section>;
}
