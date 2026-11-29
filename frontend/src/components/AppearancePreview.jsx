import { useState } from 'react';
import {
  AlertCircle, ArrowDownLeft, ArrowUpRight, Banknote, Check, Coffee, CreditCard,
  Croissant, Info, LayoutDashboard, Package, ReceiptText, Search, Store, TriangleAlert,
} from 'lucide-react';

const VIEWS = [
  ['overview', 'Сводка', LayoutDashboard],
  ['products', 'Товары', Package],
  ['checkout', 'Касса', ReceiptText],
];
const PRODUCTS = [
  ['Капучино', 'Молочные напитки', 350, Coffee],
  ['Флэт уайт', 'Классический кофе', 320, Coffee],
  ['Круассан', 'Выпечка', 250, Croissant],
];

export default function AppearancePreview({ device, appearance, showStatuses }) {
  const [view, setView] = useState('overview');
  const [paid, setPaid] = useState(false);
  const [query, setQuery] = useState('');
  const matches = PRODUCTS.filter(([name, category]) => `${name} ${category}`.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <div className={`ap-preview-frame ${device === 'phone' ? 'is-phone' : ''}`} data-glass={!!appearance.glass} data-glow={!!appearance.glow}>
      <div className="ap-preview-app">
        <header className="ap-demo-header"><Store size={18} aria-hidden="true" /><strong>Noor Coffee</strong><small>Основная точка</small></header>
        <nav className="ap-demo-nav" aria-label="Экран предпросмотра">
          {VIEWS.map(([key, label, Icon]) => <button key={key} type="button" aria-pressed={view === key} onClick={() => setView(key)}>
            <Icon size={14} aria-hidden="true" />{label}
          </button>)}
        </nav>
        {view === 'overview' ? <>
          <div className="ap-demo-title"><h3>Сводка</h3><span>Сегодня</span></div>
          <div className="ap-demo-metrics">
            <article><span>Выручка <ArrowUpRight size={14} aria-hidden="true" /></span><strong>48 750 <small>₽</small></strong><p className="ap-success">+12,4% ко вчера</p></article>
            <article><span>Чистая прибыль <Banknote size={14} aria-hidden="true" /></span><strong>18 240 <small>₽</small></strong><p>Маржа 37,4%</p></article>
          </div>
          <article className="ap-demo-chart">
            <div><h4>Динамика выручки</h4><span>Эта неделя</span></div>
            <svg viewBox="0 0 480 150" role="img" aria-label="Пример графика выручки за неделю">
              {[25, 65, 105, 145].map(y => <line key={y} x1="0" y1={y} x2="480" y2={y} stroke="var(--ui-rule, var(--border))" />)}
              <path d="M0 121L80 84L160 106L240 57L320 67L400 32L480 15" fill="none" stroke="var(--ap-accent)" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
              <path d="M0 135L80 118L160 129L240 102L320 108L400 88L480 83" fill="none" stroke="var(--brand-2)" strokeOpacity=".65" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
            </svg>
            <div className="ap-demo-axis">{['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(day => <span key={day}>{day}</span>)}</div>
          </article>
          <article className="ap-demo-recent">
            <h4>Последние операции</h4>
            <div><ArrowDownLeft size={17} aria-hidden="true" /><span><b>Капучино</b><small>12:48 · Продажа</small></span><strong>+350 ₽</strong></div>
            <div><Coffee size={17} aria-hidden="true" /><span><b>Кофе в зёрнах</b><small>12:15 · Закупка</small></span><strong>−2 800 ₽</strong></div>
          </article>
        </> : view === 'products' ? <>
          <div className="ap-demo-title"><h3>Товары</h3><span>{matches.length} поз.</span></div>
          <label className="ap-demo-search"><Search size={15} aria-hidden="true" /><input placeholder="Найти товар" aria-label="Поиск в предпросмотре" value={query} onChange={event => setQuery(event.target.value)} /></label>
          <div className="ap-demo-products">
            {matches.map(([name, cat, price, Icon]) => <article key={name}><Icon size={18} aria-hidden="true" /><div><h4>{name}</h4><p>{cat}</p></div><b>{price} ₽</b></article>)}
            {!matches.length && <p>Товары не найдены.</p>}
          </div>
        </> : <>
          <div className="ap-demo-title"><h3>Новый чек</h3><ReceiptText size={18} aria-hidden="true" /></div>
          <article className="ap-demo-check">
            <div><span>Капучино × 2</span><b>700 ₽</b></div>
            <div><span>Круассан × 1</span><b>250 ₽</b></div>
            <footer><span>К оплате</span><strong>950 ₽</strong></footer>
            <label>Способ оплаты<select aria-label="Оплата в предпросмотре"><option>Банковская карта</option><option>Наличные</option></select></label>
            <button type="button" className="ap-primary" onClick={() => setPaid(true)} disabled={paid}><CreditCard size={16} aria-hidden="true" />{paid ? 'Пример оплачен' : 'Оплатить 950 ₽'}</button>
            <p>Демонстрационный чек</p>
          </article>
        </>}
        {showStatuses && <div className="ap-demo-states" aria-label="Цвета статусов">
          <span className="ap-success"><Check size={14} aria-hidden="true" />Успех</span>
          <span className="ap-warning"><TriangleAlert size={14} aria-hidden="true" />Внимание</span>
          <span className="ap-error"><AlertCircle size={14} aria-hidden="true" />Ошибка</span>
          <span className="ap-info"><Info size={14} aria-hidden="true" />Информация</span>
        </div>}
      </div>
    </div>
  );
}
