import "../components/ReportUI.css";
import "./HomePage.css";
import { useEffect, useMemo, useState } from "react";
import { NavLink } from "react-router-dom";
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  CalendarDays,
  LayoutDashboard,
  Boxes,
  Clock3,
  FileText,
  Package,
  ShoppingCart,
  Landmark,
  TrendingDown,
  TrendingUp,
  Wallet,
} from "lucide-react";
import { get } from "../api";
import WorkspaceHeading from "../components/WorkspaceHeading";
import ReportShareBar from "../components/ReportShareBar";
import { formatMoney, businessISO } from "../utils/format";

// ── helpers (module-level: new Date() здесь безопасен для react-hooks/purity) ──
const num = (v) => Number(v || 0);

const localISO = (d) =>
  new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);

const monthBounds = () => {
  const d = new Date();
  return [localISO(new Date(d.getFullYear(), d.getMonth(), 1)), localISO(new Date(d.getFullYear(), d.getMonth() + 1, 0))];
};

const pct = (part, whole) => (num(whole) > 0 ? (num(part) / num(whole)) * 100 : 0);
const roundPct = (part, whole) => Math.round(pct(part, whole));

function RevenueChange({ percent }) {
  const up = percent >= 0;
  const Icon = up ? TrendingUp : TrendingDown;
  const text = `${up ? "+" : "−"}${Math.abs(Math.round(percent))}%`;
  return (
    <span className="home-revenue-change">
      <Icon size={15} aria-hidden="true" />
      <b>{text}</b> к прошлому дню
    </span>
  );
}

function Money({ value }) {
  return <>{formatMoney(value)} <small>₽</small></>;
}

function PaymentSplit({ cash, transfer }) {
  const payments = [
    { key: "cash", label: "Наличные", value: cash, color: "var(--report-main)" },
    { key: "transfer", label: "Переводы", value: transfer, color: "var(--report-secondary)" },
  ];
  return (
    <div className="home-payment">
      <ReportShareBar rows={payments} label="Распределение оплат за сегодня" />
      <dl>
        {payments.map(({ key, label, value, color }) => (
          <div key={key}><dt><i style={{ backgroundColor: color }} aria-hidden="true" />{label}</dt><dd><Money value={value} /></dd></div>
        ))}
      </dl>
    </div>
  );
}

function WeekRevenue({ days, total, average }) {
  const [selectedDate, setSelectedDate] = useState(null);
  const selected = days.find(day => day.date === selectedDate);
  const min = Math.min(0, ...days.map(day => day.revenue));
  const max = Math.max(1, ...days.map(day => day.revenue));
  const range = max - min;
  const position = value => (value - min) * 100 / range;

  return (
    <section className="home-panel home-week" aria-labelledby="home-week-title">
      <header className="home-panel-heading">
        <div><h2 id="home-week-title">Выручка за 7 дней</h2><strong className="home-week-total"><Money value={total} /></strong></div>
        <NavLink className="home-panel-link" to="/sales-analytics" aria-label="Открыть аналитику продаж" title="Аналитика продаж"><ArrowRight size={19} /></NavLink>
      </header>
      <div className="home-chart" role="group" aria-label="Выручка по дням">
        {days.map(day => (
          <button type="button" key={day.date} aria-pressed={selectedDate === day.date} className={day.isToday ? 'is-today' : undefined}
            aria-label={`${day.displayDate}: ${formatMoney(day.revenue)} ₽`} title={`${day.displayDate}: ${formatMoney(day.revenue)} ₽`}
            onClick={() => setSelectedDate(current => current === day.date ? null : day.date)}>
            <span className="home-chart-value" aria-hidden="true">{formatMoney(day.revenue)}</span>
            <span className="home-chart-track" aria-hidden="true">
              <span className="home-chart-zero" style={{ bottom: `${position(0)}%` }} />
              <span className="home-chart-fill" style={{
                bottom: `${position(Math.min(0, day.revenue))}%`,
                height: `${Math.abs(day.revenue) * 100 / range}%`,
              }} />
            </span>
            <span className="home-chart-day" aria-hidden="true">{day.label}</span>
          </button>
        ))}
      </div>
      <p className="home-chart-caption" aria-live="polite">
        {selected ? <>{selected.displayDate} <strong><Money value={selected.revenue} /></strong></> : <>В среднем <strong><Money value={average} /></strong> в день</>}
      </p>
    </section>
  );
}

export default function HomePage() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [showOnboarding, setShowOnboarding] = useState(false);

  const todayLabel = useMemo(
    () => new Date(`${businessISO()}T12:00:00`).toLocaleDateString("ru-RU", { weekday: "long", day: "numeric", month: "long" }),
    []
  );

  const load = async () => {
    setLoading(true);
    setError("");
    const today = businessISO(); // рабочий день точки (учёт ночной работы)
    const [mStart, mEnd] = monthBounds();

    // Границы прошлого месяца + окно 7 дней — считаем из рабочей даты (не в теле рендера).
    const [yy, mm, dd] = String(today).split("-").map(Number);
    const pmStart = localISO(new Date(yy, mm - 2, 1));
    const pmEnd = localISO(new Date(yy, mm - 1, 0));
    const daysInMonth = new Date(yy, mm, 0).getDate();
    const dayOfMonth = dd;
    const weekDates = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(yy, mm - 1, dd - i);
      weekDates.push({ iso: localISO(d), label: d.toLocaleDateString("ru-RU", { weekday: "short" }) });
    }

    const [todayS, monthS, lastMonthS, daily, pend, debts, wh, opening] = await Promise.all([
      get(`/sales/stats?from=${today}&to=${today}`).catch(() => null),
      get(`/sales/stats?from=${mStart}&to=${mEnd}`).catch(() => null),
      get(`/sales/stats?from=${pmStart}&to=${pmEnd}`).catch(() => null),
      get(`/sales/daily?days=7`).catch(() => null),
      get(`/pending-sales`).catch(() => []),
      get(`/debts`).catch(() => []),
      get(`/warehouse/items`).catch(() => []),
      get(`/finance/opening`).catch(() => null),
    ]);

    try {
      const dismissed = localStorage.getItem("okvion_opening_onboarding_dismissed");
      setShowOnboarding(!dismissed && !!opening && opening.isSet === false);
    } catch { /* ignore */ }
    if (!todayS && !monthS) setError("Не удалось загрузить сводку. Попробуйте обновить.");

    const dailyMap = {};
    (Array.isArray(daily?.days) ? daily.days : []).forEach((d) => { dailyMap[d.date] = d; });
    const spark = weekDates.map((w) => ({
      date: w.iso,
      label: w.label,
      displayDate: new Date(`${w.iso}T12:00:00`).toLocaleDateString("ru-RU", { day: "numeric", month: "long" }),
      revenue: num(dailyMap[w.iso]?.revenue),
      isToday: w.iso === today,
    }));
    const weekTotal = spark.reduce((s, x) => s + num(x.revenue), 0);
    const yestRev = num(dailyMap[weekDates[5]?.iso]?.revenue);

    const pendingList = Array.isArray(pend) ? pend : [];
    const debtList = (Array.isArray(debts) ? debts : []).filter((d) => d.status !== "paid" && !d.paid && !d.isPaid && !d.is_paid);
    const lowStock = (Array.isArray(wh) ? wh : []).filter(
      (i) => num(i.minQuantity) > 0 && num(i.quantity) <= num(i.minQuantity) && !i.hidden && !i.deleted
    );
    const negStock = (Array.isArray(wh) ? wh : []).filter(
      (i) => num(i.quantity) < -0.000001 && !i.hidden && !i.deleted
    );

    const mRev = num(monthS?.totalRevenue);
    const forecast = dayOfMonth > 0 ? (mRev / dayOfMonth) * daysInMonth : mRev;

    setData({
      today: todayS || {},
      month: monthS || {},
      lastMonthRev: num(lastMonthS?.totalRevenue),
      spark,
      weekTotal,
      weekAvg: weekTotal / 7,
      yestRev,
      dayOfMonth,
      daysInMonth,
      forecast,
      pending: { count: pendingList.length, sum: pendingList.reduce((s, x) => s + num(x.total), 0) },
      debts: { count: debtList.length, sum: debtList.reduce((s, x) => s + num(x.amount), 0) },
      lowStock: { count: lowStock.length, items: lowStock.slice(0, 4) },
      negStock: { count: negStock.length, items: negStock.slice(0, 4) },
    });
    setLoading(false);
  };

  useEffect(() => {
    load();
  }, []);

  const t = data?.today || {};
  const m = data?.month || {};
  const topProducts = Array.isArray(m.topProducts) ? m.topProducts.slice(0, 5) : [];
  const maxTopRev = Math.max(1, ...topProducts.map((p) => num(p.revenue)));

  const todayRev = num(t.totalRevenue);
  const todayProfit = num(t.cleanProfit);
  const margin = todayRev > 0 ? pct(todayProfit, todayRev) : null;
  const avgCheck = num(t.salesCount) > 0 ? todayRev / num(t.salesCount) : null;
  const revDelta = data && data.yestRev > 0 ? ((todayRev - data.yestRev) / data.yestRev) * 100 : null;

  // темп месяца
  const mRev = num(m.totalRevenue);
  const mProfit = num(m.cleanProfit);
  const showForecast = data && data.dayOfMonth > 2;

  const health = [
    { key: "pending", to: "/pending-payments", icon: Clock3, label: "Ожидают оплаты",
      value: data?.pending?.count > 0 ? `${formatMoney(data.pending.sum)} ₽` : "0 ₽",
      level: data?.pending?.count > 0 ? "watch" : "ok" },
    { key: "debts", to: "/debts", icon: FileText, label: "Долги клиентов",
      value: data?.debts?.count > 0 ? `${formatMoney(data.debts.sum)} ₽` : "0 ₽",
      level: data?.debts?.count > 0 ? "act" : "ok" },
    { key: "neg", to: "/warehouse", icon: AlertTriangle, label: "Товары в минусе",
      value: `${data?.negStock?.count || 0}`,
      level: data?.negStock?.count > 0 ? "act" : "ok" },
    { key: "low", to: "/warehouse", icon: Package, label: "Низкий остаток",
      value: `${data?.lowStock?.count || 0}`,
      level: data?.lowStock?.count > 0 ? "watch" : "ok" },
  ];
  const attentionCount = health.filter(item => item.level !== "ok").length;
  const todayMetrics = [
    { label: "Чистая прибыль", value: <Money value={todayProfit} /> },
    { label: "Чеков", value: num(t.salesCount).toLocaleString("ru-RU") },
    { label: "Средний чек", value: avgCheck === null ? "—" : <Money value={avgCheck} /> },
  ];

  return (
    <div className="home-dashboard report-ui pb-nav">
      <WorkspaceHeading icon={LayoutDashboard} title="Обзор точки" context={<><CalendarDays size={14} /><span className="home-date">{todayLabel}</span></>}
        actions={<NavLink className="workspace-primary" to="/pos"><ShoppingCart size={18} />Новая продажа<ArrowRight size={16} /></NavLink>}
      />
      {showOnboarding && (
        <div className="home-notice">
          <Landmark size={18} /><p>Укажите стартовые остатки, чтобы отчёты учитывали деньги на момент начала работы.</p>
          <NavLink to="/finance?setup=1">Настроить</NavLink>
          <button type="button" onClick={() => {
            try { localStorage.setItem("okvion_opening_onboarding_dismissed", "1"); } catch { /* Storage unavailable */ }
            setShowOnboarding(false);
          }}>Позже</button>
        </div>
      )}
      {error && <div className="home-notice" role="alert"><p>{error}</p><button type="button" onClick={load}>Повторить</button></div>}
      {loading ? <div className="home-loading" role="status">Собираем показатели точки…</div> : data && (
        <>
          <section className="home-summary workspace-metrics" aria-label="Сводка за сегодня">
            <div data-emphasis>
              <span>Выручка сегодня</span><strong><Money value={todayRev} /></strong>
              {revDelta !== null && <RevenueChange percent={revDelta} />}
            </div>
            {todayMetrics.map(metric => <div key={metric.label}><span>{metric.label}</span><strong>{metric.value}</strong></div>)}
          </section>

          <div className="home-main-grid">
            <WeekRevenue days={data.spark} total={data.weekTotal} average={data.weekAvg} />
            <section className="home-panel home-operations" aria-labelledby="home-operations-title">
              <header className="home-panel-heading">
                <div><h2 id="home-operations-title">Контроль операций</h2><p>{attentionCount ? `Требуют внимания · ${attentionCount}` : "Всё в порядке"}</p></div>
              </header>
              <ul>
                {health.map(({ key, to, icon: Icon, label, value, level }) => (
                  <li key={key}><NavLink to={to} className={`home-alert home-alert-${level}`}>
                    <span className="home-alert-icon"><Icon size={17} /></span>
                    <span>{label}</span><strong>{value}</strong><ArrowRight size={15} />
                  </NavLink></li>
                ))}
              </ul>
            </section>
          </div>

          <div className="home-detail-grid">
            <section className="home-panel home-products-panel">
              <header className="home-panel-heading">
                <div><h2>Лидеры месяца</h2><p>По выручке</p></div>
                <NavLink className="home-panel-link" to="/sales-analytics" aria-label="Открыть отчёт по товарам"><ArrowRight size={19} /></NavLink>
              </header>
              {topProducts.length ? <ol className="home-products">
                {topProducts.map((product, index) => (
                  <li className="home-product" key={`${product.name}-${index}`}>
                    <span className="home-rank">{index + 1}</span>
                    <div className="home-product-name"><strong>{product.name}</strong><div className="home-product-track" aria-hidden="true"><span style={{ width: `${Math.max(0, pct(product.revenue, maxTopRev))}%` }} /></div></div>
                    <div className="home-product-value"><strong><Money value={product.revenue} /></strong><span>{num(product.qty)} шт.</span></div>
                  </li>
                ))}
              </ol> : <div className="home-empty"><Package size={28} /><p>Здесь появятся самые продаваемые товары</p><NavLink to="/pos">Перейти в кассу <ArrowRight size={15} /></NavLink></div>}
            </section>
            <section className="home-panel home-month">
              <header className="home-panel-heading"><h2>Итоги месяца</h2><NavLink className="home-panel-link" to="/analytics" aria-label="Открыть аналитику месяца"><ArrowRight size={19} /></NavLink></header>
              <dl>
                <div><dt>Выручка</dt><dd><Money value={mRev} /></dd></div>
                <div><dt>Чистая прибыль</dt><dd><Money value={mProfit} /></dd></div>
                <div><dt>Маржа</dt><dd>{mRev > 0 ? `${roundPct(mProfit, mRev)}%` : "—"}</dd></div>
                <div><dt>Средний чек</dt><dd>{num(m.salesCount) > 0 ? <Money value={mRev / num(m.salesCount)} /> : "—"}</dd></div>
                <div><dt>Скидки</dt><dd><Money value={num(m.totalDiscount)} /></dd></div>
              </dl>
              {showForecast && <p className="home-forecast">Прогноз выручки <strong><Money value={data.forecast} /></strong></p>}
            </section>
            <section className="home-panel home-day">
              <header className="home-panel-heading"><h2>Оплаты сегодня</h2><Wallet size={18} /></header>
              <PaymentSplit cash={num(t.cashTotal)} transfer={num(t.transferTotal)} />
              <p className="home-margin">Маржа сегодня <strong>{margin === null ? "—" : `${Math.round(margin)}%`}</strong></p>
            </section>
          </div>
          <nav className="home-tools" aria-label="Быстрые переходы">
            {[
              { to: "/expenses", icon: Wallet, label: "Расходы" },
              { to: "/work", icon: Boxes, label: "Товары" },
              { to: "/warehouse", icon: Package, label: "Склад" },
              { to: "/analytics", icon: BarChart3, label: "Аналитика" },
            ].map(({ to, icon: Icon, label }) => <NavLink to={to} key={to}><Icon size={18} /><span>{label}</span><ArrowRight size={15} /></NavLink>)}
          </nav>
        </>
      )}
    </div>
  );
}
