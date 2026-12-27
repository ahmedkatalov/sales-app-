import { useState } from 'react';
import { get } from '../api';
import { salePaymentLabel } from '../utils/sales';
import { ChevronDown, ChevronRight, Search, SlidersHorizontal, UserRound, Users, X } from 'lucide-react';
import { formatMoney } from '../utils/format';
import { TEAM_SORTS, teamEmployees, teamInitials, teamLastSale, teamPayments, teamPercent, teamQuantity, teamSellerLabel, teamUnknown } from '../utils/team';

export default function TeamRoster({ period, dataAccountId, employees, totals, compact = false, onShowAll, query, setQuery, sort, setSort, expanded, setExpanded }) {
  const rows = teamEmployees(employees, compact ? 'revenue' : sort, compact ? '' : query), shown = compact ? rows.slice(0, 5) : rows;
  const key = compact ? 'revenue' : sort, max = Math.max(0, ...employees.map(e => e[key] ?? 0));
  return <section className="tm-panel tm-roster" id="team-roster"><header className="tm-section-heading"><div><h2>Продавцы<span className="tm-badge">{employees.length}</span></h2></div><Users size={20} /></header>{!compact && <div className="tm-roster-toolbar"><label className="tm-search"><Search size={16} /><input aria-label="Найти продавца" placeholder="Найти продавца" value={query} onChange={e => setQuery(e.target.value)} />{query && <button type="button" aria-label="Очистить поиск продавца" onClick={() => setQuery('')}><X size={14} /></button>}</label><label className="tm-sort"><SlidersHorizontal size={15} /><span className="sr-only">Сортировка продавцов</span><select aria-label="Сортировка продавцов" value={sort} onChange={e => setSort(e.target.value)}>{Object.entries(TEAM_SORTS).map(([value, label]) => <option key={value} value={value}>По убыванию · {label.toLowerCase()}</option>)}</select></label></div>}
    <div className="tm-roster-caption"><span>{compact ? `Показано ${shown.length} из ${employees.length}` : `Найдено: ${rows.length}`} · {TEAM_SORTS[key].toLowerCase()}</span><span>Все суммы после скидок</span></div><div className="tm-roster-columns" aria-hidden="true"><span>Продавец</span><span>Выручка</span><span>Чеки</span><span>Средний чек</span></div>
    <div className="tm-employee-list">{shown.map((e, index) => { const open = expanded === e.id, unknown = teamUnknown(e), label = teamSellerLabel(e); const itemsPerOrder = e.orders > 0 ? e.itemsSold / e.orders : null; return <article key={e.id} className={open ? 'is-open' : ''}><button type="button" className="tm-employee-row" aria-label={`Показатели: ${label}`} aria-expanded={open} aria-controls={`team-person-${e.id}`} onClick={() => setExpanded(open ? null : e.id)}><span className="tm-person"><span className="tm-rank">{String(index + 1).padStart(2, '0')}</span><span className={`tm-avatar ${unknown ? 'is-unknown' : ''}`}>{unknown ? <UserRound size={18} /> : teamInitials(e.name)}</span><span><strong>{label}</strong><small>{unknown ? 'Продажи без выбранной кассы' : e.share == null ? 'Доля не рассчитывается' : `${teamPercent(e.share)}% выручки команды`}</small></span></span><span className={`tm-row-value ${e.revenue < 0 ? 'tm-negative' : ''}`}><small>Выручка</small><strong>{formatMoney(e.revenue)}<i> ₽</i></strong></span><span className="tm-row-value"><small>Чеки</small><strong>{teamQuantity(e.orders)}</strong></span><span className="tm-row-value"><small>Средний чек</small><strong>{e.aov == null ? '—' : formatMoney(e.aov)}{e.aov != null && <i> ₽</i>}</strong></span><ChevronDown size={15} className="tm-row-chevron" /><span className="tm-person-track"><i style={{ width: `${max > 0 ? Math.max(0, Math.min(100, (e[key] ?? 0) / max * 100)) : 0}%` }} /></span></button>
      {open && <div className="tm-person-detail" id={`team-person-${e.id}`}><header><h3>{label}<small>Детализация за весь выбранный период</small></h3><span className="tm-badge">{e.share == null ? 'Доля не рассчитывается' : `${teamPercent(e.share)}% команды`}</span></header><dl className="tm-person-metrics">{[['Продано товаров', teamQuantity(e.itemsSold)], ['Товаров на чек', itemsPerOrder == null ? '—' : teamQuantity(itemsPerOrder)], ['Скидки', `${formatMoney(e.discounts)} ₽`], ['Крупнейший чек', `${formatMoney(e.biggestSale)} ₽`]].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl><div className="tm-person-payments">{teamPayments(e).map(p => <div key={p.key}><span>{p.label}</span><strong className={p.value < 0 ? 'tm-negative' : ''}>{formatMoney(p.value)} ₽</strong></div>)}</div><footer><span>Последняя продажа<strong>{teamLastSale(e.lastSaleAt)}</strong></span>{e.hireDate && <span>Профиль создан<strong>{teamLastSale(e.hireDate)}</strong></span>}</footer>
        <EmployeeHistory key={`${e.id}:${e.orders}:${period.from}:${period.to}`} employeeId={e.id} period={period} dataAccountId={dataAccountId} />
      </div>}
    </article>; })}</div>
    {!shown.length && <div className="tm-inline-empty"><Search size={25} /><h3>Продавец не найден</h3><p>Измените имя или очистите поиск.</p></div>}
    {compact && <button type="button" className="tm-button tm-show-all" onClick={onShowAll}>Все продавцы · {employees.length}<ChevronRight size={16} /></button>}
    <footer className="tm-roster-footer">Выручка команды: {formatMoney(totals.revenue)} ₽<span>Количество часов и смен в отчёте не учитывается.</span></footer>
  </section>;
}

function EmployeeHistory({ employeeId, period, dataAccountId }) {
  const [sales, setSales] = useState([]);
  const [more, setMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function load() {
    if (loading) return;
    setLoading(true);
    setError('');
    try {
      const query = new URLSearchParams({ ...period, employeeId });
      if (sales.length) query.set('before', sales.at(-1).id);
      const page = await get(`/analytics/employees?${query}`, { dataAccountId });
      if (!Array.isArray(page?.sales) || page.sales.some(sale => sale.employeeId !== employeeId)) {
        throw new Error('Не удалось получить чеки выбранной кассы.');
      }
      setSales(current => [...current, ...page.sales]);
      setMore(page.hasMore);
    } catch (failure) {
      setError(failure.message || 'Не удалось загрузить чеки.');
    } finally {
      setLoading(false);
    }
  }

  return <section className="tm-history" aria-label="История чеков" aria-busy={loading}>
    {sales.map(sale => <details key={sale.id}>
      <summary>
        <span>Чек №{sale.id}<small>{teamLastSale(sale.createdAt)}</small></span>
        <span>{formatMoney(sale.total)} ₽<small>{salePaymentLabel(sale)}</small></span>
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <div className="tm-history-lines">
        {sale.employeeName && <small>Пробил чек · {sale.employeeName}</small>}
        {sale.items?.length ? sale.items.map((item, index) => <div key={index}>
          <span>{item.name || 'Товар'}<small>{teamQuantity(item.qty)} × {formatMoney(item.price)} ₽</small></span>
          <span>{formatMoney(item.total)} ₽</span>
        </div>) : <small>Состав чека не указан</small>}
        {sale.discountAmount > 0 && <div><span>Скидка</span><span>−{formatMoney(sale.discountAmount)} ₽</span></div>}
      </div>
    </details>)}
    {error && <p role="alert">{error}</p>}
    {!more && !sales.length && <p>За выбранный период чеков нет.</p>}
    {more && <button type="button" className="tm-button" onClick={load} disabled={loading}>
      {loading ? 'Загрузка…' : error ? 'Повторить' : sales.length ? 'Показать ещё' : 'Показать чеки'}
    </button>}
  </section>;
}
