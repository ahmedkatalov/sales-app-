import { Bar, BarChart, CartesianGrid, Cell, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ArrowDownLeft, ArrowUpRight, Banknote, Building2, ChevronRight, Info, Landmark, Wallet } from "lucide-react";
import { Link } from "react-router-dom";
import ReportShareBar from "./ReportShareBar";
import { formatMoney } from "../utils/format";
import { FINANCE_FIELDS, FINANCE_OPENING_FIELDS, FINANCE_POSITION_NOTE, FINANCE_SECTIONS, financeBridge, financeDate, financeNumber, financePercent, financeWaterfall } from "../utils/finance";

const rub = (value) => `${formatMoney(financeNumber(value))} ₽`;
const compact = (value) => Math.abs(value) >= 1e6 ? `${financePercent(value / 1e6)}\u00a0млн` : Math.abs(value) >= 1000 ? `${financePercent(value / 1000)}\u00a0тыс.` : formatMoney(value);
function MoneyTick({ x, y, payload }) {
  return <text x={x} y={y} textAnchor="end" dy={3} fill="var(--text-muted)" fontSize="11">{compact(payload.value)}</text>;
}
// Для узкого графика длинные подписи заменяются номерами тех же строк в расшифровке.
function WaterfallTick({ x, y, payload, index }) {
  return <text x={x} y={y} dy={9} fill="var(--text-muted)" fontSize="11" textAnchor="middle">
    <tspan className="fin-axis-label">{payload.value}</tspan>
    <tspan className="fin-axis-index">{index + 1}</tspan>
  </text>;
}
function FinanceTooltip({ active, payload }) {
  const row = payload?.[0]?.payload;
  if (!active || !row) return null;
  return <div className="fin-tooltip"><strong>{row.title || row.label}</strong><b className={row.amount < 0 ? "fin-negative" : ""}>{rub(row.amount)}</b><p>{row.detail}</p></div>;
}

export function FinanceWaterfall({ pnl: p }) {
  const colors = { revenue: "var(--report-main)", cogs: "var(--report-expense)", grossProfit: "var(--report-neutral)", expenses: "var(--report-expense)", netProfit: "var(--report-secondary)" };
  const rows = financeWaterfall(p).map((row) => ({
    ...row,
    color: (row.key === "grossProfit" || row.key === "netProfit") && row.amount < 0 ? "var(--color-rose-400)" : colors[row.key],
  }));
  return <section className="fin-panel fin-waterfall" aria-labelledby="finance-waterfall-title"><div className="fin-section-heading"><h2 id="finance-waterfall-title">Расчёт прибыли</h2></div><div className="fin-chart" role="group" aria-label="Выручка, вычитание себестоимости, валовая прибыль, вычитание расходов и чистая прибыль"><ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={{ width: 640, height: 290 }}><BarChart data={rows} margin={{ top: 18, right: 12, bottom: 0, left: 2 }} accessibilityLayer><CartesianGrid vertical={false} strokeDasharray="3 5" stroke="var(--ui-rule, var(--border))" /><XAxis dataKey="label" tick={<WaterfallTick />} tickLine={false} axisLine={false} tickMargin={12} interval={0} /><YAxis width={61} tick={<MoneyTick />} axisLine={false} tickLine={false} /><ReferenceLine y={0} stroke="var(--text-muted)" strokeOpacity={.6} /><Tooltip isAnimationActive={false} content={<FinanceTooltip />} cursor={{ fill: "var(--brand-soft)" }} /><Bar radius={[4, 4, 0, 0]} dataKey="range" maxBarSize={76} isAnimationActive={false}>{rows.map((row) => <Cell key={row.key} fill={row.color} />)}</Bar></BarChart></ResponsiveContainer></div><div className="fin-waterfall-values">{rows.map((row,index) => <div key={row.key}><span><span className="fin-axis-index">{index+1}.</span><i style={{ background: row.color }} />{row.label}</span><strong className={row.amount < 0 ? "fin-negative" : ""}>{rub(row.amount)}</strong></div>)}</div><p className="fin-note">Продажи в долг входят в выручку. Движение наличных показано отдельно.</p></section>;
}

export function FinanceSplit({ title, rows, note }) {
  const positive = rows.reduce((sum, row) => sum + Math.max(0, financeNumber(row.value)), 0);
  const signed = rows.some((row) => row.value < 0);
  return (
    <section className="fin-panel fin-split">
      <div className="fin-section-heading"><h2>{title}</h2><Wallet size={19} /></div>
      <ReportShareBar rows={rows} label={title} />
      <dl className="fin-split-legend">
        {rows.map((row) => (
          <div key={row.key}>
            <dt><i style={{ backgroundColor: row.color }} aria-hidden="true" /><span>{row.label}{row.note && <small>{row.note}</small>}</span></dt>
            <dd className={row.value < 0 ? "fin-negative" : undefined}>
              {rub(row.value)}
              <small>{positive && row.value >= 0 ? `${financePercent(row.value / positive * 100)}%` : "—"}</small>
            </dd>
          </div>
        ))}
      </dl>
      {signed && <p className="fin-note">Полоса показывает доли положительных сумм.</p>}
      {note && <p className="fin-note">{note}</p>}
    </section>
  );
}

export function FinanceCash({ report }) {
  const c = report.cash, p = report.pnl, rows = financeBridge(report).filter((row) => row.amount !== 0);
  const incoming = financeNumber(c.inSales) + financeNumber(c.inOwner) + financeNumber(c.inDebt) + financeNumber(c.inManual);
  const outgoing = financeNumber(c.outExpenses) + financeNumber(c.outReimburse) + financeNumber(c.outWithdraw) + financeNumber(c.outManual) + financeNumber(c.outPurchases);
  const max = Math.max(1, incoming, outgoing);
  return <div className="fin-cash-grid"><section className="fin-panel" aria-label="Движение наличных"><div className="fin-section-heading"><div><h2>Приходы и выплаты</h2></div><Banknote size={21} /></div><div className="fin-cash-total"><span>Чистое движение наличных</span><strong className={c.net < 0 ? "fin-negative" : "fin-positive"}>{rub(c.net)}</strong></div><div className="fin-cash-flow">{[{ label: "Пришло в кассу", amount: incoming, Icon: ArrowDownLeft, positive: true }, { label: "Выплачено из кассы", amount: outgoing, Icon: ArrowUpRight }].map(({ label, amount, Icon, positive }) => <div key={label}><span><Icon size={17} />{label}<b>{rub(amount)}</b></span><div><i style={{ width: `${Math.abs(amount) / max * 100}%`, background: positive ? "var(--report-secondary)" : "var(--report-expense)" }} /></div></div>)}</div><dl className="fin-cash-list">{FINANCE_FIELDS.cash.filter(([key]) => key !== "net").map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{key.startsWith("out") ? "− " : "+ "}{rub(c[key])}</dd></div>)}</dl><footer className="fin-total-row"><span>Расчётный остаток кассы<small>С учётом стартового остатка и прежних периодов</small></span><strong>{rub(report.position.cashNow)}</strong></footer></section><section className="fin-panel fin-bridge" aria-label="Связь прибыли с наличными"><div className="fin-section-heading"><div><h2>Сверка прибыли с кассой</h2></div></div><div className="fin-bridge-anchor"><span>Чистая прибыль</span><strong className={p.netProfit < 0 ? "fin-negative" : ""}>{rub(p.netProfit)}</strong></div><div className="fin-bridge-rows">{rows.length ? rows.map((row) => <div key={row.key}><span><strong>{row.label}</strong><small>{row.note}</small></span><b className={row.amount < 0 ? "fin-negative" : "fin-positive"}>{row.amount > 0 ? "+ " : "− "}{rub(Math.abs(row.amount))}</b></div>) : <p className="fin-note">Корректировок между прибылью и движением наличных нет.</p>}</div><div className="fin-bridge-anchor"><span>Движение наличных</span><strong className={c.net < 0 ? "fin-negative" : "fin-positive"}>{rub(c.net)}</strong></div></section></div>;
}

export function FinancePosition({ position: p }) {
  const assetFields = [["cashNow", "Наличные", "Накопительно до конца периода"], ["bank", "Банк", "Стартовый остаток + переводы за продажи и долги − оплаты с карты"], ["inventory", "Склад", "Текущий остаток по себестоимости"], ["receivables", "Долги клиентов", "Текущие долги из раздела «Долги»"]];
  const debtFields = [["payables", "Поставщикам", "Из стартовых балансов"], ["owedToOwner", "Владельцу", "Стартовый долг, личные расходы, вклады и возвраты"]];
  const rows = [...assetFields.map(([key, label, detail]) => ({ key, label, title: label, detail, amount: financeNumber(p[key]), color: p[key] < 0 ? "var(--color-rose-400)" : "var(--report-main)" })), ...debtFields.map(([key, label, detail]) => ({ key, label, title: `Долг ${label.toLowerCase()}`, detail: `${detail}. На графике — вклад обязательства в чистую позицию.`, amount: -financeNumber(p[key]), color: p[key] < 0 ? "var(--report-main)" : "var(--report-expense)" }))];
  const assets = assetFields.reduce((sum, [key]) => sum + financeNumber(p[key]), 0), liabilities = debtFields.reduce((sum, [key]) => sum + financeNumber(p[key]), 0);
  return <div className="fin-position-grid"><section className="fin-panel"><div className="fin-section-heading"><div><h2>Расчётная чистая позиция</h2><p>Учётные активы минус обязательства.</p></div><Landmark size={21} /></div><strong className={`fin-position-value ${p.netPosition < 0 ? "fin-negative" : "fin-positive"}`}>{rub(p.netPosition)}</strong><div className="fin-position-equation"><span>Активы<strong>{rub(assets)}</strong></span><b>−</b><span>Обязательства<strong>{rub(liabilities)}</strong></span></div><div className="fin-position-chart" role="group" aria-label="Вклад активов и обязательств в расчётную позицию. Отрицательные остатки сохранены."><ResponsiveContainer width="100%" height="100%" minWidth={0} initialDimension={{ width: 600, height: 260 }}><BarChart data={rows} layout="vertical" margin={{ top: 0, right: 12, bottom: 0, left: 0 }} accessibilityLayer><CartesianGrid horizontal={false} strokeDasharray="3 5" stroke="var(--ui-rule, var(--border))" /><XAxis type="number" tickFormatter={compact} tick={{ fill: "var(--text-muted)", fontSize: 11 }} axisLine={false} tickLine={false} /><YAxis type="category" dataKey="label" width={100} tick={{ fill: "var(--text-muted)", fontSize: 11 }} axisLine={false} tickLine={false} /><ReferenceLine x={0} stroke="var(--text-muted)" /><Tooltip isAnimationActive={false} content={<FinanceTooltip />} cursor={{ fill: "var(--brand-soft)" }} /><Bar radius={3} dataKey="amount" maxBarSize={22} isAnimationActive={false}>{rows.map((row) => <Cell key={row.key} fill={row.color} />)}</Bar></BarChart></ResponsiveContainer></div><p className="fin-note">График показывает вклад каждой суммы в позицию; обязательства направлены в минус. Это учётный показатель, а не оценка рыночной стоимости бизнеса.</p></section><section className="fin-panel fin-position-details"><div className="fin-section-heading"><div><h2>Активы и обязательства</h2></div><Building2 size={20} /></div>{[["Активы", assetFields], ["Обязательства", debtFields]].map(([label, fields]) => <div key={label}><h3>{label}</h3><dl>{fields.map(([key, name, note]) => <div key={key}><dt>{name}<small>{note}</small></dt><dd className={p[key] < 0 ? "fin-negative" : ""}>{rub(p[key])}</dd></div>)}</dl></div>)}<p className="fin-position-note"><Info size={15} /><span>{FINANCE_POSITION_NOTE}</span></p></section></div>;
}

export function FinanceOpening({ opening, blocked, onEdit }) {
  return <section className="fin-panel fin-opening" aria-label="Стартовые балансы"><div className="fin-section-heading"><div><h2>Стартовые балансы</h2><p>{opening.isSet ? opening.asOfDate ? `На начало дня · ${financeDate(opening.asOfDate)}` : "Баланс задан без даты" : "Ещё не заданы"}</p></div><button type="button" className="fin-button" onClick={onEdit} disabled={blocked}>{opening.isSet ? "Изменить" : "Задать балансы"}<ChevronRight size={15} /></button></div>{opening.isSet ? <dl className="fin-opening-values">{FINANCE_OPENING_FIELDS.map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{rub(opening[key])}</dd></div>)}</dl> : <p className="fin-note">Укажите остатки на начало учёта, если начали работать с приложением не с нуля.</p>}<p className="fin-note">Стартовые суммы задают основу расчёта остатков. Они не являются операциями периода.</p></section>;
}

export function FinanceLedger({ report }) {
  return <div className="fin-ledger-grid">{Object.entries(FINANCE_FIELDS).map(([section, fields]) => <section className="fin-panel" key={section}><h2>{FINANCE_SECTIONS[section]}</h2><dl className="fin-ledger">{fields.map(([key, label]) => <div key={key} className={["revenue", "grossProfit", "netProfit", "total", "net", "netPosition"].includes(key) ? "is-total" : ""}><dt>{label}</dt><dd className={report[section][key] < 0 ? "fin-negative" : ""}>{rub(report[section][key])}</dd></div>)}</dl>{section === "position" && <p className="fin-note">{FINANCE_POSITION_NOTE}</p>}</section>)}</div>;
}

export function FinanceOwner({ report }) {
  const p = report.pnl, c = report.cash;
  return <section className="fin-panel fin-owner"><div className="fin-section-heading"><div><h2>Личные деньги и изъятия</h2></div><Link to="/expenses" className="fin-text-link">К операциям<ChevronRight size={14} /></Link></div><dl>{[["Оплатил лично", financeNumber(p.expenseOwner) + financeNumber(report.purchases.owner)], ["Внёс в кассу", c.inOwner], ["Вернули вложения", c.outReimburse], ["Изъял прибыль", c.outWithdraw]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{rub(value)}</dd></div>)}</dl><footer>Расчётный долг перед владельцем <strong>{rub(report.position.owedToOwner)}</strong></footer></section>;
}
