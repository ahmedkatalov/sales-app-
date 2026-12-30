import "../components/ReportUI.css";
import "./HomePage.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { NavLink } from "react-router-dom";
import {
  AlertTriangle, ArrowRight, ArrowUpRight, BarChart3, CalendarDays, Boxes,
  Clock3, FileText, Package, ShoppingCart, Landmark, Wallet, RefreshCw, ChevronRight,
} from "lucide-react";
import { Money, PaymentSplit, RevenueHistory, TodayMetrics } from "../components/HomeCharts";
import { get } from "../api";
import { formatMoney, localISO } from "../utils/format";
import useBusinessDay from "../hooks/useBusinessDay";
import { salesMetrics, salesQuantity } from "../utils/sales";
import { enrichWarehouseItem, summarizeWarehouse } from "../utils/warehouse";

// ── helpers (module-level: new Date() здесь безопасен для react-hooks/purity) ──
const num = (v) => Number(v || 0);

const pct = (part, whole) => (num(whole) > 0 ? (num(part) / num(whole)) * 100 : 0);
const roundPct = (part, whole) => Math.round(pct(part, whole));

export default function HomePage() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [showOnboarding, setShowOnboarding] = useState(false);

  const seqRef = useRef(0);
  const day = useBusinessDay();

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError("");
    const today = day.today;
    const mStart = `${today.slice(0, 7)}-01`;
    const [yy, mm, dd] = today.split("-").map(Number);
    const daysInMonth = new Date(yy, mm, 0).getDate();
    const dayOfMonth = dd;
    const dates = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(yy, mm - 1, dd - i);
      dates.push(localISO(d));
    }

    const [todayS, monthS, daily, pend, customers, wh, opening] = await Promise.all([
      get(`/sales/stats?from=${today}&to=${today}`).catch(() => null),
      get(`/sales/stats?from=${mStart}&to=${today}`).catch(() => null),
      get(`/sales/daily?days=30`).catch(() => null),
      get(`/pending-sales`).catch(() => null),
      get(`/debt-customers`).catch(() => null),
      get(`/warehouse/items`).catch(() => null),
      get(`/finance/opening`).catch(() => null),
    ]);

    if (seq !== seqRef.current) return;
    if (!todayS || !monthS || !Array.isArray(daily?.days) || ![pend, customers, wh].every(Array.isArray)) {
      setError("Не все данные сводки загрузились. Повторите запрос.");
      setData(null);
      setLoading(false);
      return;
    }
    try {
      const dismissed = localStorage.getItem("okvion_opening_onboarding_dismissed");
      setShowOnboarding(!dismissed && !!opening && opening.isSet === false);
    } catch { /* ignore */ }

    const dailyMap = {};
    (Array.isArray(daily?.days) ? daily.days : []).forEach((d) => { dailyMap[d.date] = d; });
    const history = dates.map(date => ({
      date,
      displayDate: new Date(`${date}T12:00:00`).toLocaleDateString("ru-RU", { day: "numeric", month: "long" }),
      revenue: num(dailyMap[date]?.revenue),
      profit: num(dailyMap[date]?.profit),
      count: num(dailyMap[date]?.salesCount),
    }));
    // Одно и то же значение последнего дня в графике и в показателях
    // при продаже между двумя параллельными запросами.
    history[history.length - 1].revenue = num(todayS.totalRevenue);

    const debtList = customers.filter((customer) => num(customer.debtTotal) > 0);
    const stock = summarizeWarehouse(wh.filter((item) => !item.deleted).map(enrichWarehouseItem));
    const mRev = num(monthS?.totalRevenue);
    const forecast = dayOfMonth > 0 ? (mRev / dayOfMonth) * daysInMonth : mRev;

    setData({
      date: today,
      today: todayS,
      month: monthS,
      history,
      dayOfMonth,
      daysInMonth,
      forecast,
      pending: { count: pend.length, sum: pend.reduce((s, x) => s + num(x.total), 0) },
      debts: { count: debtList.length, sum: debtList.reduce((s, x) => s + num(x.debtTotal), 0) },
      lowStock: { count: stock.counts.low + stock.counts.out },
      negStock: { count: stock.counts.neg },
    });
    setLoading(false);
  }, [day]);

  useEffect(() => {
    load();
    const refresh = () => { if (!document.hidden) load(); };
    document.addEventListener("visibilitychange", refresh);
    return () => {
      // Ignore pending reads when switching pages or stores.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      seqRef.current++;
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);

  const todayLabel = new Date(`${data?.date || day.today}T12:00:00`).toLocaleDateString("ru-RU", { weekday: "long", day: "numeric", month: "long" });
  const t = data?.today || {};
  const m = data?.month || {};
  const topProducts = Array.isArray(m.topRevenueProducts) ? m.topRevenueProducts : [...(m.topProducts || [])].sort((a, b) => b.revenue - a.revenue).slice(0, 5);
  const maxTopRev = Math.max(1, ...topProducts.map((p) => num(p.revenue)));

  const payments = salesMetrics(t);
  const mRev = num(m.totalRevenue);
  const mProfit = salesMetrics(m).profit;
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
    { key: "low", to: "/warehouse", icon: Package, label: "Мало на складе",
      value: `${data?.lowStock?.count || 0}`,
      level: data?.lowStock?.count > 0 ? "watch" : "ok" },
  ];
  const attentionCount = health.filter(item => item.level !== "ok").length;

  return (
    <div className="home-dashboard report-ui pb-nav" aria-busy={loading}>
      <header className="home-heading">
        <div><h1>Обзор точки</h1><p><CalendarDays size={15}/><span className="home-date">{todayLabel}</span></p></div>
        <div className="home-actions">
          <button type="button" className="home-refresh" title="Обновить сводку" aria-label="Обновить сводку" onClick={load} disabled={loading}><RefreshCw size={17}/></button>
          <NavLink className="workspace-primary" to="/pos"><ShoppingCart size={18} />Новая продажа</NavLink>
        </div>
      </header>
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
      {loading && !data ? <div className="home-loading" role="status">Собираем показатели точки…</div> : data && (
        <>
          <TodayMetrics stats={payments} previous={data.history.at(-2)} />
          <div className="home-main-grid">
            <RevenueHistory history={data.history} />
            <PaymentSplit stats={payments} />
          </div>

          <div className="home-detail-grid">
            <section className="home-panel home-operations" aria-labelledby="home-operations-title">
              <header className="home-panel-heading">
                <h2 id="home-operations-title">Контроль операций</h2>{attentionCount > 0 && <span className="home-flag" aria-label={`Требуют внимания: ${attentionCount}`}>{attentionCount}</span>}
              </header>
              <ul>
                {health.map(({ key, to, icon: Icon, label, value, level }) => (
                  <li key={key}><NavLink to={to} className={`home-alert home-alert-${level}`}>
                    <span className="home-alert-icon"><Icon size={17} /></span>
                    <span>{label}</span><strong>{value}</strong><ChevronRight size={15} />
                  </NavLink></li>
                ))}
              </ul>
            </section>
            <section className="home-panel home-products-panel">
              <header className="home-panel-heading">
                <h2 title="По выручке после скидок">Лидеры месяца</h2>
                <NavLink className="home-panel-link" to="/sales-analytics" aria-label="Открыть отчёт по товарам"><ArrowUpRight size={19} /></NavLink>
              </header>
              {topProducts.length ? <ol className="home-products">
                {topProducts.map((product, index) => (
                  <li className="home-product" key={`${product.name}-${index}`}>
                    <span className="home-rank">{index + 1}</span>
                    <div className="home-product-name"><strong>{product.name}</strong><div className="home-product-track" aria-hidden="true"><span style={{ width: `${Math.max(0, pct(product.revenue, maxTopRev))}%` }} /></div></div>
                    <div className="home-product-value"><strong><Money value={product.revenue} /></strong><span>{salesQuantity(product.qty)} шт.</span></div>
                  </li>
                ))}
              </ol> : <div className="home-empty"><Package size={28} /><p>Здесь появятся самые продаваемые товары</p><NavLink to="/pos">Перейти в кассу <ArrowRight size={15} /></NavLink></div>}
            </section>
            <section className="home-panel home-month">
              <header className="home-panel-heading"><h2>Итоги месяца</h2><NavLink className="home-panel-link" to="/analytics" aria-label="Открыть аналитику месяца"><ArrowUpRight size={19} /></NavLink></header>
              <dl>
                <div><dt>Выручка</dt><dd><Money value={mRev} /></dd></div>
                <div><dt>Валовая прибыль</dt><dd><Money value={mProfit} /></dd></div>
                <div><dt>Валовая маржа</dt><dd>{mRev > 0 ? `${roundPct(mProfit, mRev)}%` : "—"}</dd></div>
                <div><dt>Средний чек</dt><dd>{num(m.salesCount) > 0 ? <Money value={mRev / num(m.salesCount)} /> : "—"}</dd></div>
                <div><dt>Скидки</dt><dd><Money value={num(m.totalDiscount)} /></dd></div>
              </dl>
              {showForecast && <p className="home-forecast">Прогноз выручки <strong><Money value={data.forecast} /></strong></p>}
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
