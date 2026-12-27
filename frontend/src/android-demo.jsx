import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { applyTheme } from './theme';
import { applyAppearance, PRESETS } from './theme/engine';
import { setSession } from './api';
import { businessISO, formatMoney } from './utils/format';
import { posPreviewResponse } from './pos-preview-data';
import { workPreviewResponse } from './work-preview-data';
import POSPage from './pages/POSPage';
import './index.css';
import './android-demo.css';

const exit = () => window.location.replace('https://okvionsales.ru/');
const operator = { id: 1, name: 'Анна' };
const menu = workPreviewResponse('/menu-products');
const coffees = [['Американо', 220], ['Латте', 290], ['Раф ванильный', 320], ['Кофе с молоком', 240], ['Кортадо', 250]];
const products = menu.concat(coffees.map(([name, price], i) => ({ ...menu[0], id: 101 + i, name, price })));
const cards = [{ id: 1, name: 'Основной счёт', owner: 'Демо-касса' }];
const sales = new Map();
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const money = amount => Math.round(amount * 100) / 100;
let nextId = 2;
function startShift(openingCash) {
  return { id: nextId++, openedBy: operator.name, openingCash, cashSales: 0, cashIn: 0, cashOut: 0, expectedCash: openingCash, status: 'open' };
}
let shift = startShift(3000);

// No network fallback. Receipts, shift and pending orders live only in this page.
window.fetch = async (url, options = {}) => {
  const request = new URL(url, location.origin);
  const path = request.pathname.replace(/^\/api\//, '/');
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(options.body) : {};
  if (method === 'GET') {
    if (path === '/menu-products') return json(products);
    if (['/product-types', '/product-categories', '/warehouse/items'].includes(path)) return json(workPreviewResponse(path));
    if (path === '/cash/shift/current') return json({ open: Boolean(shift), shift });
    if (path === '/cards') return json(cards);
    if (path === '/sales' || path === '/sales/stats') {
      const day = request.searchParams.get('from') || businessISO();
      const transactions = [...sales.values()].reverse().filter(s => businessISO(new Date(s.createdAt)) === day);
      if (path === '/sales') return json(transactions);
      const total = list => money(list.reduce((amount, row) => amount + row.total, 0));
      return json({ salesCount: transactions.length, totalRevenue: total(transactions), cashTotal: total(transactions.filter(s => s.paymentType === 'cash')) });
    }
  }
  if (method === 'POST' && path === '/cards') {
    const card = { id: nextId++, name: body.name, owner: body.owner };
    cards.push(card);
    return json(card);
  }
  if (method === 'DELETE' && /^\/cards\/\d+$/.test(path)) {
    const index = cards.findIndex(c => path === '/cards/' + c.id);
    if (index >= 0) cards.splice(index, 1);
    return json({ ok: true });
  }
  if (method === 'POST' && path === '/cash/shift/open') {
    shift = startShift(body.openingCash);
    return json({ shift });
  }
  if (method === 'POST' && shift && path === '/cash/shift/close') {
    const result = { ...shift, countedCash: body.countedCash, difference: money(body.countedCash - shift.expectedCash) };
    shift = null;
    return json(result);
  }
  if (method === 'POST' && shift && path === '/cash/movement') {
    const field = body.type === 'in' ? 'cashIn' : 'cashOut';
    shift[field] = money(shift[field] + body.amount);
    shift.expectedCash = money(shift.openingCash + shift.cashSales + shift.cashIn - shift.cashOut);
    return json({ shift });
  }
  const closingSale = method === 'POST' && (path === '/sales' || /^\/pending-sales\/\d+\/confirm$/.test(path));
  if (closingSale && !shift) return json({ error: 'Сначала откройте демо-смену.' }, 409);
  const response = posPreviewResponse(path, options);
  if (!response) return json({ error: 'Эта операция недоступна в демо-кассе.' }, 403);
  if (closingSale && response.ok) {
    const sale = await response.clone().json();
    if (!sales.has(sale.id) && sale.paymentType === 'cash') {
      shift.cashSales = money(shift.cashSales + sale.total);
      shift.expectedCash = money(shift.expectedCash + sale.total);
    }
    sales.set(sale.id, sale);
  }
  return response;
};

export default function Demo() {
  return <MemoryRouter>
    <header className="demo-strip">
      <strong>Демо</strong>
      <span>Без реальных платежей</span>
      <button type="button" onClick={exit}><LogOut size={16} />Выйти</button>
    </header>
    <POSPage currentProfile={operator} ownerName={operator.name} onExit={exit} />
    <div className="demo-notice" role="status" aria-live="polite" />
  </MemoryRouter>;
}

const root = document.getElementById('root');
const localPreview = import.meta.env.DEV && ['localhost', '127.0.0.1'].includes(location.hostname);
if ((!localPreview && location.origin !== 'https://demo.okvionsales.ru') || window.localStorage !== window.sessionStorage) {
  root.textContent = 'Демо-касса доступна в приложении Okvion Sales.';
} else {
  setSession({ role: 'worker', username: 'demo' });
  applyTheme('dark');
  applyAppearance(PRESETS.find(p => p.id === 'caramel').appearance, { cache: false });
  let timer;
  window.notify = (message) => {
    const notice = document.querySelector('.demo-notice');
    if (!notice) return;
    const sale = Array.from(sales.values()).at(-1);
    notice.textContent = message === 'Продажа сохранена' && sale
      ? 'Демо-чек №' + sale.id + ' на ' + formatMoney(sale.total) + ' ₽. Посмотреть в разделе «Чеки».'
      : message;
    clearTimeout(timer);
    timer = setTimeout(() => { notice.textContent = ''; }, 4000);
  };
  createRoot(root).render(<Demo />);
}
