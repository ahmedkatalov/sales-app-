import Select from "../components/Select";
import "./POSPage.css";
import ProductEditor from "../components/ProductEditor";
import MenuGroupDialog from "../components/MenuGroupDialog";
import "./POSDialogs.css";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { del, get, getCurrentProfile, getSession, post, workspaceAccountId } from "../api";
import useCashShift from "../hooks/useCashShift";
import ShiftMovements from "../components/ShiftMovements";
import ShiftStart from "../components/ShiftStart";
import POSExpenseDialog from "../components/POSExpenseDialog";
import Modal from "../components/Modal";
import { MoneyActions, MoneyField } from "../components/MoneyFields";
import PendingPaymentsModal from "../components/PendingPaymentsModal";
import PrinterConnection from "../components/PrinterConnection";
import PurchaseReceiptDialog from "../components/PurchaseReceiptDialog";
import DeleteSaleDialog, { DeleteSaleButton } from "../components/DeleteSaleDialog";
import { asArray, formatMoney, num, prettyName } from "../utils/format";
import { pointClock } from "../utils/businessDay";
import { normalizeSale, salePaymentLabel } from "../utils/sales";
import { canReplaceCart, cashPayment, checkoutCashier, checkoutTotals, lineTotal, newClientRef, onlineCartItems, parseCash, saveCheckout } from "../utils/checkout";
import { useMediaQuery } from "../hooks/useMediaQuery";
import useBusinessDay from "../hooks/useBusinessDay";
import useDialogFocus from "../utils/useDialogFocus";
import { useReceiptPrinter } from "../utils/receiptPrinter";
import {
  AlertTriangle, ArrowRight, Banknote, Beef, CakeSlice, Check, Cherry, ChevronDown, ChevronLeft, ChevronRight, ClipboardList,
  Clock, Clock3, Coffee, CookingPot, CreditCard, Croissant, CupSoda, EggFried, HandCoins, IceCreamCone, LayoutGrid, Leaf,
  MapPin, MessageSquare, Minus, Package, Plus, Printer, Receipt, ReceiptText, Search, Settings, Trash2, UserRound,
  Pizza, Salad, Sandwich, Soup, Utensils, Wallet, X,
} from "lucide-react";

const dayLabel = (iso) => iso.split("-").reverse().join(".");

function shiftStartLabel(openedAt) {
  const date = new Date(openedAt || "");
  if (!Number.isFinite(date.getTime())) return "За всю открытую смену";
  const clock = pointClock(date).toISOString();
  return `Смена открыта ${dayLabel(clock.slice(0, 10))} в ${clock.slice(11, 16)}`;
}

function ReceiptPeriod({ day, date = day.today }) {
  if (day.unavailable) return (
    <div role="alert" className="space-y-2 text-sm">
      <p>Не удалось определить кассовый день. Проверьте соединение.</p>
      <button type="button" className="pos-dialog-button px-3" onClick={day.retry}>Загрузить настройки</button>
    </div>
  );
  const { opensAt, closesAt, resetAt, outsideHours } = day;
  const next = new Date(date + "T00:00:00Z");
  next.setUTCDate(next.getUTCDate() + 1);
  const until = next.toISOString().slice(0, 10);
  return (
    <div className="space-y-1 text-xs leading-relaxed tabular-nums">
      <p className="flex flex-wrap items-center gap-x-1.5 font-semibold">
        <Clock3 size={14} className="pos-dialog-muted" aria-hidden="true" />
        <span>Чеки с <time dateTime={`${date}T${resetAt}`}>{resetAt} {dayLabel(date)}</time></span>
        <span>до <time dateTime={`${until}T${resetAt}`}>{resetAt} {dayLabel(until)}</time></span>
      </p>
      {opensAt && closesAt && (
        <p className="pos-dialog-muted">
          График точки · {opensAt === closesAt ? "Круглосуточно" : `${opensAt}–${closesAt}${closesAt < opensAt ? " следующего дня" : ""}`}
        </p>
      )}
      {date === day.today && outsideHours && (
        <p className="pos-dialog-review" role="status">
          Сейчас вне графика. В {resetAt} смена закроется. Чтобы продолжить продажи после сброса, пересчитайте наличные и откройте новую смену.
        </p>
      )}
    </div>
  );
}

// Дата и граница дня могут меняться, пока окно открыто. Скрываем прошлый
// результат до первой отрисовки нового периода и игнорируем запоздалые ответы.
function useDayReport(open, date, scope, load) {
  const [report, setReport] = useState(null);
  const [revision, setRevision] = useState(0);
  useLayoutEffect(() => {
    setReport(null);
    if (!open) return;
    let active = true;
    load(date).then(
      data => { if (active) setReport({ data }); },
      error => { if (active) setReport({ error }); },
    );
    return () => { active = false; };
  }, [open, date, scope, load, revision]);
  return { ...report, loading: !report, refresh: () => setRevision(n => n + 1) };
}

async function loadDayReceipts(date) {
  const sales = await get(`/sales?from=${date}&to=${date}`, { cache: "no-store" });
  if (!Array.isArray(sales)) throw new Error("Не удалось прочитать список чеков.");
  return sales.map(sale => normalizeSale({
    ...sale, createdAt: sale.createdAt || sale.created_at, paymentType: sale.paymentType || sale.payment_type,
  }));
}

const receiptDrawerQuery = "(max-width: 900px), (max-width: 1100px) and (orientation: portrait)";
const lineKey = item => item.lineKey ?? item.productId;
const categoryIcons = [
  [/кофе|эспрессо|капучино|латте|классика/i, Coffee, "warm"],
  [/выпечк|круассан|пекарн|хлеб/i, Croissant, "warm"],
  [/десерт|торт|пирожн|сладк/i, CakeSlice, "berry"],
  [/морожен|айс[ -]?крим/i, IceCreamCone, "cool"],
  [/фреш|сок|смузи|фрукт|ягод/i, Cherry, "berry"],
  [/чай|матча|трав/i, Leaf, "green"],
  [/напитк|лимонад|тоник|коктейл|холодн/i, CupSoda, "cool"],
  [/завтрак|яичниц|омлет/i, EggFried, "warm"],
  [/пицц/i, Pizza, "warm"],
  [/сендвич|с[эе]ндвич|бургер|тост/i, Sandwich, "warm"],
  [/мясо|стейк|гриль/i, Beef, "berry"],
  [/салат|овощ/i, Salad, "green"],
  [/суп|бульон/i, Soup, "green"],
  [/горяч|второе/i, CookingPot, "warm"],
  [/закуск|кухня|еда/i, Utensils],
];

function categoryIcon(name, section) {
  return categoryIcons.find(([pattern]) => pattern.test(name))
    ?? categoryIcons.find(([pattern]) => pattern.test(section))
    ?? [null, LayoutGrid];
}

export default function POSPage(props) {
  const { search } = useLocation();
  const requestedOrderId = Number(new URLSearchParams(search).get("addTo"));
  const routeOrderId = Number.isSafeInteger(requestedOrderId) && requestedOrderId > 0 ? requestedOrderId : null;
  return <Register key={routeOrderId ?? "new"} {...props} routeOrderId={routeOrderId} />;
}

const shiftActions = {
  in: { title: "Внести в кассу", label: "Сумма внесения", action: "Внести" },
  out: { title: "Изъять из кассы", label: "Сумма изъятия", action: "Изъять" },
  close: { title: "Закрыть смену", label: "Фактически в кассе", action: "Да, закрыть смену" },
};

function ShiftBalance({ shift }) {
  const rows = [
    ["При открытии", shift.openingCash],
    ["Продажи за наличные", shift.cashSales],
    ["Внесено", shift.cashIn],
    ["Изъято", -shift.cashOut],
    shift.debtCash > 0 && ["Погашение долгов", shift.debtCash],
    shift.cashExpenses > 0 && ["Расходы из кассы", -shift.cashExpenses],
    shift.ownerCash && ["Расчёты с владельцем", shift.ownerCash],
  ].filter(Boolean);
  return (
    <details className="pos-shift-balance">
      <summary>
        <span>По учёту в кассе</span>
        <strong>{formatMoney(shift.expectedCash)} ₽</strong>
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <dl>
        {rows.map(([label, amount]) => (
          <div key={label}><dt>{label}</dt><dd>{formatMoney(amount)} ₽</dd></div>
        ))}
      </dl>
    </details>
  );
}

function EntryDialog({ title, section, action, danger = false, onClose, onSubmit, children }) {
  const formId = useId();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async event => {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await onSubmit(new FormData(event.currentTarget));
    } catch (e) {
      setError(e?.message || "Не удалось выполнить операцию. Попробуйте ещё раз.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <Modal title={title} section={section} legacyLight={false} onClose={busy ? undefined : onClose} zIndex={60}
      footer={<>
        {error && <p className="pos-entry-error pos-dialog-loss" role="alert">{error}</p>}
        <div className="pos-entry-actions">
          <button type="button" className="pos-dialog-button" disabled={busy} onClick={onClose}>Отмена</button>
          <button type="submit" form={formId} className={danger ? "pos-dialog-danger" : "pos-dialog-action"} disabled={busy}>
            {busy ? "Подождите…" : action}
          </button>
        </div>
      </>}>
      <form id={formId} onSubmit={submit} onChange={() => setError("")} aria-busy={busy}
        onClick={event => { if (event.target.closest("button")) setError(""); }}>
        <fieldset className="pos-entry-fields" disabled={busy}>{children}</fieldset>
      </form>
    </Modal>
  );
}

function AccountsDialog({ cards, fromPayment, onAdd, onRemove, onClose }) {
  const [creating, setCreating] = useState(fromPayment || !cards.length);
  const [removing, setRemoving] = useState(null);
  const back = () => fromPayment || !cards.length ? onClose() : setCreating(false);
  if (creating) return (
    <EntryDialog title="Новый счёт" section="Оплата переводом" action="Добавить счёт" onClose={back}
      onSubmit={async fields => {
        const name = fields.get("name").trim();
        if (!name) throw new Error("Введите название счёта");
        await onAdd({ name, owner: fields.get("owner").trim() });
        if (fromPayment) onClose();
        else setCreating(false);
      }}>
      <label className="pos-entry-field">
        <span>Название счёта</span>
        <input data-initial-focus name="name" autoComplete="off" placeholder="Например, Сбер" className="pos-dialog-input" />
      </label>
      <label className="pos-entry-field">
        <span>Получатель или заметка <small>необязательно</small></span>
        <input name="owner" autoComplete="off" placeholder="Например, Анна К." className="pos-dialog-input" />
      </label>
    </EntryDialog>
  );
  if (removing) return (
    <EntryDialog title="Удалить счёт?" section="Оплата переводом" action="Удалить" danger
      onClose={() => setRemoving(null)} onSubmit={async () => { await onRemove(removing.id); setRemoving(null); }}>
      <p className="pos-entry-note">Счёт «{removing.name}{removing.owner && ` · ${removing.owner}`}» исчезнет из списка для перевода. Прошлые продажи сохранятся.</p>
    </EntryDialog>
  );
  return (
    <Modal title="Счета для перевода" onClose={onClose} legacyLight={false} zIndex={60}
      footer={<button type="button" className="pos-dialog-action pos-account-add" onClick={() => setCreating(true)}>
        <Plus size={17} aria-hidden="true" />Добавить счёт
      </button>}>
      {cards.length ? <ul className="pos-accounts">
        {cards.map(card => <li key={card.id}>
          <CreditCard size={19} aria-hidden="true" />
          <div><strong>{card.name}</strong>{card.owner && <small>{card.owner}</small>}</div>
          <button type="button" onClick={() => setRemoving(card)} className="pos-dialog-icon"
            aria-label={`Удалить счёт «${card.name}${card.owner ? " · " + card.owner : ""}»`} title="Удалить счёт"><Trash2 size={17} aria-hidden="true" /></button>
        </li>)}
      </ul> : <p className="pos-entry-note">Счетов для перевода пока нет.</p>}
    </Modal>
  );
}

function CustomItemDialog({ onAdd, onClose }) {
  const [amount, setAmount] = useState("");
  const [quantity, setQuantity] = useState("1");
  const price = parseCash(amount);
  const qty = num(quantity);
  const validPrice = Number.isFinite(price) && price > 0;
  const validQuantity = Number.isSafeInteger(qty) && qty > 0;
  const total = validPrice && validQuantity ? lineTotal({ price, qty }) : NaN;
  const add = fields => {
    const name = fields.get("name").trim();
    if (!name) throw new Error("Введите название позиции");
    if (!validPrice) throw new Error("Введите цену больше нуля с точностью до копеек");
    if (!validQuantity) throw new Error("Укажите целое количество больше нуля");
    onAdd({ name, price, qty });
  };
  return (
    <EntryDialog title="Произвольная позиция" section="Касса" action="Добавить в чек" onClose={onClose} onSubmit={add}>
      <label className="pos-entry-field">
        <span>Название в чеке</span>
        <input data-initial-focus name="name" autoComplete="off" className="pos-dialog-input" placeholder="Например, Пакет" />
      </label>
      <div className="pos-entry-pair">
        <label className="pos-entry-field">
          <span>Цена за шт., ₽</span>
          <input type="text" inputMode="decimal" autoComplete="off" className="pos-dialog-input"
            placeholder="0,00" value={amount} onChange={event => setAmount(event.target.value)} />
        </label>
        <div className="pos-entry-field">
          <label htmlFor="pos-custom-qty">Количество</label>
          <div className="pos-entry-stepper">
            <button type="button" aria-label="Уменьшить количество" disabled={!validQuantity || qty <= 1}
              onClick={() => setQuantity(String(qty - 1))}><Minus size={16} aria-hidden="true" /></button>
            <input id="pos-custom-qty" type="number" step="any" inputMode="numeric"
              value={quantity} onChange={event => setQuantity(event.target.value)} />
            <button type="button" aria-label="Увеличить количество" disabled={qty >= Number.MAX_SAFE_INTEGER}
              onClick={() => setQuantity(String(validQuantity ? qty + 1 : 1))}><Plus size={16} aria-hidden="true" /></button>
          </div>
        </div>
      </div>
      <div className="pos-entry-total">
        <span>Сумма позиции</span>
        <output>{Number.isFinite(total) ? `${formatMoney(total)} ₽` : "—"}</output>
      </div>
      <p className="pos-entry-note">Только для этого чека. Остатки на складе не изменятся.</p>
    </EntryDialog>
  );
}

function CashierLabel({ name, selectable }) {
  return <>
    <UserRound size={18} aria-hidden="true" />
    <span className="pos-seller-label"><span>Кассир</span><strong>{name}</strong></span>
    {selectable && <ChevronDown size={16} aria-hidden="true" />}
  </>;
}

function DebtCustomerField({ customers, value, onChange, disabled }) {
  const [expanded, setExpanded] = useState(true);
  const [active, setActive] = useState(-1);
  const list = useRef(null);
  const matches = useMemo(() => {
    const query = value.trim().toLowerCase();
    return asArray(customers).filter(customer => customer?.name && String(customer.name).toLowerCase().includes(query));
  }, [customers, value]);
  const open = expanded && matches.length > 0;
  const selected = open && matches[active];

  useLayoutEffect(() => {
    if (!list.current) return;
    if (active < 0) list.current.scrollTop = 0;
    else list.current.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active, value]);

  const update = (name, showResults) => {
    setExpanded(showResults);
    setActive(-1);
    onChange(name);
  };
  const handleKey = event => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setExpanded(false);
      setActive(-1);
    } else if (event.key === "Enter" && selected) {
      event.preventDefault();
      update(selected.name, false);
    } else if (matches.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      setExpanded(true);
      const last = matches.length - 1;
      setActive(event.key === "ArrowDown" ? (active + 1) % matches.length : active <= 0 ? last : active - 1);
    }
  };

  return (
    <div className="pos-payment-fields">
      <label htmlFor="pos-debt-name">
        На кого записать долг
        {open && <span className="pos-debt-count" aria-hidden="true">Найдено {matches.length}</span>}
      </label>
      <input id="pos-debt-name" role="combobox" autoComplete="off" aria-autocomplete="list"
        aria-expanded={open} aria-controls={open ? "pos-debt-customers" : undefined}
        aria-activedescendant={selected ? `pos-customer-${selected.id}` : undefined}
        placeholder="Имя клиента" value={value} disabled={disabled}
        onChange={event => update(event.target.value, true)} onKeyDown={handleKey}
        onClick={() => setExpanded(true)} onFocus={() => setExpanded(true)} onBlur={() => setActive(-1)} />
      {open && <div ref={list} id="pos-debt-customers" className="pos-debt-suggestions" role="listbox" aria-label="Клиенты">
        {matches.map((customer, index) => (
          <button type="button" key={customer.id} id={`pos-customer-${customer.id}`} role="option"
            aria-selected={index === active} tabIndex={-1} disabled={disabled}
            onMouseDown={event => event.preventDefault()} onClick={() => update(customer.name, false)}>
            <span>{customer.name}</span><small>Долг {formatMoney(customer.debtTotal || 0)} ₽</small>
          </button>
        ))}
      </div>}
    </div>
  );
}

function Register({ canRecordExpense = true, currentProfile, ownerName, openProfile, isWorker, employees = [], onProfileChange, readProfile = getCurrentProfile, onShiftClosed, onExit, routeOrderId, receiptSettingsPath }) {
  const navigate = useNavigate();
  const session = getSession();
  const isWorkspaceUser =
    isWorker || session?.role === "worker" || session?.role === "workspace";
  const accountName = ownerName || session?.ownerName || session?.username || "Владелец";
  const activeWorkerName = employees.find(e => e.id === currentProfile?.id)?.displayName ||
    currentProfile?.name || (isWorkspaceUser ? "Выбрать кассира" : accountName);
  const canSwitchCashier = Boolean(onProfileChange && (isWorkspaceUser || employees.length));
  const requireCashier = () => {
    // В автономной демо-кассе оператор задан напрямую, без профиля в хранилище.
    const active = isWorker || onProfileChange ? readProfile() : currentProfile;
    const cashier = checkoutCashier(currentProfile, active, isWorkspaceUser, accountName);
    if (!cashier) {
      openProfile?.();
      window.notify?.("Выберите кассира и подтвердите операцию ещё раз.", "warning");
    }
    return cashier;
  };

  const [sections, setSections] = useState([]);
  const [categories, setCategories] = useState([]);
  const [products, setProducts] = useState([]);
  const [cards, setCards] = useState([]);
  const [warehouseItems, setWarehouseItems] = useState([]);

  const [selectedSectionId, setSelectedSectionId] = useState("all");
  const [openedCategory, setOpenedCategory] = useState(null);
  const [search, setSearch] = useState("");
  const menuScrollRef = useRef(null);
  useLayoutEffect(() => {
    if (menuScrollRef.current) menuScrollRef.current.scrollTop = 0;
  }, [selectedSectionId, openedCategory?.id, search]);
  const [mobileCartOpen, setMobileCartOpen] = useState(false);
  const receiptDrawer = useMediaQuery(receiptDrawerQuery);
  const receiptRef = useRef(null);
  const [menuToolsOpen, setMenuToolsOpen] = useState(false);
  const [menuLoading, setMenuLoading] = useState(true);
  const [menuLoadError, setMenuLoadError] = useState("");

  const [cart, setCart] = useState([]);
  const [inlineOrder, setInlineOrder] = useState(null);
  const [routeOrder, setRouteOrder] = useState(null);
  const [additions, setAdditions] = useState([]);
  const additionRequestRef = useRef(null);
  const [retryAddition, setRetryAddition] = useState(false);
  const [discount, setDiscount] = useState("");
  const [paymentModal, setPaymentModal] = useState(false);
  const [customModal, setCustomModal] = useState(false); // «доп. позиция»: свободная продажа по названию+цене
  const [submitting, setSubmitting] = useState(false); // защита от двойного проведения продажи
  const submittingRef = useRef(false); // синхронный ref-гвард: state обновляется асинхронно, между двумя быстрыми тапами disabled не успевает проставиться
  const saleClientRef = useRef(null); // идемпотентность: стабильный ключ попытки продажи (тот же при ретрае после таймаута), сбрасывается после успеха
  const [paymentType, setPaymentType] = useState("cash");
  const [paidAmount, setPaidAmount] = useState("");
  const [cardId, setCardId] = useState("");
  const [debtName, setDebtName] = useState("");
  const [debtCustomers, setDebtCustomers] = useState([]);

  const [productModal, setProductModal] = useState(false);
  const [menuGroup, setMenuGroup] = useState(null);
  // Денежная смена (касса)
  const registerShift = useCashShift();
  const { cashShift, shiftUnavailable, loadCashShift, setCashShift } = registerShift;
  const [expenseCashier, setExpenseCashier] = useState(null);
  const [shiftModal, setShiftModal] = useState(null);
  const [shiftInput, setShiftInput] = useState("");
  const [shiftNote, setShiftNote] = useState("");
  const [shiftResult, setShiftResult] = useState(null); // итог закрытия
  const [cashCheckModal, setCashCheckModal] = useState(false); // «Проверить кассу» — просмотр текущей наличности
  const businessDay = useBusinessDay();
  const { today, yesterday, opensAt, closesAt, resetAt, utcOffsetMinutes } = businessDay;
  const pointId = workspaceAccountId();
  const dayScope = [pointId, today, opensAt, closesAt, resetAt, utcOffsetMinutes].join("|");

  // Карты (счета для оплаты переводом): добавление прямо из кассы.
  const [cardModal, setCardModal] = useState(false);
  const refreshCards = async (fallback) => {
    try { setCards((await get("/cards")) || []); }
    catch { setCards(cards => fallback(asArray(cards))); }
  };
  const addCard = async fields => {
    const saved = await post("/cards", fields);
    await refreshCards(cards => saved?.id ? [saved, ...cards] : cards);
    if (saved?.id) setCardId(String(saved.id));
    window.notify?.("Счёт добавлен", "success");
  };
  const removeCard = async id => {
    await del(`/cards/${id}`);
    if (String(cardId) === String(id)) setCardId("");
    await refreshCards(cards => cards.filter(card => card.id !== id));
  };

  // Итоги рабочего дня и наличность за всю открытую смену считаются независимо.
  const loadCashCheck = useCallback(async (date) => {
    const [stats] = await Promise.all([
      date ? get(`/sales/stats?from=${date}&to=${date}`, { cache: "no-store" }).catch(() => null) : null,
      loadCashShift(),
    ]);
    return stats;
  }, [loadCashShift]);
  const { data: todayStats, loading: cashCheckLoading, refresh: refreshCashCheck } =
    useDayReport(cashCheckModal, today, dayScope, loadCashCheck);
  const [shiftWarning, setShiftWarning] = useState("");
  const openCashCheck = (warning = "") => {
    setShiftWarning(typeof warning === "string" ? warning : "");
    setCashCheckModal(true);
  };

  // Чеки группируются по кассовому дню, включая вручную закрытые смены.
  const [receiptsModal, setReceiptsModal] = useState(false);
  const [receiptsDay, setReceiptsDay] = useState("today"); // 'today' | 'yesterday'
  const receiptsDate = receiptsDay === "yesterday" ? yesterday : today;
  const { data: receiptsSales, loading: receiptsLoading, error: receiptsError, refresh: refreshReceipts } =
    useDayReport(receiptsModal && !!receiptsDate, receiptsDate, dayScope, loadDayReceipts);
  const [saleToDelete, setSaleToDelete] = useState(null);
  const [printerModal, setPrinterModal] = useState(false);
  const printer = useReceiptPrinter();
  const canConnectPrinter = Boolean(printer.driver && !printer.connected && !printer.connecting);
  const printerModel = printer.settings.printerAlias && (printer.epson ? printer.settings.epsonHost : printer.settings.deviceName);
  const printerTitle = printerModel && printerModel !== printer.printerName ? `${printer.printerName} · ${printerModel}` : printer.printerName;
  const printerLabel = printer.changedDevice ? "Заблокирован"
    : printer.systemPrint ? "Настроить"
    : printer.state === "connected" && printer.driver ? "Подключён" : printer.stateLabel;
  const printerInfo = [printer.pointName, printerTitle, printer.systemPrint ? "Выбор при печати" : printer.error || printer.stateLabel].join(" · ");
  const [receiptIssuing, setReceiptIssuing] = useState(false);
  const [purchaseReceipt, setPurchaseReceipt] = useState(null);
  const afterSaleDeleted = () => {
    refreshReceipts();
    loadCashShift();
  };
  const openReceipts = () => {
    setReceiptsModal(true);
    setReceiptsDay("today");
  };
  const switchReceiptsDay = (day) => {
    if (day === receiptsDay) refreshReceipts();
    else setReceiptsDay(day);
  };
  useEffect(() => {
    if (!receiptsModal) return;
    let active = true;
    setReceiptIssuing(false);
    get("/receipts/status").then((result) => {
      if (active) setReceiptIssuing(result?.enabled === true);
    }).catch(() => {});
    return () => { active = false; };
  }, [receiptsModal, pointId]);

  // «К оплате» прямо из кассы: счётчик отложенных чеков + модалка приёма оплаты.
  const [pendingModal, setPendingModal] = useState(null);
  const [pendingCount, setPendingCount] = useState(0);
  const refreshPendingCount = useCallback(async () => {
    try {
      const r = await get("/pending-sales");
      setPendingCount(Array.isArray(r) ? r.length : 0);
    } catch { /* ignore */ }
  }, []);
  useEffect(() => {
    refreshPendingCount();
    const onChange = () => { refreshPendingCount(); loadCashShift(); };
    window.addEventListener("sales-pending-change", onChange);
    return () => window.removeEventListener("sales-pending-change", onChange);
  }, [refreshPendingCount, loadCashShift]);

  useEffect(() => {
    if (routeOrderId === null) return;
    let active = true;
    get("/pending-sales").then((list) => {
      if (!active) return;
      const sale = asArray(list).find((item) => Number(item.id) === routeOrderId);
      setRouteOrder({ id: routeOrderId, sale, error: sale ? "" : "Этот чек уже оплачен или отменён." });
    }).catch((error) => {
      if (active) setRouteOrder({ id: routeOrderId, error: error.message || "Не удалось загрузить чек." });
    });
    return () => { active = false; };
  }, [routeOrderId]);

  // Онлайн-заказы с сайта: вкладка «Заказы» в кассе. Опрашиваем каждые 5с — новый
  // заказ появляется САМ, без перезагрузки, со звонком.
  const [ordersModal, setOrdersModal] = useState(false);
  const [orders, setOrders] = useState([]);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersCount, setOrdersCount] = useState(0);
  const [activeOnlineOrderId, setActiveOnlineOrderId] = useState(null);
  const prevOrdersCountRef = useRef(0);
  const firstOrdersLoadRef = useRef(true);

  // Звук на заказы. Новый заказ → ГОЛОС «У вас новый заказ» (+ колокольчик для
  // привлечения). Напоминание раз в 2 мин → ДРУГОЙ звук (тройной колокол).
  // Всё синтезом (Web Audio + Speech), без файлов. Контекст/речь разблокируем по
  // первому касанию (политика автоплея браузеров).
  const audioCtxRef = useRef(null);
  const getAudioCtx = () => {
    if (!audioCtxRef.current) {
      try { audioCtxRef.current = new (window.AudioContext || window.webkitAudioContext)(); } catch { return null; }
    }
    return audioCtxRef.current;
  };
  // Колокольный тон: n ударов, с обертонами и длинным затуханием (громко).
  const playBell = (n = 1, base = 880, step = 0.4) => {
    const ctx = getAudioCtx();
    if (!ctx) return;
    try {
      if (ctx.state === "suspended") ctx.resume();
      const t0 = ctx.currentTime;
      for (let i = 0; i < n; i++) {
        const t = t0 + i * step;
        [[base, 0.6], [base * 2.0, 0.28], [base * 2.76, 0.14]].forEach(([f, amp]) => {
          const osc = ctx.createOscillator();
          const g = ctx.createGain();
          osc.type = "sine";
          osc.frequency.value = f;
          g.gain.setValueAtTime(0.0001, t);
          g.gain.exponentialRampToValueAtTime(amp, t + 0.008);
          g.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
          osc.connect(g);
          g.connect(ctx.destination);
          osc.start(t);
          osc.stop(t + 0.65);
        });
      }
    } catch { /* ignore */ }
  };
  const speak = (text) => {
    try {
      const synth = window.speechSynthesis;
      if (!synth) return false;
      synth.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "ru-RU";
      u.rate = 1;
      u.pitch = 1;
      u.volume = 1;
      const ru = (synth.getVoices() || []).find((v) => /ru/i.test(v.lang));
      if (ru) u.voice = ru;
      synth.speak(u);
      return true;
    } catch { return false; }
  };
  // Новый заказ: колокольчик + голос.
  const announceNewOrder = () => {
    playBell(1, 1046);
    if (!speak("У вас новый заказ")) playBell(2, 1046); // если голос недоступен — двойной колокол
  };
  // Напоминание про необработанный заказ: тройной колокол (другой звук, не голос).
  const playReminder = () => playBell(3, 740, 0.32);

  useEffect(() => {
    const unlock = () => {
      const ctx = getAudioCtx();
      if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
      // «прогреваем» голосовой список — чтобы русский голос подхватился заранее.
      try { window.speechSynthesis?.getVoices(); } catch { /* ignore */ }
    };
    window.addEventListener("pointerdown", unlock);
    window.addEventListener("keydown", unlock);
    return () => { window.removeEventListener("pointerdown", unlock); window.removeEventListener("keydown", unlock); };
  }, []);

  const refreshOrders = useCallback(async () => {
    try {
      const r = await get("/online-orders");
      const list = Array.isArray(r) ? r : [];
      setOrders(list);
      const newCount = list.filter((o) => o.status === "new").length;
      // Новый заказ (не на первой загрузке) — голос «У вас новый заказ» + тост.
      if (!firstOrdersLoadRef.current && newCount > prevOrdersCountRef.current) {
        announceNewOrder();
        window.notify?.("🛎 Новый заказ с сайта!", "success");
      }
      firstOrdersLoadRef.current = false;
      prevOrdersCountRef.current = newCount;
      setOrdersCount(newCount);
    } catch { /* ignore */ }
    // playChime использует только refs — стабильна; deps намеренно пустые.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    refreshOrders();
    const t = setInterval(refreshOrders, 5000);
    return () => clearInterval(t);
  }, [refreshOrders]);

  // Напоминание: пока есть НЕОБРАБОТАННЫЙ (новый) заказ — повторяем звонок каждые
  // 2 минуты, чтобы работник не пропустил. Как только заказ приняли — молчит.
  useEffect(() => {
    const t = setInterval(() => {
      if (prevOrdersCountRef.current > 0) {
        playReminder();
        window.notify?.("🛎 Есть необработанный заказ", "success");
      }
    }, 120000);
    return () => clearInterval(t);
    // playReminder использует только refs — стабильна.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openOrders = async () => {
    setOrdersModal(true);
    setOrdersLoading(true);
    try {
      await refreshOrders();
    } finally {
      setOrdersLoading(false);
    }
  };

  // Принять заказ в кассу: грузим позиции в корзину (сопоставляя с меню по имени,
  // чтобы списался склад и посчиталась себестоимость), помечаем заказ «в работе».
  const acceptOrder = async (o) => {
    const menu = Array.isArray(products) ? products : [];
    if (!canReplaceCart(saleClientRef)) return;
    if (cart.length && !saleClientRef.current && !window.confirm("Заменить текущую корзину заказом с сайта?")) return;
    const items = onlineCartItems(o, menu);
    if (!items.length) { window.notify?.("В заказе нет позиций", "error"); return; }
    const { total: basketTotal, valid: orderValid } = checkoutTotals(items);
    if (!orderValid || !items.length) { window.notify?.("Проверьте количество и цены в заказе", "error"); return; }
    if (basketTotal !== num(o.total) && !window.confirm(`На сайте указано ${formatMoney(o.total)} ₽, по позициям выходит ${formatMoney(basketTotal)} ₽. Загрузить позиции и проверить сумму в кассе?`)) return;
    try {
      await post(`/online-orders/${o.id}/status`, { status: "accepted" });
    } catch (e) {
      window.notify?.(e.message, "error");
      refreshOrders();
      return;
    }
    resetCartDetails();
    setCart(items);
    setActiveOnlineOrderId(o.id);
    setOrdersModal(false);
    await refreshOrders();
    window.notify?.("Заказ загружен в кассу — проверьте и пробейте", "success");
  };

  const rejectOrder = async (o) => {
    if (!window.confirm(`Отклонить заказ${o.customerName ? ` от ${o.customerName}` : ""}?`)) return;
    if (activeOnlineOrderId === o.id && !canReplaceCart(saleClientRef)) return;
    try { await post(`/online-orders/${o.id}/status`, { status: "rejected" }); }
    catch (e) { window.notify?.(e.message, "error"); refreshOrders(); return; }
    if (activeOnlineOrderId === o.id) { setCart([]); resetCartDetails(); }
    await refreshOrders();
  };


  // Кассовые движения — защита от двойного тапа (ref синхронный) + показ ошибки.
  const [shiftBusy, setShiftBusy] = useState(false);
  const [shiftError, setShiftError] = useState("");
  const shiftBusyRef = useRef(false);
  const shiftDraft = useRef(null);
  const needsStart = !cashShift && !shiftResult;
  const shiftID = cashShift?.id;
  useEffect(() => {
    // Не переносим ввод выдачи, закрытия или оплаты на другую смену.
    setShiftModal(null);
    setShiftInput("");
    setShiftNote("");
    setShiftError("");
    setExpenseCashier(null);
    setCashCheckModal(false);
    setPaymentModal(false);
  }, [shiftID]);
  const startShiftAction = (action) => {
    const cashier = requireCashier();
    if (!cashShift || !cashier) return;
    setCashCheckModal(false);
    setShiftError("");
    setShiftInput("");
    setShiftNote("");
    shiftDraft.current = {
      ...cashier, shiftId: cashShift.id, expectedCash: cashShift.expectedCash,
      clientRef: action === "close" ? undefined : newClientRef(),
    };
    setShiftModal(action);
  };
  const openExpense = () => {
    if (!canRecordExpense || !cashShift) return;
    const cashier = requireCashier();
    if (cashier) setExpenseCashier(cashier);
  };
  const runShift = async (fn) => {
    if (shiftBusyRef.current) return;
    if (pointId !== workspaceAccountId()) return setShiftError("Точка изменилась. Обновите страницу кассы.");
    const cashier = requireCashier();
    const draft = shiftDraft.current;
    if (!cashier || !draft || draft.employeeId !== cashier.employeeId || draft.employeeName !== cashier.employeeName || draft.shiftId !== cashShift?.id) {
      dismissShiftDialog();
      window.notify?.("Кассир или смена изменились. Откройте операцию заново.", "warning");
      return;
    }
    shiftBusyRef.current = true;
    setShiftError("");
    setShiftBusy(true);
    try { await fn(draft); }
    catch (e) {
      if (e.status === 409) {
        // Другой кассир изменил или уже закрыл смену. Не переносим сумму в новую.
        setShiftModal(null);
        setShiftInput("");
        setShiftNote("");
        openCashCheck(e.message);
      } else setShiftError(e.message || "Не удалось выполнить операцию по смене");
    }
    finally { shiftBusyRef.current = false; setShiftBusy(false); }
  };
  const shiftAmount = parseCash(shiftInput);
  const shiftAmountValid = Number.isFinite(shiftAmount);
  const shiftDifference = cashPayment(cashShift?.expectedCash, shiftInput).change;
  const addShiftMovement = async (type) => {
    if (!shiftAmountValid || shiftAmount <= 0 || !cashShift?.id) return;
    await runShift(async draft => {
      const r = await post("/cash/movement", {
        ...draft, type, amount: shiftAmount, note: shiftNote, by: draft.employeeName,
      }, { dataAccountId: pointId });
      if (r?.shift?.id !== cashShift.id) throw new Error("Запись не подтверждена. Проверьте сумму в кассе.");
      setCashShift(r.shift, r.businessDate);
      window.notify?.(`${type === "out" ? "Изъято" : "Внесено"} ${formatMoney(shiftAmount)} ₽ · ${draft.employeeName}`, "success");
      setShiftModal(null); setShiftInput(""); setShiftNote("");
    });
  };
  const closeShift = async () => {
    if (!shiftAmountValid || !cashShift?.id) return;
    await runShift(async draft => {
      const r = await post("/cash/shift/close", {
        ...draft, countedCash: shiftAmount, closedBy: draft.employeeName, note: shiftNote,
      }, { dataAccountId: pointId });
      if (r?.open !== false || !Number.isFinite(r.countedCash)) throw new Error("Закрытие не подтверждено. Проверьте смену.");
      setShiftResult(r);
      setCashShift(null);
      setShiftModal(null); setShiftInput(""); setShiftNote("");
      await loadCashShift();
    });
  };
  const shiftFormId = useId();
  const shiftAction = shiftActions[shiftModal];
  const shiftMovement = shiftModal === "in" || shiftModal === "out";
  const shiftAmountAllowed = shiftAmountValid && (!shiftMovement || shiftAmount > 0);
  const cashAfter = shiftMovement && shiftAmountAllowed
    ? num(cashShift?.expectedCash) + (shiftModal === "out" ? -shiftAmount : shiftAmount) : null;
  const shiftInputError = !shiftInput || shiftAmountAllowed ? "" : shiftAmountValid
    ? "Введите сумму больше нуля"
    : "Укажите сумму от 0 ₽ с точностью до копеек";
  const dismissShiftDialog = () => { setShiftModal(null); setShiftError(""); };
  const submitShift = event => {
    event.preventDefault();
    if (shiftBusy || !shiftAmountAllowed) return;
    if (shiftMovement) addShiftMovement(shiftModal);
    else if (shiftModal === "close") closeShift();
  };
  const dismissShiftResult = () => {
    setShiftResult(null);
    onShiftClosed?.();
  };

  const [error, setError] = useState("");

  // Safe array guards
  const safe_sections = Array.isArray(sections) ? sections : [];
  const safe_categories = Array.isArray(categories) ? categories : [];
  const safe_cards = Array.isArray(cards) ? cards : [];
  const safe_warehouseItems = Array.isArray(warehouseItems) ? warehouseItems : [];
  const pendingOrder = inlineOrder || (routeOrder?.id === routeOrderId ? routeOrder?.sale : null);
  const editingOrder = Boolean(pendingOrder);
  const safe_cart = asArray(editingOrder ? additions : cart);
  const setDraftItems = editingOrder ? setAdditions : setCart;
  const additionsLocked = editingOrder && (submitting || retryAddition);

  const load = async () => {
    setMenuLoading(true);
    setMenuLoadError("");
    try {
      const [sectionList, categoryList, productList, crds, warehouseList, debtCustomerList] = await Promise.all([
        get("/product-types"),
        get("/product-categories"),
        get("/menu-products"),
        get("/cards"),
        get("/warehouse/items").catch(() => []),
        get("/debt-customers").catch(() => []),
      ]);
      setSections(sectionList || []);
      setCategories(categoryList || []);
      setProducts(productList || []);
      setCards(crds || []);
      setWarehouseItems(warehouseList || []);
      setDebtCustomers(debtCustomerList || []);
    } catch (error) {
      setMenuLoadError(error.message);
      throw error;
    } finally {
      setMenuLoading(false);
    }
  };

  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, []);

  const availableProducts = useMemo(
    () => asArray(products).filter((product) => !product.hidden && !product.isExtra),
    [products]
  );
  const { visibleCategories, productsByCategory } = useMemo(() => {
    const list = asArray(categories).filter(category =>
      selectedSectionId === "all" || String(category.typeId) === selectedSectionId
    );
    const groups = new Map(list.map(category => [String(category.id), []]));
    const ungrouped = [];
    for (const product of availableProducts) {
      const group = groups.get(String(product.categoryId));
      if (group) group.push(product);
      else if (selectedSectionId === "all" || String(product.typeId) === selectedSectionId) ungrouped.push(product);
    }
    // Keep products without a folder accessible without creating a real category.
    if (ungrouped.length) {
      list.push({ id: 0, name: "Без категории" });
      groups.set("0", ungrouped);
    }
    return { visibleCategories: list, productsByCategory: groups };
  }, [categories, selectedSectionId, availableProducts]);

  const showCategoryOverview = !openedCategory && !search.trim();
  const displayProducts = useMemo(() => {
    if (showCategoryOverview) return [];
    const items = openedCategory ? productsByCategory.get(String(openedCategory.id)) || [] : availableProducts;
    const query = search.trim().toLowerCase();
    return query ? items.filter(product => String(product.name || "").toLowerCase().includes(query)) : items;
  }, [availableProducts, openedCategory, productsByCategory, search, showCategoryOverview]);

  const sectionNames = new Map(safe_sections.map(section => [String(section.id), prettyName(section.name)]));
  const categoryNames = new Map(safe_categories.map((category) => [String(category.id), prettyName(category.name)]));
  const cartQuantities = new Map();
  for (const item of safe_cart) cartQuantities.set(item.productId, (cartQuantities.get(item.productId) || 0) + item.qty);
  const cartItemCount = safe_cart.reduce((count, item) => count + num(item.qty), 0);
  const extraProducts = useMemo(
    () => (Array.isArray(products) ? products : []).filter((product) => product.isExtra && !product.hidden),
    [products]
  );

  const existingItems = asArray(pendingOrder?.items);
  const { subtotal, discountPct, discountAmount, total, valid, validDiscount } = checkoutTotals(
    [...existingItems, ...safe_cart], editingOrder ? pendingOrder.discountPercent : discount
  );
  const { received, validAmount, change, insufficient } = cashPayment(total, paidAmount);

  const addToCart = (p) => {
    if (additionsLocked) return;
    setDraftItems((prev) => {
      const exists = prev.find(i => i.productId === p.id && Number(i.price) === Number(p.price));

      if (exists) {
        return prev.map((i) =>
          i === exists ? { ...i, qty: i.qty + 1 } : i
        );
      }

      return [
        ...prev,
        {
          productId: p.id,
          name: p.name,
          type: p.typeName || p.type,
          qty: 1,
          price: p.price,
          cost: p.cost,
        },
      ];
    });
  };

  // Доп. позиция: свободная продажа по названию + цене (нет в меню). productId<0 —
  // уникальный локальный ключ; на бэк уйдёт как productId 0 (без списания склада).
  const addCustomItem = ({ name, price, qty }) => {
    if (additionsLocked) return;
    setDraftItems((prev) => [
      ...prev,
      { productId: -(Date.now() + Math.floor(Math.random() * 1000)), name, type: "Доп. позиция", qty, price, cost: 0, custom: true },
    ]);
    setCustomModal(false);
    setError("");
  };

  const resetCartDetails = () => {
    saleClientRef.current = null;
    setActiveOnlineOrderId(null);
    setDiscount("");
    setPaidAmount("");
    setCardId("");
    setDebtName("");
    setPaymentType("cash");
  };

  const reduceLine = (entry, remove = false) => {
    if (additionsLocked) return;
    if (!editingOrder && safe_cart.length === 1 && (remove || entry.qty <= 1)) {
      if (!canReplaceCart(saleClientRef)) return;
      resetCartDetails();
    }
    setDraftItems(prev => prev.map(item => lineKey(item) === lineKey(entry)
      ? { ...item, qty: remove ? 0 : item.qty - 1 } : item).filter(item => item.qty > 0));
  };

  const increaseCartItem = (entry) => {
    if (additionsLocked) return;
    setDraftItems(prev => prev.map(item => lineKey(item) === lineKey(entry) ? { ...item, qty: item.qty + 1 } : item));
  };

  const clearCart = () => {
    if (additionsLocked) return;
    if (!editingOrder && saleClientRef.current) {
      if (!canReplaceCart(saleClientRef)) return;
    } else if (!window.confirm(editingOrder ? "Убрать все новые позиции?" : `Очистить чек (${safe_cart.length} поз.)?`)) return;
    setDraftItems([]);
    if (!editingOrder) resetCartDetails();
  };

  const menuTypeId = openedCategory?.typeId || (selectedSectionId !== "all" ? selectedSectionId : undefined);
  const addGroup = (kind, created) => {
    const setItems = kind === "type" ? setSections : setCategories;
    setItems(items => [...asArray(items), created]);
  };
  const showMenuGroup = (sectionId, category) => {
    setMenuGroup(null);
    setSelectedSectionId(String(sectionId));
    setOpenedCategory(category);
    setSearch("");
    setError("");
  };

  const createProduct = async payload => {
    await post("/menu-products", payload);
    setProductModal(false);
    window.notify?.("Товар добавлен", "success");
    const folder = safe_categories.find(item => String(item.id) === String(payload.categoryId));
    showMenuGroup(folder?.typeId || "all", folder || null);
    // Товар уже создан. При сбое обновляем только список, без повторного POST.
    load().catch(e => setError(e.message));
  };

  const draftPayload = () => safe_cart.map((item) => ({
      productId: Math.max(0, Number(item.productId || item.id || 0)),
      name: item.name,
      type: item.type,
      qty: num(item.qty),
      price: num(item.price),
      cost: num(item.cost),
  }));
  const salePayload = (cashier, override = {}) => ({
    ...cashier,
    onlineOrderId: activeOnlineOrderId || 0,
    discountPercent: discountPct,
    items: draftPayload(),
    ...override,
  });

  const startAddition = (sale) => {
    setPendingModal(null);
    setInlineOrder(sale);
    setAdditions([]);
    setMenuToolsOpen(false);
    setOpenedCategory(null);
    setSelectedSectionId("all");
    setSearch("");
    setError("");
  };

  const returnToPending = (message = "") => {
    const id = pendingOrder?.id ?? routeOrderId;
    setInlineOrder(null);
    setAdditions([]);
    setMobileCartOpen(false);
    setError("");
    setRetryAddition(false);
    additionRequestRef.current = null;
    if (inlineOrder) {
      setPendingModal({ id, message });
    } else {
      navigate(`/pending-payments${id ? `?order=${id}` : ""}`, { replace: true, state: { additionMessage: message } });
    }
  };

  const cancelAddition = () => {
    if (submittingRef.current) return;
    const warning = retryAddition
      ? "Ответ о сохранении не получен. Вернуться к списку и проверить заказ?"
      : "Вернуться к заказу без добавленных позиций?";
    if (safe_cart.length && !window.confirm(warning)) return;
    returnToPending();
  };

  const saveAddition = async () => {
    if (!editingOrder || !safe_cart.length || submittingRef.current) return;
    const payload = additionRequestRef.current || {
      items: draftPayload(),
      clientRef: newClientRef(),
    };
    additionRequestRef.current = payload;
    submittingRef.current = true;
    setSubmitting(true);
    setError("");
    try {
      const saved = await post(`/pending-sales/${pendingOrder.id}/items`, payload);
      if (Number(saved?.id) !== Number(pendingOrder.id)) throw new Error("Сервер не подтвердил дополнение");
      window.dispatchEvent(new Event("sales-pending-change"));
      returnToPending(`Чек №${saved.id} дополнен · к оплате ${formatMoney(saved.total)} ₽`);
    } catch (err) {
      const unknown = !err.status || err.status >= 500;
      if (!unknown) additionRequestRef.current = null;
      setRetryAddition(unknown);
      setError(unknown
        ? "Сохранение не подтверждено. Повторите запрос — позиции не добавятся дважды."
        : err.message || "Не удалось дополнить заказ.");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const resetSale = async () => {
    setMobileCartOpen(false);
    setCart([]);
    resetCartDetails();
    setPaymentModal(false);
    // Меню уже в состоянии и во время продажи не меняется — НЕ перезагружаем всё
    // (раньше здесь был полный load() из ~6 эндпоинтов, включая N+1 /menu-products,
    // после КАЖДОГО чека — он подвешивал кнопку оплаты). Обновляем только кассовую
    // смену (ящик меняется на нал), fire-and-forget, + сигнал «ожидание оплаты».
    window.dispatchEvent(new Event("sales-pending-change"));
  };

  const confirmSale = () => {
    setError("");

    if (!requireCashier()) return;

    if (!safe_cart.length) {
      window.notify?.("Корзина пустая — добавьте товар", "error");
      return setError("Корзина пустая");
    }

    setPaymentType("cash");
    setPaymentModal(true);
  };

  const submitSale = async (mode) => {
    if (!cashShift?.id) return;
    if (pointId !== workspaceAccountId()) return setError("Точка изменилась. Обновите страницу кассы.");
    setError("");

    if (!safe_cart.length || !valid) return setError("Проверьте состав и скидку чека");
    if (mode === "cash" && !validAmount) return setError("Введите корректную сумму");
    if (mode === "cash" && insufficient) {
      return setError("Полученная сумма меньше суммы чека");
    }
    if (mode === "transfer" && !cardId) return setError("Выберите карту");
    if (mode === "debt" && !debtName.trim()) return setError("Введите имя клиента");

    if (submittingRef.current) return; // синхронный гвард против двойного тапа (после валидаций, чтобы ранний return не оставил ref навсегда true)
    const cashier = requireCashier();
    if (!cashier) return;
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const pending = mode === "pending";
      const payload = pending ? salePayload(cashier) : salePayload(cashier, {
        cardId: mode === "transfer" ? Number(cardId) : 0,
        paymentType: mode,
        cashGiven: mode === "cash" ? received : 0,
        customerName: mode === "debt" ? debtName.trim() : "",
      });
      // Смена проверяется при записи. Повтор того же чека после сбоя связи
      // сохраняет прежний clientRef даже после закрытия смены.
      const submit = pending ? post : (path, body) => post(path, { ...body, shiftId: cashShift.id }, { dataAccountId: pointId });
      const completed = await saveCheckout(submit, saleClientRef, pending ? "/pending-sales" : "/sales", payload);

      // Если пробили заказ с сайта — закрываем его (уходит из «Заказов»).
      if (activeOnlineOrderId) refreshOrders();
      await resetSale();
      if (completed?.receipt) setPurchaseReceipt({ saleId: completed.receipt.saleId, initialReceipt: completed.receipt });
      const confirmation = pending ? "Чек отложен в раздел «К оплате»" : mode === "debt" ? "Долг сохранён" : "Продажа сохранена";
      window.notify?.(canSwitchCashier && completed.employeeName ? `${confirmation} · ${completed.employeeName}` : confirmation, "success");
    } catch (e) {
      if (e.code === "shift_required") {
        setPaymentModal(false);
        await loadCashShift(true);
        window.notify?.("Смена изменилась. Корзина сохранена. Проверьте чек перед оплатой.", "warning");
      } else setError(e?.message || "Не удалось провести продажу. Попробуйте снова.");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const drawerOpen = receiptDrawer && mobileCartOpen;
  const drawerFocused = !needsStart && drawerOpen && !paymentModal && !customModal && !cardModal;
  useDialogFocus(receiptRef, drawerFocused);
  useEffect(() => {
    if (!drawerFocused) return;
    const onKey = (event) => {
      if (event.key === "Escape") setMobileCartOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerFocused]);

  if (routeOrderId !== null && !pendingOrder) {
    const message = routeOrder?.id === routeOrderId && routeOrder.error;
    return (
      <div className="pos-shell">
        <div className="pos-menu-empty pos-open-order" role={message ? "alert" : "status"}>
          <Receipt size={32} />
          <h1>{message ? `Чек №${routeOrderId} недоступен` : `Открываем чек №${routeOrderId}…`}</h1>
          {message && <p>{message}</p>}
          <button type="button" className="pos-button" onClick={() => returnToPending()}>К ожидающим заказам</button>
        </div>
      </div>
    );
  }

  const checkoutAction = editingOrder ? saveAddition : confirmSale;
  const checkoutLabel = editingOrder
    ? (submitting ? "Сохраняем…" : retryAddition ? "Повторить сохранение" : "Сохранить дополнение")
    : "Перейти к оплате";
  const checkoutDisabled = !safe_cart.length || submitting || !valid;
  const receiptLabel = editingOrder ? "Дополнения" : "Чек";
  const addedTotal = editingOrder ? total - num(pendingOrder.total) : 0;
  const errorBanner = error && (
    <div className="pos-error" role="alert">
      <AlertTriangle size={17} /><span>{error}</span>
      <button type="button" onClick={() => setError("")} aria-label="Скрыть ошибку"><X size={16} /></button>
    </div>
  );

  return (
    <div className={`pos-shell${drawerOpen ? " pos-cart-open" : ""}`}>
      <div className="pos-inner" inert={needsStart}>
        <div className="pos-command-bar">
          <header className="pos-header">
            <div className="pos-brand">
              <button type="button" onClick={editingOrder ? cancelAddition : onExit} className="pos-icon-button"
                disabled={editingOrder && submitting} aria-label={editingOrder ? "К ожидающим заказам" : "Выйти из кассы"}>
                <ChevronLeft size={21} />
              </button>
              <div className="pos-title">
                <h1>{editingOrder ? `Дополнить чек №${pendingOrder.id}` : "Касса"}</h1>
                <span className="pos-point" title={printer.pointName}>{printer.pointName}</span>
              </div>
              {!editingOrder && <button type="button" onClick={openCashCheck} className={`pos-shift-status ${cashShift && !shiftUnavailable ? "is-open" : ""}`}>
                <span />{shiftUnavailable ? "Проверить смену" : cashShift ? "Смена открыта" : "Смена не открыта"}
              </button>}
            </div>
            {!editingOrder && <div className="pos-header-tools">
              <div className="pos-printer-tools">
                <button type="button" className="pos-icon-button pos-printer-button" onClick={() => setPrinterModal(true)}
                  aria-label={`Настройки принтера. ${printerInfo}`}
                  title={printerInfo}
                  data-printer-state={printer.state} data-printer-connect={canConnectPrinter}
                  aria-haspopup="dialog">
                  <Printer size={18} aria-hidden="true" />
                  <span aria-live="polite">
                    <strong className="pos-printer-name">
                      <Printer size={12} aria-hidden="true" />
                      {printer.systemPrint ? <><span className="pos-print-full">{printerTitle}</span><span className="pos-print-short">Печать</span></> : printerTitle}
                    </strong>
                    <span className="pos-printer-status">{!printer.systemPrint && <i aria-hidden="true" />}{printerLabel}</span>
                  </span>
                </button>
              </div>
              <button type="button" onClick={openCashCheck} className="pos-header-cash" title="Проверить кассу и управлять сменой"><Wallet size={17} /><span>Наличные<strong>{shiftUnavailable ? "Обновить" : cashShift ? `${formatMoney(cashShift.expectedCash)} ₽` : "Открыть смену"}</strong></span></button>
              {canSwitchCashier ? (
                <Select className="pos-seller" variant="cashier" aria-label="Сменить кассира"
                  title={`Сменить кассира · ${activeWorkerName}`} value={currentProfile?.id || ""}
                  renderValue={() => <CashierLabel name={activeWorkerName} selectable />}
                  disabled={submitting || shiftBusy} onChange={(e) => onProfileChange(e.target.value)}>
                  {!isWorkspaceUser && <option value="">{accountName}</option>}
                  {isWorkspaceUser && !currentProfile?.id && <option value="" disabled>Выбрать кассира</option>}
                  {employees.map(employee => (
                    <option key={employee.id} value={employee.id} data-note={employee.hasPassword ? "Потребуется пароль" : undefined}>
                      {employee.displayName || employee.name}
                    </option>
                  ))}
                </Select>
              ) : <div className="pos-seller"><CashierLabel name={activeWorkerName} /></div>}
            </div>}
          </header>

          {!editingOrder && <nav className="pos-operations" aria-label="Операции кассы">
            <button type="button" onClick={() => setPendingModal({})}><Clock3 size={17} /><span className="pos-operation-pending">Отложенные</span><span className="pos-operation-queue">К оплате</span>{pendingCount > 0 && <b>{pendingCount}</b>}</button>
            <button type="button" onClick={openOrders}><ClipboardList size={17} /><span>Заказы<span className="pos-operation-detail"> с сайта</span></span>{ordersCount > 0 && <b>{ordersCount}</b>}</button>
            <button type="button" onClick={openReceipts}><ReceiptText size={17} />Чеки</button>
            {canRecordExpense && <button type="button" onClick={openExpense}><Banknote size={17} /><span>Расход</span></button>}
            <button type="button" onClick={() => startShiftAction("out")} title="Взять деньги из кассы"><HandCoins size={17} /><span>Взять</span></button>
            <button type="button" className="pos-operation-accounts" onClick={() => setCardModal(true)}><CreditCard size={17} /><span>Счета<span className="pos-operation-detail"> для перевода</span></span></button>
            <button type="button" onClick={openCashCheck} className="pos-operation-shift"><Wallet size={17} /><span className="pos-operation-detail">Управление сменой</span><span className="pos-operation-short">Смена</span></button>
          </nav>}
        </div>
        {!drawerOpen && !paymentModal && !customModal && errorBanner}

        <div className="pos-workspace">
          <section className="pos-menu" aria-label="Меню товаров">
            <div className="pos-menu-controls">
              <label className="pos-search">
                <Search size={19} />
                <input aria-label="Поиск товаров" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={openedCategory ? "Поиск в категории…" : "Поиск по меню…"} />
                {search && <button type="button" onClick={() => setSearch("")} aria-label="Очистить поиск"><X size={17} /></button>}
              </label>
              <div className="pos-sections" role="group" aria-label="Раздел меню">
                <button type="button" aria-pressed={selectedSectionId === "all"} onClick={() => { setSelectedSectionId("all"); setOpenedCategory(null); setSearch(""); }}>Всё меню</button>
                {safe_sections.map((section) => (
                  <button type="button" key={section.id} aria-pressed={String(selectedSectionId) === String(section.id)} onClick={() => { setSelectedSectionId(String(section.id)); setOpenedCategory(null); setSearch(""); }}>{prettyName(section.name)}</button>
                ))}
              </div>
            </div>
            <div className="pos-menu-heading">
              <div className="pos-menu-context">
                {openedCategory && <button type="button" className="pos-back-categories" onClick={() => { setOpenedCategory(null); setSearch(""); }} aria-label="Назад к категориям"><ChevronLeft size={18} /><span>Категории</span></button>}
                {showCategoryOverview ? (
                  <div><h2>Категории</h2><span>{visibleCategories.length}</span></div>
                ) : (
                  <div><h2>{openedCategory ? prettyName(openedCategory.name) : "Результаты поиска"}</h2><span>{displayProducts.length} поз.</span></div>
                )}
              </div>
              {!editingOrder && !isWorkspaceUser && <button type="button" onClick={() => setMenuToolsOpen((value) => !value)} aria-expanded={menuToolsOpen} className="pos-icon-button" aria-label="Управление меню" title="Управление меню"><Settings size={18} /></button>}
            </div>
            {menuToolsOpen && !editingOrder && !isWorkspaceUser && (
              <div className="pos-menu-admin" role="group" aria-label="Добавить в меню">
                <button type="button" className="pos-admin-button" onClick={() => setProductModal(true)}
                  disabled={menuLoading} title="Новый товар">
                  <Plus size={16} aria-hidden="true" />Товар
                </button>
                <button type="button" className="pos-admin-button" onClick={() => setMenuGroup("folder")}
                  disabled={menuLoading} title="Новая категория">
                  <Plus size={16} aria-hidden="true" />Категория
                </button>
                <button type="button" className="pos-admin-button" onClick={() => setMenuGroup("type")} disabled={menuLoading} title="Новый раздел">
                  <Plus size={16} aria-hidden="true" />Раздел
                </button>
              </div>
            )}
            <div className="pos-menu-scroll" ref={menuScrollRef}>
              {menuLoading ? (
                <div className="pos-product-grid" role="status" aria-label="Загрузка меню">{Array.from({ length: 8 }, (_, index) => <div key={index} className="pos-product-skeleton animate-pulse" />)}</div>
              ) : menuLoadError ? (
                <div className="pos-menu-empty"><AlertTriangle size={30} /><h3>Не удалось загрузить меню</h3><p>{menuLoadError}</p><button type="button" className="pos-button" onClick={() => load().catch((e) => setError(e.message))}>Попробовать снова</button></div>
              ) : (
                <>
                  {showCategoryOverview && visibleCategories.length > 0 && <div className="pos-category-grid" aria-label="Категории меню">
                    {visibleCategories.map((category) => {
                      const name = prettyName(category.name);
                      const section = sectionNames.get(String(category.typeId)) || prettyName(category.typeName || category.type);
                      const [, Icon, tone] = categoryIcon(name, section);
                      return (
                        <button type="button" key={category.id} className="pos-category-card" onClick={() => { setOpenedCategory(category); setSearch(""); }} aria-label={`Открыть категорию ${name}`}>
                          <span className="pos-category-icon" data-tone={tone} aria-hidden="true"><Icon size={22} /></span>
                          <span className="pos-category-copy">
                            <strong>{name}</strong>
                            <small>{[selectedSectionId === "all" && section, `${productsByCategory.get(String(category.id)).length} поз.`].filter(Boolean).join(" · ")}</small>
                          </span>
                          <ChevronRight size={16} aria-hidden="true" />
                        </button>
                      );
                    })}
                  </div>}
                  {!showCategoryOverview && extraProducts.length > 0 && (
                    <section className="pos-extras" aria-label="Дополнения к заказу">
                      <h3>Дополнения</h3>
                      <div>{extraProducts.map(product => (
                        <button type="button" key={product.id} disabled={additionsLocked} onClick={() => addToCart(product)}>
                          <Plus size={14} /><span>{prettyName(product.name)}</span><strong>{formatMoney(product.price)} ₽</strong>
                        </button>
                      ))}</div>
                    </section>
                  )}
                  {displayProducts.length > 0 ? (
                    <div className="pos-product-grid">
                      {displayProducts.map((product) => {
                        const quantity = cartQuantities.get(product.id) || 0;
                        return (
                          <button type="button" key={product.id} disabled={additionsLocked} onClick={() => addToCart(product)} className={`pos-product ${quantity ? "is-in-cart" : ""}`} aria-label={`Добавить ${prettyName(product.name)} · ${formatMoney(product.price)} ₽`}>
                            <strong>{prettyName(product.name)}</strong>
                            {!openedCategory && <span className="pos-product-category">{categoryNames.get(String(product.categoryId)) || "Без категории"}</span>}
                            <div className="pos-product-bottom">
                              <span className="pos-product-price">{formatMoney(product.price)}<small>₽</small></span>
                              {quantity > 0
                                ? <span className="pos-product-quantity" aria-label={`В чеке ${quantity} шт.`}>×{quantity}</span>
                                : <span className="pos-product-add" aria-hidden="true"><Plus size={17} /></span>}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  ) : (!showCategoryOverview || !visibleCategories.length) && (
                    <div className="pos-menu-empty">
                      <Package size={32} />
                      <h3>{search.trim() ? "Товар не найден" : openedCategory ? "В этой категории пока нет товаров" : "В этом разделе пока нет товаров"}</h3>
                      <button type="button" onClick={() => { setSearch(""); setOpenedCategory(null); setSelectedSectionId("all"); }} className="pos-button">Всё меню</button>
                    </div>
                  )}
                </>
              )}
            </div>
          </section>

          {drawerOpen && <div className="pos-receipt-backdrop" aria-hidden="true" onClick={() => setMobileCartOpen(false)} />}
          <aside ref={receiptRef} className="pos-receipt" tabIndex={drawerOpen ? -1 : undefined}
            role={drawerOpen ? "dialog" : undefined} aria-modal={drawerOpen || undefined} aria-label={receiptLabel}>
            <div className="pos-receipt-heading">
              <div>
                <h2><ReceiptText size={19} aria-hidden="true" />{editingOrder ? `Чек №${pendingOrder.id}` : "Текущий чек"}{cartItemCount > 0 && <span>{cartItemCount}</span>}</h2>
              </div>
              <div>
                <button type="button" className="pos-icon-button pos-close-cart" onClick={() => setMobileCartOpen(false)} aria-label="Вернуться к меню">
                  <X size={21} />
                </button>
                {safe_cart.length > 0 && (
                  <button type="button" className="pos-icon-button pos-clear" disabled={additionsLocked}
                    aria-label={editingOrder ? "Очистить дополнения" : "Очистить чек"}
                    title={editingOrder ? "Очистить дополнения" : "Очистить чек"} onClick={clearCart}>
                    <Trash2 size={17} />
                  </button>
                )}
              </div>
            </div>
            {!editingOrder && activeOnlineOrderId && (
              <div className="pos-online-order"><ClipboardList size={15} />Заказ с сайта №{activeOnlineOrderId}</div>
            )}
            <div className="pos-cart-lines">
              {drawerOpen && !paymentModal && !customModal && errorBanner}
              {editingOrder && (
                <details className="pos-saved-items">
                  <summary><span>Уже в заказе</span><b>{formatMoney(pendingOrder.total)} ₽</b></summary>
                  {existingItems.map((item, index) => (
                    <div key={index}><span>{prettyName(item.name || item.productName)} × {item.qty}</span><b>{formatMoney(lineTotal(item))} ₽</b></div>
                  ))}
                </details>
              )}
              {safe_cart.length ? safe_cart.map((item) => (
                <div className="pos-cart-line" key={lineKey(item)}>
                  <strong className="pos-cart-line-name">{prettyName(item.name)}</strong>
                  <span className="pos-cart-unit-price">{formatMoney(item.price)}&nbsp;₽/шт.</span>
                  <div className="pos-quantity-control">
                    <button type="button" disabled={additionsLocked} onClick={() => reduceLine(item)} aria-label={`Уменьшить количество ${prettyName(item.name)}`}>
                      <Minus size={15} />
                    </button>
                    <strong>{item.qty}</strong>
                    <button type="button" disabled={additionsLocked} onClick={() => increaseCartItem(item)} aria-label={`Увеличить количество ${prettyName(item.name)}`}>
                      <Plus size={15} />
                    </button>
                  </div>
                  <b className="pos-cart-line-total">{formatMoney(lineTotal(item))}&nbsp;₽</b>
                  <button
                    type="button"
                    className="pos-cart-line-remove"
                    disabled={additionsLocked}
                    onClick={() => reduceLine(item, true)}
                    aria-label={`Убрать ${prettyName(item.name)} из чека`}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </div>
              )) : (
                <div className="pos-cart-empty">
                  <span className="pos-empty-icon"><ReceiptText size={26} aria-hidden="true" /></span>
                  <h3>{editingOrder ? "Выберите новые позиции" : "Чек пока пуст"}</h3>
                  <p>Выберите товар в меню</p>
                </div>
              )}
            </div>
            <button
              type="button"
              className="pos-custom-item"
              disabled={additionsLocked}
              onClick={() => { setError(""); setCustomModal(true); }}
            >
              <Plus size={16} />Произвольная позиция
            </button>
            <div className="pos-checkout">
              {!editingOrder && <div className="pos-discount">
                <label htmlFor="pos-discount">Скидка на чек</label>
                <div>
                  <input
                    id="pos-discount"
                    aria-label="Скидка на чек в процентах"
                    value={discount}
                    onChange={(e) => setDiscount(e.target.value)}
                    aria-invalid={!validDiscount}
                    onBlur={() => { if (discount !== "" && validDiscount) setDiscount(String(discountPct)); }}
                    inputMode="decimal"
                    placeholder="0"
                    disabled={!safe_cart.length}
                  />
                  <span>%</span>
                </div>
              </div>}
              {!valid && <p className="pos-dialog-loss text-sm" role="alert">{validDiscount ? "Проверьте цены и количество" : "Введите скидку от 0 до 100%"}</p>}
              {editingOrder ? (
                <dl className="pos-checkout-breakdown">
                  <div><dt>Новые позиции{discountPct > 0 ? ` со скидкой ${formatMoney(discountPct)}%` : ""}</dt><dd>+{formatMoney(addedTotal)} ₽</dd></div>
                </dl>
              ) : discountAmount > 0 && (
                <dl className="pos-checkout-breakdown">
                  <div><dt>Сумма товаров</dt><dd>{formatMoney(subtotal)} ₽</dd></div>
                  <div><dt>Скидка {formatMoney(discountPct)}%</dt><dd>−{formatMoney(discountAmount)} ₽</dd></div>
                </dl>
              )}
              <div className="pos-checkout-total">
                <span>{editingOrder ? "Новый итог" : "К оплате"}</span><strong>{formatMoney(total)}<small>₽</small></strong>
              </div>
              <button type="button" className="pos-pay-button pos-primary" onClick={checkoutAction} disabled={checkoutDisabled}>
                <span>{checkoutLabel}</span><ArrowRight size={20} />
              </button>
            </div>
          </aside>
        </div>
        <div className={`pos-mobile-checkout${safe_cart.length && !editingOrder ? " has-items" : ""}`}>
          <button type="button" className="pos-pay-button pos-dock-receipt" onClick={() => setMobileCartOpen(true)}>
            <ReceiptText size={19} /><span>{receiptLabel}<span className="pos-dock-count"> · {cartItemCount} шт.</span></span><strong>{formatMoney(total)} ₽</strong><ChevronRight size={18} />
          </button>
          <button type="button" className="pos-pay-button pos-primary pos-dock-action" onClick={checkoutAction} disabled={checkoutDisabled}>
            <span>{editingOrder ? checkoutLabel : "К оплате"}</span><ArrowRight size={18} />
          </button>
        </div>

      {ordersModal && (
        <Modal title="Заказы с сайта" section={ordersCount > 0 ? `${ordersCount} новых` : "Заказы"} onClose={() => setOrdersModal(false)} legacyLight={false}>
          <div className="space-y-3">
            {ordersLoading ? (
              <div className="py-10 text-center text-sm font-medium pos-dialog-muted">Загружаю заказы…</div>
            ) : orders.length === 0 ? (
              <div className="flex flex-col items-center py-10 text-center">
                <div className="pos-dialog-empty-icon mb-3"><ClipboardList size={24} /></div>
                <p className="text-base font-semibold">Заказов пока нет</p>
                <p className="mt-1 text-sm font-medium pos-dialog-muted">Новые заказы появятся здесь автоматически.</p>
              </div>
            ) : (
              <div className="space-y-3">
                {orders.map((o) => {
                  const items = Array.isArray(o.items) ? o.items : [];
                  const time = String(o.createdAt || "").slice(11, 16);
                  const isNew = o.status === "new";
                  return (
                    <div key={o.id} className="pos-dialog-surface overflow-hidden">
                      {/* Шапка заказа */}
                      <div className="flex items-center justify-between gap-2 px-4 pt-3.5">
                        <span className={`pos-dialog-status${isNew ? "is-new" : ""}`}>
                          {isNew && <Clock size={14} aria-hidden="true" />}
                          {isNew ? "Новый заказ" : "В работе"}
                        </span>
                        <span className="pos-dialog-muted text-xs">{time}</span>
                      </div>
                      {/* Клиент + сумма */}
                      <div className="flex items-end justify-between gap-3 px-4 pt-2">
                        <div className="min-w-0">
                          <p className="truncate text-[16px] font-semibold leading-tight">{o.customerName || "Клиент"}</p>
                          {o.customerPhone && <a href={`tel:${o.customerPhone}`} className="pos-dialog-accent text-sm font-medium underline underline-offset-2">{o.customerPhone}</a>}
                        </div>
                        <div className="shrink-0 text-right">
                          <p className="text-xs font-medium pos-dialog-muted">Сумма</p>
                          <p className="text-xl font-semibold leading-none">{formatMoney(o.total)}</p>
                        </div>
                      </div>
                      {/* Позиции */}
                      <div className="mx-4 mt-3 space-y-1.5 pos-dialog-inset p-3">
                        {items.map((it, i) => (
                          <div key={i} className="flex items-center justify-between gap-2 text-[13px] font-medium">
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="shrink-0 px-1.5 py-0.5 text-[12px] font-semibold">×{num(it.qty)}</span>
                              <span className="truncate">{prettyName(it.name)}</span>
                            </span>
                            <span className="shrink-0 pos-dialog-muted">{formatMoney(num(it.price) * num(it.qty))}</span>
                          </div>
                        ))}
                      </div>
                      {o.comment && <p className="pos-dialog-inset mx-4 mt-2 flex items-start gap-2 px-3 py-2 text-xs break-words"><MessageSquare size={14} aria-hidden="true" className="pos-dialog-muted shrink-0" /><span className="min-w-0">{o.comment}</span></p>}
                      {o.address && <p className="pos-dialog-muted mx-4 mt-2 flex items-start gap-2 text-xs break-words"><MapPin size={14} aria-hidden="true" className="shrink-0" /><span className="min-w-0">{o.address}</span></p>}
                      {/* Действия */}
                      <div className="flex gap-2 p-4 pt-3">
                        <button type="button" onClick={() => acceptOrder(o)}
                          className="pos-dialog-action flex flex-1 items-center justify-center gap-1.5 px-3 py-3 text-sm">
                          <Check size={16} strokeWidth={1.7} /> Принять в кассу
                        </button>
                        <button type="button" onClick={() => rejectOrder(o)}
                          className="pos-dialog-danger px-4 py-3 text-sm">
                          Отклонить
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <button type="button" onClick={() => setOrdersModal(false)} className="pos-dialog-button w-full px-4 py-3 text-sm">Закрыть</button>
          </div>
        </Modal>
      )}

      {expenseCashier && cashShift && canRecordExpense && (
        <POSExpenseDialog shift={cashShift} cashier={expenseCashier} types={safe_sections}
          isWorker={isWorkspaceUser} requireCashier={requireCashier} onClose={() => setExpenseCashier(null)}
          onSaved={expense => {
            setExpenseCashier(null);
            loadCashShift();
            window.notify?.(`Расход записан · ${formatMoney(expense.amount)} ₽`, "success");
          }}
          onConflict={message => {
            setExpenseCashier(null);
            loadCashShift(true);
            window.notify?.(message, "warning");
          }} />
      )}

      {pendingModal && <PendingPaymentsModal registerShift={registerShift}
        currentProfile={currentProfile} isWorker={isWorker} openProfile={openProfile}
        onClose={() => { setPendingModal(null); refreshPendingCount(); }}
        onAddItems={startAddition} selectedId={pendingModal.id} message={pendingModal.message}
      />}

      {cashCheckModal && (
        <Modal title="Проверить кассу" section="Наличные" onClose={() => setCashCheckModal(false)} legacyLight={false}>
          <div className="space-y-4 pos-cash-summary">
            {shiftWarning && <p className="pos-error" role="alert">{shiftWarning}</p>}
            {businessDay.unavailable ? <ReceiptPeriod day={businessDay} /> : <div className="pos-dialog-surface p-4">
              <div className="mb-1.5 flex items-center justify-between">
                <p className="text-sm font-semibold">Рабочий день · {dayLabel(today)}</p>
                {cashCheckLoading && <span className="pos-dialog-spinner" />}
              </div>
              <ReceiptPeriod day={businessDay} />
              <div className="pos-dialog-dividers pos-dialog-rule mt-3 grid grid-cols-3 border-t pt-2">
                <div className="min-w-0 px-2 py-1.5">
                  <p className="text-xs font-medium pos-dialog-muted">Продаж</p>
                  <p className="pos-dialog-metric mt-0.5">{todayStats ? num(todayStats.salesCount) : "—"}</p>
                </div>
                <div className="min-w-0 px-2 py-1.5">
                  <p className="text-xs font-medium pos-dialog-muted">Выручка</p>
                  <p className="pos-dialog-metric mt-0.5">{todayStats ? formatMoney(todayStats.totalRevenue) : "—"}</p>
                </div>
                <div className="min-w-0 px-2 py-1.5">
                  <p className="text-xs font-medium pos-dialog-muted">Наличными</p>
                  <p className="pos-dialog-metric mt-0.5">{todayStats ? formatMoney(todayStats.cashTotal) : "—"}</p>
                </div>
              </div>
              {!cashCheckLoading && !todayStats && (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm">
                  <p className="pos-dialog-loss" role="alert">Итоги дня недоступны.</p>
                  {!shiftUnavailable && <button type="button" className="pos-dialog-button px-3" onClick={refreshCashCheck}>Повторить</button>}
                </div>
              )}
            </div>}

          {cashCheckLoading ? <p role="status">Проверяю кассу…</p> : shiftUnavailable ? (
            <div className="space-y-3">
              <p className="pos-dialog-loss" role="alert">Не удалось проверить смену. Проверьте соединение.</p>
              <button type="button" className="pos-dialog-button w-full" onClick={refreshCashCheck}>Повторить</button>
            </div>
          ) : cashShift ? (
            <div className="space-y-4">
              {/* Главное число: сколько наличных должно быть в кассе прямо сейчас */}
              <div className="pos-dialog-inset p-5 text-center sm:p-6">
                <p className="text-xs font-semibold pos-dialog-muted">Ожидаемый остаток</p>
                <p className={`mt-1 text-4xl font-semibold tabular-nums sm:text-5xl ${num(cashShift.expectedCash) < 0 ? "pos-dialog-loss" : ""}`}>
                  {formatMoney(cashShift.expectedCash)} ₽
                </p>
                <p className="mt-2 text-xs font-medium pos-dialog-muted">
                  {shiftStartLabel(cashShift.openedAt)}{cashShift.openedBy ? ` · Кассир при открытии — ${cashShift.openedBy}` : ""}
                </p>
              </div>

              {/* Из чего складывается — чисто касса, без прибыли и безнала */}
              <div className="grid grid-cols-2 gap-2.5 sm:gap-3">
                <div className="pos-dialog-surface px-4 py-3">
                  <p className="text-xs font-semibold pos-dialog-muted">При открытии</p>
                  <p className="mt-1 text-2xl font-semibold tabular-nums">{formatMoney(cashShift.openingCash)}</p>
                </div>
                <div className="pos-dialog-surface px-4 py-3">
                  <p className="text-xs font-semibold pos-dialog-muted">Продажи наличными</p>
                  <p className="mt-1 text-2xl font-semibold tabular-nums">{formatMoney(cashShift.cashSales)}</p>
                </div>
                <div className="pos-dialog-surface px-4 py-3">
                  <p className="text-xs font-semibold pos-dialog-muted">Внесено</p>
                  <p className="mt-1 text-2xl font-semibold tabular-nums">{formatMoney(cashShift.cashIn)}</p>
                </div>
                <div className="pos-dialog-surface px-4 py-3">
                  <p className="text-xs font-semibold pos-dialog-muted">Изъято</p>
                  <p className="mt-1 text-2xl font-semibold tabular-nums pos-dialog-loss">{num(cashShift.cashOut) > 0 ? "−" : ""}{formatMoney(cashShift.cashOut)}</p>
                </div>
              </div>

              {num(cashShift.debtCash) > 0 && (
                <div className="pos-dialog-surface px-4 py-3">
                  <p className="text-xs font-semibold pos-dialog-muted">Оплата долгов</p>
                  <p className="mt-1 text-2xl font-semibold tabular-nums">+{formatMoney(cashShift.debtCash)}</p>
                </div>
              )}

              {(num(cashShift.cashExpenses) > 0 || num(cashShift.ownerCash) !== 0) && (
                <p className="text-center text-[11px] font-medium pos-dialog-muted">
                  {num(cashShift.cashExpenses) > 0 ? `Учтены расходы из кассы −${formatMoney(cashShift.cashExpenses)}` : ""}
                  {num(cashShift.cashExpenses) > 0 && num(cashShift.ownerCash) !== 0 ? " · " : ""}
                  {num(cashShift.ownerCash) > 0 ? `внёс владелец +${formatMoney(cashShift.ownerCash)}` : num(cashShift.ownerCash) < 0 ? `выдано владельцу −${formatMoney(Math.abs(num(cashShift.ownerCash)))}` : ""}
                </p>
              )}

              {(cashShift.cashIn > 0 || cashShift.cashOut > 0) && (
                <ShiftMovements key={cashShift.id} shift={cashShift} refresh={loadCashShift} />
              )}

              <div className="grid grid-cols-2 gap-2">
                <button type="button"
                  onClick={() => startShiftAction("in")}
                  className="pos-dialog-button flex items-center justify-center gap-2 px-2 py-2.5"><Plus size={16} aria-hidden="true" />Внести</button>
                <button type="button"
                  onClick={() => startShiftAction("out")}
                  className="pos-dialog-button flex items-center justify-center gap-2 px-2 py-2.5"><Minus size={16} aria-hidden="true" />Изъять</button>
                <button type="button"
                  onClick={() => startShiftAction("close")}
                  className="pos-dialog-action col-span-2 min-h-11 px-2 py-2.5 text-sm leading-tight">Закрыть смену</button>
              </div>

              <button type="button" onClick={() => { setCashCheckModal(false); setCardModal(true); }}
                className="pos-dialog-button pos-shift-accounts w-full px-4 py-3 text-sm">
                <CreditCard size={16} aria-hidden="true" /> Счета для перевода
              </button>
              <button type="button" onClick={() => setCashCheckModal(false)}
                className="pos-dialog-button w-full px-4 py-3 text-sm">
                Закрыть
              </button>
            </div>
          ) : null}
          </div>
        </Modal>
      )}

      {shiftAction && cashShift && (
        <Modal title={shiftAction.title} section="Касса" legacyLight={false}
          onClose={shiftBusy ? undefined : dismissShiftDialog}
          footer={
            <form id={shiftFormId} onSubmit={submitShift}>
              <MoneyActions formId={shiftFormId} busy={shiftBusy} invalid={!shiftAmountAllowed}
                label={shiftAction.action} onClose={dismissShiftDialog} error={shiftError} />
            </form>
          }>
          <div className="money-form pos-shift-form" onChange={() => setShiftError("")}>
            {shiftMovement && <>
              <div className="pos-movement-summary">
                <span>Кассир · {activeWorkerName}</span>
                <span>В кассе <b>{formatMoney(cashShift.expectedCash)} ₽</b></span>
              </div>
              {shiftModal === "out" && <p className="money-hint">Для выдачи денег или инкассации. Если оплатили покупку для точки, запишите только расход.</p>}
            </>}
            {shiftModal === "close" && (
              <>
                <p className="pos-shift-warning pos-dialog-review">
                  <AlertTriangle size={18} aria-hidden="true" />
                  Пересчитайте наличные перед закрытием. Отменить закрытие смены нельзя.
                </p>
                <ShiftBalance shift={cashShift} />
              </>
            )}
            {/* Только открытие смены можно подтвердить из поля по Enter. */}
            <MoneyField label={shiftAction.label} value={shiftInput} onChange={setShiftInput} large
              data-initial-focus disabled={shiftBusy} error={shiftInputError} />
            {cashAfter !== null && (
              <div role="status">
                <p className="pos-movement-summary">Останется в кассе <b>{formatMoney(cashAfter)} ₽</b></p>
                {cashAfter < 0 && <p className="money-invalid">Остаток будет отрицательным. Проверьте сумму и внесения.</p>}
              </div>
            )}
            {shiftMovement && (
              <label className="money-field">
                <span>Комментарий <small>Необязательно</small></span>
                <input value={shiftNote} disabled={shiftBusy} onChange={event => setShiftNote(event.target.value)}
                  placeholder={shiftModal === "in" ? "Например, размен" : "Например, инкассация"} />
              </label>
            )}
            {shiftModal === "close" && shiftAmountValid && (
              <p role="status" className={`pos-shift-difference ${shiftDifference < -0.005 ? "pos-dialog-loss" : shiftDifference > 0.005 ? "pos-dialog-review" : "pos-dialog-matched"}`}>
                {Math.abs(shiftDifference) < 0.005
                  ? <><Check size={16} aria-hidden="true" />Сумма сходится</>
                  : <>{shiftDifference < 0 ? "Недостача" : "Излишек"} {formatMoney(Math.abs(shiftDifference))} ₽</>}
              </p>
            )}
          </div>
        </Modal>
      )}

      {cardModal && (
        <AccountsDialog cards={safe_cards} fromPayment={paymentModal}
          onAdd={addCard} onRemove={removeCard} onClose={() => setCardModal(false)} />
      )}

      {receiptsModal && (
        <Modal title="Чеки" section="Рабочий день" onClose={() => setReceiptsModal(false)} legacyLight={false}>
          {businessDay.unavailable ? <ReceiptPeriod day={businessDay} /> : <div className="space-y-3">
            <div className="flex gap-1.5 pos-dialog-inset p-1">
              {[["today", "Сегодня", today], ["yesterday", "Вчера", yesterday]].map(([k, label, date]) => (
                <button key={k} type="button" onClick={() => switchReceiptsDay(k)} disabled={receiptsLoading && receiptsDay === k}
                  aria-pressed={receiptsDay === k} className="pos-dialog-choice flex-1 px-2 py-2 text-sm">
                  {label}
                  <time className="pos-dialog-muted block text-xs font-medium tabular-nums" dateTime={date}>{dayLabel(date)}</time>
                </button>
              ))}
            </div>
            <ReceiptPeriod day={businessDay} date={receiptsDate} />
            {receiptsLoading ? (
              <div className="py-10 text-center text-sm font-medium pos-dialog-muted" role="status">Загружаю чеки…</div>
            ) : receiptsError ? (
              <div role="alert" className="space-y-3">
                <p className="pos-dialog-loss">{receiptsError.message || "Не удалось обновить чеки."}</p>
                <button type="button" className="pos-dialog-button w-full" onClick={refreshReceipts}>Обновить чеки</button>
              </div>
            ) : (() => {
              const sales = receiptsSales;
              const sum = sales.reduce((a, s) => a + num(s.total), 0);
              const scopeLabel = receiptsDay === "yesterday" ? "за вчера" : "за сегодня";
              return (
              <>
                <div className="flex items-center justify-between gap-3 pos-dialog-inset px-4 py-3">
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold pos-dialog-muted">Чеков {scopeLabel}</p>
                    <p className="text-2xl font-semibold">{sales.length}</p>
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="text-xs font-semibold pos-dialog-muted">Сумма</p>
                    <p className="text-2xl font-semibold">{formatMoney(sum)}</p>
                  </div>
                </div>
                {sales.length === 0 ? (
                  <div className="flex flex-col items-center py-8 text-center">
                    <div className="pos-dialog-empty-icon mb-3"><ReceiptText size={24} /></div>
                    <p className="font-semibold">{receiptsDay === "yesterday" ? "Вчера чеков не было" : "Пока нет чеков"}</p>
                    <p className="mt-1 text-sm font-medium pos-dialog-muted">{receiptsDay === "yesterday" ? "За вчерашний день продаж нет." : "Как пробьёте первую продажу — она появится здесь."}</p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {sales.map((s) => {
                      const { items, paymentType, calendarDay, timeLabel } = s;
                      return (
                        <div key={s.id} className="pos-dialog-surface px-3.5 py-3">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs font-semibold">
                              <span className="tabular-nums leading-6">
                                {timeLabel || "—"} {calendarDay && <time dateTime={calendarDay} className="pos-dialog-muted">{dayLabel(calendarDay)}</time>}
                              </span>
                              {calendarDay > receiptsDate && <span className="pos-dialog-accent">После полуночи</span>}
                              <span className="pos-dialog-muted">{salePaymentLabel(s)}</span>
                            </div>
                            <span className="shrink-0 text-base font-semibold">{formatMoney(s.total)} ₽</span>
                          </div>
                          <p className="mt-1 flex items-start gap-1.5 text-xs">
                            <UserRound size={14} aria-hidden="true" />
                            <span className="[overflow-wrap:anywhere]">№{s.id} · Кассир <strong>{s.employeeName || "не указан"}</strong></span>
                          </p>
                          {items.length > 0 && (
                            <div className="mt-2 space-y-0.5 pos-dialog-rule border-t pt-2">
                              {items.map((it, i) => (
                                <div key={i} className="flex items-center justify-between gap-2 text-[12px] font-medium pos-dialog-muted">
                                  <span className="min-w-0 truncate">{prettyName(it.name)} <span className="pos-dialog-muted">× {num(it.qty)}</span></span>
                                  <span className="shrink-0 pos-dialog-muted">{formatMoney(num(it.total) || num(it.price) * num(it.qty))}</span>
                                </div>
                              ))}
                            </div>
                          )}
                          {num(s.changeAmount) > 0 && (
                            <p className="mt-1.5 text-[11px] font-medium pos-dialog-muted">Сдача: {formatMoney(s.changeAmount)}</p>
                          )}
                          <div className="mt-2 flex flex-wrap items-center gap-2 empty:hidden">
                            {receiptIssuing && ["cash", "transfer"].includes(paymentType) && (
                              <button type="button" className="pos-dialog-button inline-flex items-center gap-1.5 px-3 py-2 text-xs"
                                onClick={() => setPurchaseReceipt({ saleId: s.id })}>
                                <Printer size={15} />Подтверждение покупки
                              </button>
                            )}
                            {session?.role === "owner" && <DeleteSaleButton sale={s} onDelete={setSaleToDelete} />}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
              );
            })()}
            <button type="button" onClick={() => setReceiptsModal(false)} className="pos-dialog-button w-full px-4 py-3 text-sm">Закрыть</button>
          </div>}
        </Modal>
      )}
      {purchaseReceipt && <PurchaseReceiptDialog {...purchaseReceipt} onClose={() => setPurchaseReceipt(null)} />}
      {saleToDelete && <DeleteSaleDialog sale={saleToDelete} pointName={printer.pointName}
        onDeleted={afterSaleDeleted} onClose={() => setSaleToDelete(null)} />}
      {printerModal && (
        <Modal title="Принтер" legacyLight={false} onClose={() => setPrinterModal(false)}>
          <PrinterConnection />
          {receiptSettingsPath ? <Link className="printer-connection-button pos-printer-settings-link" to={receiptSettingsPath}>
            Настройки выдачи чеков<ArrowRight size={16} aria-hidden="true" />
          </Link> : <p className="printer-connection-note pos-printer-settings-link">Выдачу чеков для точки включает владелец или администратор.</p>}
        </Modal>
      )}

      {shiftResult && (
        <Modal legacyLight={false} title="Смена закрыта" onClose={dismissShiftResult}>
          <div className="space-y-2">
            <div className="flex justify-between pos-dialog-muted"><span>При открытии</span><b>{formatMoney(shiftResult.openingCash)}</b></div>
            <div className="flex justify-between pos-dialog-muted"><span>Продажи наличными</span><b>{formatMoney(shiftResult.cashSales)}</b></div>
            <div className="flex justify-between pos-dialog-muted"><span>Внесено</span><b>{formatMoney(shiftResult.cashIn)}</b></div>
            <div className="flex justify-between pos-dialog-muted"><span>Изъято</span><b>−{formatMoney(shiftResult.cashOut)}</b></div>
            {shiftResult.debtCash > 0 && <div className="flex justify-between pos-dialog-muted"><span>Погашения наличными</span><b>+{formatMoney(shiftResult.debtCash)}</b></div>}
            {!!shiftResult.ownerCash && <div className="flex justify-between pos-dialog-muted"><span>Расчёты с владельцем</span><b>{shiftResult.ownerCash > 0 ? "+" : ""}{formatMoney(shiftResult.ownerCash)}</b></div>}
            {shiftResult.cashExpenses > 0 && (
              <div className="flex justify-between pos-dialog-muted"><span>Расходы из кассы</span><b>−{formatMoney(shiftResult.cashExpenses)}</b></div>
            )}
            <div className="flex justify-between pos-dialog-rule border-t pt-2 text-lg"><span className="font-semibold">Должно быть</span><b className="font-semibold">{formatMoney(shiftResult.expectedCash)}</b></div>
            <div className="flex justify-between text-lg"><span className="font-semibold">По факту</span><b className="font-semibold">{formatMoney(shiftResult.countedCash)}</b></div>
          </div>
          <div className={`mt-4 pos-dialog-inset p-4 text-center font-semibold ${Math.abs(shiftResult.difference) < 0.005 ? "pos-dialog-matched" : shiftResult.difference < 0 ? "pos-dialog-loss" : "pos-dialog-review"}`}>
            {Math.abs(shiftResult.difference) < 0.005 ? <><Check size={14} className="inline"/> Касса сошлась</> : shiftResult.difference < 0 ? `Недостача ${formatMoney(-shiftResult.difference)}` : `Излишек ${formatMoney(shiftResult.difference)}`}
          </div>
          <button type="button" onClick={dismissShiftResult} className="pos-dialog-action mt-6 w-full">Закрыть</button>
        </Modal>
      )}

      {customModal && <CustomItemDialog onAdd={addCustomItem} onClose={() => setCustomModal(false)} />}

      {menuGroup && !isWorkspaceUser && !editingOrder && (
        <MenuGroupDialog kind={menuGroup} types={safe_sections} initialTypeId={menuTypeId}
          onGroupAdded={addGroup} onClose={() => setMenuGroup(null)}
          onComplete={created => menuGroup === "folder"
            ? showMenuGroup(created.typeId, created)
            : showMenuGroup(created.id, null)} />
      )}

      {paymentModal && (
        <Modal
          title="Оплата заказа"
          wide
          legacyLight={false}
          onClose={() => { if (!submittingRef.current) setPaymentModal(false); }}
          footer={
            <div className="pos-payment-actions">
              <button type="button" className="pos-button" disabled={submitting} onClick={() => setPaymentModal(false)}>К заказу</button>
              <button
                type="button"
                className="pos-pay-button pos-primary"
                disabled={submitting || !safe_cart.length || !valid || (paymentType === "cash" && (!validAmount || insufficient))}
                onClick={() => submitSale(paymentType)}
              >
                {submitting ? "Сохраняем…"
                  : paymentType === "pending" ? "Отложить чек"
                  : paymentType === "debt" ? "Записать долг"
                  : `Принять ${formatMoney(total)} ₽`}
              </button>
            </div>
          }
        >
          <div className="pos-payment-layout">
            <div className="pos-payment-summary">
              <span className="pos-eyebrow">К оплате</span>
              <strong>{formatMoney(total)}<small>₽</small></strong>
              <p>{cartItemCount} шт. · {canSwitchCashier && openProfile ? (
                <button type="button" className="pos-payment-cashier" disabled={submitting}
                  aria-label={`Сменить кассира перед оплатой. Сейчас ${activeWorkerName}`} onClick={() => openProfile()}>
                  <span>{activeWorkerName}</span><ChevronDown size={14} aria-hidden="true" />
                </button>
              ) : activeWorkerName}</p>
              {discountAmount > 0 && <p>Скидка {formatMoney(discountPct)}% · −{formatMoney(discountAmount)} ₽</p>}
              <div className="pos-payment-items">
                {safe_cart.map((item) => (
                  <div key={lineKey(item)}>
                    <span>{prettyName(item.name)}<small> × {item.qty}</small></span>
                    <b>{formatMoney(lineTotal(item))}&nbsp;₽</b>
                  </div>
                ))}
              </div>
            </div>
            <div className="pos-payment-form">
              <div className="pos-payment-methods" role="group" aria-label="Способ оплаты">
                {[
                  { key: "cash", label: "Наличные", icon: Banknote },
                  { key: "transfer", label: "Перевод", icon: CreditCard },
                  { key: "debt", label: "В долг", icon: HandCoins },
                  { key: "pending", label: "Отложить", icon: Clock3 },
                ].map(({ key, label, icon: Icon }) => (
                  <button
                    type="button"
                    key={key}
                    aria-pressed={paymentType === key}
                    disabled={submitting}
                    onClick={() => { setPaymentType(key); setError(""); }}
                  >
                    <Icon size={20} /><span>{label}</span>
                  </button>
                ))}
              </div>
              {error && <div className="pos-error" role="alert"><AlertTriangle size={17} /><span>{error}</span></div>}
              {paymentType === "cash" && (
                <div className="pos-payment-fields">
                  <label htmlFor="pos-cash-given">Получено от клиента</label>
                  <div className="pos-cash-input">
                    <input
                      id="pos-cash-given"
                      value={paidAmount}
                      onChange={(e) => { setPaidAmount(e.target.value); setError(""); }}
                      inputMode="decimal"
                      placeholder={formatMoney(total)}
                      disabled={submitting}
                    />
                    <span>₽</span>
                  </div>
                  <div className="pos-cash-presets">
                    <button type="button" disabled={submitting} onClick={() => setPaidAmount(String(total))}>Без сдачи</button>
                    {[500, 1000, 2000, 5000].filter((amount) => amount > total).slice(0, 3).map((amount) => (
                      <button type="button" key={amount} disabled={submitting} onClick={() => setPaidAmount(String(amount))}>{formatMoney(amount)} ₽</button>
                    ))}
                  </div>
                  {paidAmount === "" ? (
                    <p className="pos-payment-help">Пустое поле означает оплату без сдачи.</p>
                  ) : !validAmount ? (
                    <p className="pos-dialog-loss text-sm" role="alert">Введите сумму с точностью до копеек</p>
                  ) : (
                    <div className={`pos-change ${change < 0 ? "is-short" : ""}`} aria-live="polite">
                      <span>{change < 0 ? "Не хватает" : "Сдача клиенту"}</span>
                      <strong>{formatMoney(Math.abs(change))} ₽</strong>
                    </div>
                  )}
                </div>
              )}
              {paymentType === "transfer" && (
                <div className="pos-payment-fields">
                  <label htmlFor="pos-transfer-card">Счёт для перевода</label>
                  <Select
                    id="pos-transfer-card"
                    value={cardId}
                    onChange={(e) => { setCardId(e.target.value); setError(""); }}
                    disabled={submitting}
                  >
                    <option value="">Выберите карту или счёт</option>
                    {safe_cards.map((card) => <option key={card.id} value={card.id}>{card.name}{card.owner ? ` · ${card.owner}` : ""}</option>)}
                  </Select>
                  <button type="button" className="pos-add-card" onClick={() => setCardModal(true)} disabled={submitting}><Plus size={16} />Добавить счёт</button>
                  <p className="pos-payment-help">Проверьте поступление перевода перед подтверждением.</p>
                </div>
              )}
              {paymentType === "debt" && (
                <DebtCustomerField customers={debtCustomers} value={debtName} disabled={submitting}
                  onChange={name => { setDebtName(name); setError(""); }} />
              )}
              {paymentType === "pending" && <p className="pos-payment-help">Чек появится в разделе «К оплате».</p>}
            </div>
          </div>
        </Modal>
      )}

      {productModal && !isWorkspaceUser && !editingOrder && (
        <ProductEditor context="pos" types={safe_sections} folders={safe_categories} warehouseItems={safe_warehouseItems}
          initialCategoryId={openedCategory?.id} initialTypeId={menuTypeId} onGroupAdded={addGroup}
          onClose={() => setProductModal(false)} onSave={createProduct} />
      )}
      </div>
      {needsStart && registerShift.checking && <div role="status" className="pos-shift-checking">Проверяем смену…</div>}
      {needsStart && !registerShift.checking && (
        <ShiftStart registerShift={registerShift} requireCashier={requireCashier} pointName={printer.pointName}
          cashierName={activeWorkerName} openProfile={canSwitchCashier ? openProfile : undefined}
          onExit={onExit || (() => navigate("/home"))} />
      )}
    </div>
  );
}
