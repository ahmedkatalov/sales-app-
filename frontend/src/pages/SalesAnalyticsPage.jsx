import Select from "../components/Select";
import ReportPeriod from "../components/ReportPeriod";
import { useBusinessPeriod } from "../hooks/useBusinessDay";
import "../components/ReportUI.css";
import WorkspaceHeading from "../components/WorkspaceHeading";
import DeleteSaleDialog, { DeleteSaleButton } from "../components/DeleteSaleDialog";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowDownRight, ArrowUpRight, CalendarDays, ChevronDown, Loader2, MapPin, Package, ReceiptText, RefreshCw, Search, SlidersHorizontal, TrendingUp, Wallet, X } from "lucide-react";
import { get, getCurrentWorkspace, getSession } from "../api";
import { SalesHours, SalesPayments, SalesProducts, SalesTrend } from "../components/SalesCharts";
import { formatMoney } from "../utils/format";
import { filterSales, fullSalesDate, normalizeSale, salePaymentLabel, salesHighlights, salesHours, salesMetrics, salesNumber, salesPercent, salesPeriodError, salesPeriodKey, salesPeriodLabel, salesPresets, salesQuantity, salesSeries, shortSalesDate } from "../utils/sales";
import "./SalesAnalyticsPage.css";

const EMPTY = [];
const money = (value) => formatMoney(salesNumber(value));

function SalesEmpty({ title, children, loading = false }) {
  return <div className="sls-empty" role={loading ? "status" : undefined}>{loading ? <Loader2 size={30} className="animate-spin" /> : <ReceiptText size={30} />}<h2>{title}</h2><p>{children}</p></div>;
}

function SaleReceipt({ sale, onDelete }) {
  return (
    <div className="sls-receipt-detail" id={`sales-receipt-${sale.id}`}>
      {sale.items.length ? <div className="sls-receipt-items">{sale.items.map((item, index) => <div key={`${item.productId}-${index}`}><span><strong>{item.name || "Товар"}</strong><small>{salesQuantity(item.qty)} × {money(item.price)} ₽{item.isExtra ? " · дополнительный товар" : ""}</small></span><strong>{money(item.total)} ₽</strong></div>)}</div> : <p className="sls-note">В этом чеке нет сведений о составе.</p>}
      <dl className="sls-receipt-totals">
        <div><dt>До скидки</dt><dd>{money(sale.subtotal)} ₽</dd></div>
        {salesNumber(sale.discountAmount) > 0 && <div><dt>Скидка{salesNumber(sale.discountPercent) > 0 ? ` ${salesPercent(salesNumber(sale.discountPercent))}%` : ""}</dt><dd>−{money(sale.discountAmount)} ₽</dd></div>}
        <div className="is-total"><dt>{sale.paymentType === "debt" ? "Продано в долг" : "Оплачено"}</dt><dd>{money(sale.total)} ₽</dd></div>
        {sale.paymentType === "cash" && <>
          <div><dt>Внесено наличными</dt><dd>{money(sale.cashGiven)} ₽</dd></div>
          <div><dt>Сдача</dt><dd>{money(sale.changeAmount)} ₽</dd></div>
        </>}
      </dl>
      <footer>
        <span>{salePaymentLabel(sale)}</span><span>Продавец: {sale.employeeName || "Не указан"}</span>
        <span>Рабочая дата: {sale.day ? fullSalesDate(sale.day) : "Не указана"}</span>
        {onDelete && <DeleteSaleButton sale={sale} onDelete={onDelete} />}
      </footer>
    </div>
  );
}

function SalesHistory({ sales, onDelete }) {
  const [query, setQuery] = useState("");
  const [payment, setPayment] = useState("all");
  const [limit, setLimit] = useState(20);
  const [openId, setOpenId] = useState(null);
  const filtered = useMemo(() => filterSales(sales, query, payment), [sales, query, payment]);
  const total = filtered.reduce((sum, sale) => sum + sale.total, 0);
  const reset = () => { setQuery(""); setPayment("all"); setLimit(20); };
  return (
    <section className="sls-panel sls-history" aria-label="История чеков">
      <div className="sls-section-heading"><div><h2>История чеков <span>{sales.length}</span></h2></div><ReceiptText size={22} /></div>
      <div className="sls-history-toolbar"><label className="sls-search"><Search size={17} /><input aria-label="Поиск чеков" placeholder="Поиск по чекам" title="Номер чека, товар, продавец или карта" value={query} onChange={(event) => { setQuery(event.target.value); setLimit(20); }} />{query && <button type="button" aria-label="Очистить поиск чеков" onClick={() => { setQuery(""); setLimit(20); }}><X size={15} /></button>}</label><Select aria-label="Способ оплаты чека" value={payment} onChange={(event) => { setPayment(event.target.value); setLimit(20); }}><option value="all">Любая оплата</option><option value="cash">Наличные</option><option value="transfer">Перевод</option>{sales.some((sale) => sale.paymentType === "debt") && <option value="debt">В долг</option>}{sales.some((sale) => !["cash", "transfer", "debt"].includes(sale.paymentType)) && <option value="other">Другой способ</option>}</Select></div>
      <div className="sls-history-result"><span>{query || payment !== "all" ? "Найдено" : "За период"}: {filtered.length} чеков · {money(total)} ₽</span>{(query || payment !== "all") && <button type="button" onClick={reset}>Сбросить фильтры<X size={12} /></button>}</div>
      {filtered.length ? <><div className="sls-receipt-columns" aria-hidden="true"><span>Чек / дата</span><span>Товары</span><span>Оплата</span><span>Сумма</span></div><div className="sls-receipts">{filtered.slice(0, limit).map((sale) => {
        const expanded = openId === sale.id;
        const summary = sale.items.map((item) => `${item.name} × ${salesQuantity(item.qty)}`).join(", ");
        return <article key={sale.id} className={expanded ? "is-open" : ""}><button type="button" className="sls-receipt-row" aria-label={`Чек №${sale.id}, ${money(sale.total)} ₽`} aria-expanded={expanded} aria-controls={`sales-receipt-${sale.id}`} onClick={() => setOpenId(expanded ? null : sale.id)}><span className="sls-receipt-number"><span><ReceiptText size={15} /><strong>#{sale.id}</strong></span><small>{sale.dateLabel} · {sale.timeLabel}</small></span><span className="sls-receipt-summary"><strong title={summary}>{summary || "Состав не указан"}</strong><small>{sale.employeeName || "Продавец не указан"}</small></span><span className={`sls-pay-badge is-${sale.paymentType === "cash" ? "cash" : sale.paymentType === "transfer" ? "transfer" : "other"}`}><i />{salePaymentLabel(sale)}</span><span className="sls-receipt-amount"><strong>{money(sale.total)} ₽</strong>{salesNumber(sale.discountAmount) > 0 && <small>Скидка {money(sale.discountAmount)} ₽</small>}</span><ChevronDown size={15} className="sls-receipt-chevron" /></button>{expanded && <SaleReceipt sale={sale} onDelete={onDelete} />}</article>;
      })}</div>{filtered.length > limit && <button type="button" className="sls-button sls-load-more" onClick={() => setLimit((old) => old + 20)}>Показать ещё · {Math.min(20, filtered.length - limit)}<ChevronDown size={15} /></button>}<footer className="sls-history-footer">Показано {Math.min(limit, filtered.length)} из {filtered.length} чеков<span>Новые продажи сверху</span></footer></> : <SalesEmpty title="Чеки не найдены">Измените запрос или способ оплаты.</SalesEmpty>}
    </section>
  );
}

export default function SalesAnalyticsPage({ workspaceName }) {
  const [saleToDelete, setSaleToDelete] = useState(null);
  const canDelete = getSession()?.role === "owner";
  const { presets, period, preset, select: choosePeriod } = useBusinessPeriod(salesPresets, "month");
  const [snapshot, setSnapshot] = useState(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState(null);
  const seqRef = useRef(0);
  const key = salesPeriodKey(period);
  const available = snapshot?.key === key;
  const error = failure?.key === key ? failure.message : "";
  const rawSales = available ? snapshot.sales : EMPTY;
  const stats = available ? snapshot.stats : null;
  const sales = useMemo(() => rawSales.map(normalizeSale).sort((a, b) => b.timestamp - a.timestamp || b.id - a.id), [rawSales]);
  const m = useMemo(() => salesMetrics(stats || {}), [stats]);
  const series = useMemo(() => salesSeries(sales, period), [sales, period]);
  const hours = useMemo(() => salesHours(sales), [sales]);
  const highlights = useMemo(() => salesHighlights(sales), [sales]);
  const pointName = workspaceName || getCurrentWorkspace()?.name || "Текущая точка";
  const load = useCallback(async ({ afterDelete = false } = {}) => {
    const requestKey = salesPeriodKey(period), seq = ++seqRef.current;
    setLoading(true); setFailure(null);
    try {
      const query = new URLSearchParams(period);
      const [stats, sales] = await Promise.all([get(`/sales/stats?${query}`), get(`/sales?${query}`)]);
      if (seq !== seqRef.current) return;
      if (!stats || Array.isArray(stats) || typeof stats !== "object" || !Array.isArray(sales) || !Number.isFinite(Number(stats.totalRevenue)) || !Number.isFinite(Number(stats.salesCount))) throw new Error("Сервер вернул неполный отчёт. Попробуйте обновить данные.");
      setSnapshot({ key: requestKey, stats, sales });
    } catch (failure) {
      if (seq === seqRef.current) {
        if (afterDelete) setSnapshot(null);
        setFailure({ key: requestKey, message: failure.message || "Не удалось загрузить продажи" });
      }
    } finally { if (seq === seqRef.current) setLoading(false); }
  }, [period]);
  useEffect(() => {
    load();
    const onVisible = () => { if (!document.hidden) load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      // Invalidate both automatic and manually started reads after a period change.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      seqRef.current++;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);
  const products = Array.isArray(stats?.topProducts) ? stats.topProducts : EMPTY;
  const extras = Array.isArray(stats?.extraItems) ? stats.extraItems : EMPTY;

  return (
    <div className="sales-page report-ui pb-nav sm:pb-10">
      <WorkspaceHeading icon={ReceiptText} title="Продажи" context={<><MapPin size={13} />{pointName}</>}
        actions={<>
            <button type="button" className="sls-button" disabled={loading} onClick={load} aria-label="Обновить продажи"><RefreshCw size={16} className={loading ? "animate-spin" : ""} /><span>{loading ? "Обновляем…" : "Обновить"}</span></button>
        </>}
      />
      <ReportPeriod subject="продаж" presets={presets} period={period} selected={preset}
        label={salesPeriodLabel(period)} validate={salesPeriodError} onChoose={choosePeriod}
        caption={loading ? "Загружаем отчёт…" : available ? "По рабочей дате точки" : "Данные не загружены"} />
      {error && <div className="sls-error" role="alert"><AlertTriangle size={18} /><span>{error}{available ? " Показан последний загруженный отчёт за этот период." : ""}</span><button type="button" disabled={loading} onClick={load}>Повторить<RefreshCw size={14} /></button></div>}
      <section className="sls-metrics workspace-metrics" aria-label="Сводка продаж">
        {[{ label: "Выручка", value: m.revenue, unit: "₽", Icon: Wallet, sub: "С учётом скидок и долгов", accent: true }, { label: "Валовая прибыль", value: m.profit, unit: "₽", Icon: m.profit < 0 ? ArrowDownRight : TrendingUp, sub: m.margin == null ? "Выручка минус себестоимость" : `${salesPercent(m.margin)}% от выручки · без расходов`, tone: m.profit < 0 ? "negative" : "positive" }, { label: "Чеки", value: m.count, Icon: ReceiptText }, { label: "Средний чек", value: m.average, unit: "₽", Icon: ArrowUpRight }].map(({ label, value, unit, Icon, sub, accent, tone }) => <div key={label} className={`sls-panel ${accent ? "is-accent" : ""}`}><span>{label}<Icon size={17} /></span><strong className={tone ? `sls-${tone}` : ""}>{available && value != null ? money(value) : "—"}{unit && <small>{unit}</small>}</strong>{sub && <p>{sub}</p>}</div>)}
      </section>
      {!available ? <section className="sls-panel"><SalesEmpty loading={loading} title={loading ? "Собираем отчёт о продажах" : "Отчёт пока недоступен"}>{loading ? "Загружаем выручку, товары и чеки за выбранный период." : "Нажмите «Повторить» или выберите другой период."}</SalesEmpty></section> : !m.count && !sales.length ? <section className="sls-panel"><SalesEmpty title="За этот период продаж не было">Выберите другие даты. Здесь появятся графики, популярные товары и история чеков.</SalesEmpty></section> : <>
        {m.count !== sales.length && <p className="sls-data-notice"><AlertTriangle size={15} />Сводка и список чеков различаются. Обновите отчёт: графики построены по {sales.length} загруженным чекам.</p>}
        <div className="sls-main-grid"><SalesTrend series={series} /><SalesPayments metrics={m} /></div>
        <div className="sls-highlights"><div><span className="sls-highlight-icon"><TrendingUp size={17} /></span><span>Лучший день<strong>{highlights.best ? shortSalesDate(highlights.best.day) : "—"}<small>{highlights.best ? `${money(highlights.best.revenue)} ₽ выручки` : "Нет дат в чеках"}</small></strong></span></div><div><span className="sls-highlight-icon"><CalendarDays size={17} /></span><span>В среднем за день с продажами<strong>{money(highlights.average)} ₽<small>Дней с чеками: {highlights.activeDays}</small></strong></span></div><div><span className="sls-highlight-icon"><Package size={17} /></span><span>Себестоимость продаж<strong>{m.cost == null ? "—" : `${money(m.cost)} ₽`}</strong></span></div></div>
        <div className="sls-secondary-grid"><SalesProducts products={products} extras={extras} /><SalesHours rows={hours} /></div>
        <div className="sls-method-note"><SlidersHorizontal size={15} /><p>Валовая прибыль = выручка − себестоимость проданных товаров. Расходы точки учитываются в финансовом отчёте. Для точной себестоимости проверьте состав товаров.</p></div>
        <SalesHistory key={key} sales={sales} onDelete={canDelete && !loading ? setSaleToDelete : undefined} />
      </>}
      {saleToDelete && <DeleteSaleDialog sale={saleToDelete} pointName={pointName}
        onDeleted={() => load({ afterDelete: true })} onClose={() => setSaleToDelete(null)} />}
    </div>
  );
}
