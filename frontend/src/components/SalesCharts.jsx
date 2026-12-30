import Select from "./Select";
import { useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, Cell, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ArrowLeftRight, Banknote, Clock3, CreditCard, FileText, Package, Trophy } from "lucide-react";
import { formatMoney } from "../utils/format";
import { salesNumber, salesPercent, salesQuantity } from "../utils/sales";

const metrics = { revenue: { label: "Выручка", unit: "₽" }, count: { label: "Чеки", unit: "" }, average: { label: "Средний чек", unit: "₽" } };
const chartNumber = (value) => Math.abs(value) >= 1000000 ? `${salesPercent(value / 1000000)}\u00a0млн` : Math.abs(value) >= 1000 ? `${salesPercent(value / 1000)}\u00a0тыс.` : formatMoney(value);

function SalesTooltip({ active, payload }) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return <div className="sls-chart-tooltip"><strong>{row.label}</strong><dl><div><dt>Выручка</dt><dd>{formatMoney(row.revenue)} ₽</dd></div><div><dt>Чеки</dt><dd>{row.count}</dd></div><div><dt>Средний чек</dt><dd>{row.count ? `${formatMoney(row.average)} ₽` : "—"}</dd></div></dl></div>;
}

export function SalesTrend({ series }) {
  const [metric, setMetric] = useState("revenue");
  const selected = metrics[metric];
  const peak = series.rows.reduce((best, row) =>
    row.count > 0 && row[metric] != null && (!best || row[metric] > best[metric]) ? row : best, null);
  return (
    <section className="sls-panel sls-trend" aria-label="График продаж">
      <div className="sls-section-heading"><h2>Динамика продаж</h2><span className="sls-chart-interval">{series.label}</span></div>
      <div className="sls-trend-top"><div className="sls-trend-peak" aria-live="polite">
          <span>{peak ? `Максимум · ${peak.label}` : "Нет продаж"}</span>
          <strong>{peak ? formatMoney(peak[metric]) : "—"}<small>{selected.unit}</small></strong>
        </div><div className="sls-segmented" role="group" aria-label="Показатель графика">{Object.entries(metrics).map(([key, item]) => <button type="button" key={key} aria-pressed={metric === key} onClick={() => setMetric(key)}>{item.label}</button>)}</div></div>
      <div className="sls-chart" role="group" aria-label={`${selected.label}: ${series.label.toLowerCase()}. Точные значения доступны в таблице под графиком.`}>
        <ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={{ width: 640, height: 280 }}>
          <LineChart data={series.rows} margin={{ top: 15, right: 8, bottom: 0, left: 0 }} accessibilityLayer>
            <CartesianGrid vertical={false} strokeDasharray="3 5" stroke="var(--ui-rule, var(--border))" />
            <XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: "var(--text-muted)", fontSize: 11 }} minTickGap={36} tickMargin={13} />
            <YAxis width={60} axisLine={false} tickLine={false} tick={{ fill: "var(--text-muted)", fontSize: 11 }} tickFormatter={chartNumber} allowDecimals={metric !== "count"} tickMargin={8} />
            <Tooltip isAnimationActive={false} content={<SalesTooltip />} cursor={{ stroke: "var(--report-main)", strokeWidth: 1, strokeDasharray: "4 4" }} />
            <Line type="monotoneX" strokeLinecap="round" strokeLinejoin="round" dataKey={metric} name={selected.label} stroke="var(--report-main)" strokeWidth={2.5} activeDot={{ r: 5, fill: "var(--report-main)", stroke: "none" }} dot={point => (
              point.payload === peak || series.rows.length === 1
                ? <circle key={point.index} cx={point.cx} cy={point.cy} r={4.5} fill="var(--report-main)" stroke="none" />
                : <g key={point.index} />
            )} isAnimationActive={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <div className="sls-chart-footer"><span><i />{selected.label}{selected.unit ? `, ${selected.unit}` : ""}</span><small>{metric === "average" ? "Для периодов без чеков средний чек не рассчитывается" : "По рабочей дате точки · дни без продаж учтены"}</small></div>
      <details className="sls-chart-data"><summary>Данные графика</summary><div className="sls-data-scroll"><table><caption className="sr-only">Продажи за выбранный период</caption><thead><tr><th>Период</th><th>Выручка, ₽</th><th>Чеки</th><th>Средний чек, ₽</th></tr></thead><tbody>{series.rows.map((row) => <tr key={row.key}><th scope="row">{row.label}</th><td>{formatMoney(row.revenue)}</td><td>{row.count}</td><td>{row.count ? formatMoney(row.average) : "—"}</td></tr>)}</tbody></table></div></details>
    </section>
  );
}

function PaymentRing({ parts, revenue }) {
  const values = parts.filter(row => row.value > 0);
  const total = values.reduce((sum, row) => sum + row.value, 0);
  const amount = formatMoney(revenue);
  return (
    <div className="sls-payment-ring">
      <svg viewBox="0 0 110 110" fill="none" strokeWidth="9" aria-hidden="true">
        <circle cx="55" cy="55" r="48" stroke="var(--surface-2)" />
        {values.map(({ key, value, color }, index) => {
          const start = values.slice(0, index).reduce((sum, row) => sum + row.value, 0) * 100 / total;
          const width = value * 100 / total;
          const gap = values.length > 1 ? Math.min(width * .08, .68) : 0;
          return <circle key={key} cx="55" cy="55" r="48" stroke={color} pathLength="100"
            transform="rotate(-90 55 55)" strokeDasharray={`${width - gap} 100`} strokeDashoffset={-start} />;
        })}
      </svg>
      <span>Выручка<strong style={{ fontSize: `clamp(.76rem, ${Math.min(14, 129 / (amount.length + 2))}cqi, 1.5rem)` }}>{amount} ₽</strong></span>
    </div>
  );
}

export function SalesPayments({ metrics: m }) {
  const parts = [
    { key: "cash", name: "Наличные", value: m.cash, Icon: Banknote, color: "var(--report-main)" },
    { key: "transfer", name: "Переводы", value: m.transfer, Icon: ArrowLeftRight, color: "var(--report-secondary)" },
    ...(m.debt > 0 ? [{ key: "debt", name: "В долг", value: m.debt, Icon: FileText, color: "var(--report-expense)" }] : []),
    ...(m.other > .005 ? [{ key: "other", name: "Другие", value: m.other, Icon: CreditCard, color: "var(--text-muted)" }] : []),
  ];
  return (
    <section className="sls-panel sls-payments" aria-label="Способы оплаты">
      <div className="sls-section-heading"><h2>Способы оплаты</h2><CreditCard size={19} /></div>
      <PaymentRing parts={parts} revenue={m.revenue} />
      <dl className="sls-payment-legend">
        {parts.map(({ key, name, value, Icon, color }) => (
          <div key={key}>
            <dt><Icon size={16} style={{ color }} /><span>{name}</span></dt>
            <dd>{formatMoney(value)} ₽<small>{m.revenue > 0 ? `${salesPercent(value / m.revenue * 100)}%` : "—"}</small></dd>
          </div>
        ))}
      </dl>
      {m.paid !== m.revenue && <p className="sls-paid">Получено при продаже <strong>{formatMoney(m.paid)} ₽</strong></p>}
      {m.debt > 0 && <p className="sls-note">Доли по выручке. Погашения долгов отражены в финансовом отчёте.</p>}
      <div className="sls-payment-discount"><span>Скидки<strong>{formatMoney(m.discount)} ₽</strong></span><small>{salesPercent(m.discountPercent)}% от суммы до скидок</small></div>
    </section>
  );
}

export function SalesHours({ rows }) {
  const best = rows.reduce((top, row) => row.count > (top?.count || 0) ? row : top, null);
  return (
    <section className="sls-panel sls-hours" aria-label="Продажи по часам">
      <div className="sls-section-heading"><h2>Продажи по часам</h2><Clock3 size={19} /></div>
      <div className="sls-hours-summary"><strong>{best?.label || "—"}</strong><span>{best ? `${best.count} чеков · самый загруженный час` : "Продажи с указанным временем появятся здесь"}</span></div>
      <div className="sls-hour-chart" role="group" aria-label="Количество чеков по часам за весь выбранный период">
        <ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={{ width: 440, height: 190 }}>
          <BarChart data={rows} margin={{ top: 12, right: 0, bottom: 0, left: 0 }} accessibilityLayer>
            <CartesianGrid vertical={false} strokeDasharray="3 5" stroke="var(--ui-rule, var(--border))"  />
            <XAxis dataKey="hour" axisLine={false} tickLine={false} tick={{ fill: "var(--text-muted)", fontSize: 11 }} interval={3} tickFormatter={(hour) => `${String(hour).padStart(2, "0")}`} tickMargin={10} />
            <YAxis width={33} tick={{ fill: "var(--text-muted)", fontSize: 11 }} axisLine={false} tickLine={false} allowDecimals={false} />
            <Tooltip isAnimationActive={false} content={<SalesTooltip />} cursor={{ fill: "var(--brand-soft)" }} />
            <Bar radius={[4, 4, 0, 0]} dataKey="count" maxBarSize={17} isAnimationActive={false}>
              {rows.map((row) => <Cell key={row.key} fill={row.key === best?.key ? "var(--report-main)" : "var(--report-secondary)"} />)}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
      <p className="sls-note">По местному времени точки.</p>
      <details className="sls-chart-data"><summary>Значения по часам</summary><div className="sls-hour-values">{rows.map((row) => <span key={row.key}>{row.label}<b>{row.count}</b></span>)}</div></details>
    </section>
  );
}

export function SalesProducts({ products, extras }) {
  const [sort, setSort] = useState("qty");
  const rows = useMemo(() => [...products].sort((a, b) => salesNumber(b[sort]) - salesNumber(a[sort])), [products, sort]);
  const max = Math.max(0, ...rows.map((row) => salesNumber(row[sort])));
  return (
    <section className="sls-panel sls-products" aria-label="Популярные товары">
      <div className="sls-section-heading"><div><h2>Популярные товары</h2></div><Trophy size={19} /></div>
      <div className="sls-products-toolbar"><p>До 10 лидеров по количеству</p><Select aria-label="Сортировка популярных товаров" value={sort} onChange={(event) => setSort(event.target.value)}><option value="qty">По количеству</option><option value="revenue">По сумме</option></Select></div>
      {rows.length ? <ol className="sls-product-list">{rows.map((product, index) => <li key={`${product.name}-${index}`}><span>{String(index + 1).padStart(2, "0")}</span><div><div><strong>{product.name}</strong><span>{salesQuantity(product.qty)} шт.<b>{formatMoney(salesNumber(product.revenue))} ₽</b></span></div><div className="sls-product-track"><i style={{ width: `${max ? Math.max(0, salesNumber(product[sort]) / max * 100) : 0}%` }} /></div></div></li>)}</ol> : <p className="sls-inline-empty"><Package size={20} />Нет данных по товарам</p>}
      <p className="sls-note">Выручка по товарам после скидок.</p>
      {extras.length > 0 && <details className="sls-extras"><summary>Дополнительные товары <span>{extras.length}</span></summary><div>{extras.map((item, index) => <p key={`${item.name}-${index}`}><span>{item.name}<small>{salesQuantity(item.qty)} шт.</small></span><strong>{formatMoney(salesNumber(item.revenue))} ₽</strong></p>)}</div></details>}
    </section>
  );
}
