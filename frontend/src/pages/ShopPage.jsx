import ShiftStart from "../components/ShiftStart";
import useCashShift from "../hooks/useCashShift";
import Select from "../components/Select";
import { useEffect, useMemo, useRef, useState } from "react";
import { Minus, Plus, RefreshCw, Search, ReceiptText, Trash2, X } from "lucide-react";
import { apiGet, apiPost, getSession } from "../api";
import { usePrinterService } from "../utils/printerService";
import { canReplaceCart, cashPayment, checkoutTotals, lineTotal, saveCheckout } from "../utils/checkout";
import { formatMoney } from "../utils/format";
import ThemeToggle from "../components/ThemeToggle";
import PurchaseReceiptDialog from "../components/PurchaseReceiptDialog";
import { useMediaQuery } from "../hooks/useMediaQuery";
import useDialogFocus from "../utils/useDialogFocus";
import "./ShopPage.css";

export default function ShopPage() {
  usePrinterService(Boolean(getSession()), true);
  const [products, setProducts] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [cards, setCards] = useState([]);

  const registerShift = useCashShift();
  const [requested, setRequested] = useState(false);
  const requiresStart = requested && !registerShift.cashShift;
  useEffect(() => {
    if (requested && registerShift.cashShift) {
      setRequested(false);
      window.notify?.("Смена открыта. Проверьте сумму и подтвердите продажу.", "success");
    }
  }, [requested, registerShift.cashShift]);
  const [employeeId, setEmployeeId] = useState("");
  const [cart, setCart] = useState([]);
  const [paymentType, setPaymentType] = useState("cash");
  const [cardId, setCardId] = useState("");
  const [cashGiven, setCashGiven] = useState("");
  const [discount, setDiscount] = useState(0);
  const [search, setSearch] = useState("");
  const [activeCategory, setActiveCategory] = useState("all");
  const [cartOpen, setCartOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [purchaseReceipt, setPurchaseReceipt] = useState(null);
  const saleClientRef = useRef(null); // идемпотентность продажи: стабильный ключ попытки, сбрасывается после успеха
  const pageRef = useRef(null);
  const mobile = useMediaQuery("(max-width: 1000px)");
  useDialogFocus(pageRef, mobile && cartOpen && !requiresStart, ".shop-cart-sheet .shop-cart");
  useEffect(() => {
    if (!mobile || !cartOpen || requiresStart) return;
    const closeOnEscape = event => {
      if (event.key === "Escape") setCartOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [mobile, cartOpen, requiresStart]);

  // Safe array guards
  const safe_employees = Array.isArray(employees) ? employees : [];
  const safe_cards = Array.isArray(cards) ? cards : [];
  const safe_cart = Array.isArray(cart) ? cart : [];
  const quantities = new Map(safe_cart.map(item => [item.productId, item.qty]));

  const load = async () => {
    setLoading(true);
    try {
      const [productsData, employeesData, cardsData] = await Promise.all([
        apiGet("/menu-products"),
        apiGet("/employees"),
        apiGet("/cards"),
      ]);

      setProducts(productsData || []);
      setEmployees(employeesData || []);
      setCards(cardsData || []);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const addToCart = (product) => {
    if (submitting) return;
    const existing = safe_cart.find((i) => i.productId === product.id);

    if (existing) {
      setCart((prev) =>
        prev.map((i) =>
          i.productId === product.id ? { ...i, qty: i.qty + 1 } : i
        )
      );
    } else {
      setCart((prev) => [
        ...prev,
        {
          productId: product.id,
          name: product.name,
          type: product.type,
          category: product.category,
          qty: 1,
          price: Number(product.price || 0),
        },
      ]);
    }

    setCartOpen(true);
  };

  const clearLastItem = () => {
    if (!canReplaceCart(saleClientRef)) return false;
    saleClientRef.current = null;
    setDiscount(0);
    setCashGiven("");
    setCardId("");
    return true;
  };

  const decreaseQty = (productId) => {
    if (submitting || (safe_cart.length === 1 && safe_cart[0].qty === 1 && !clearLastItem())) return;
    setCart((prev) =>
      prev
        .map((i) => (i.productId === productId ? { ...i, qty: i.qty - 1 } : i))
        .filter((i) => i.qty > 0)
    );
  };

  const increaseQty = (productId) => {
    if (submitting) return;
    setCart((prev) =>
      prev.map((i) => (i.productId === productId ? { ...i, qty: i.qty + 1 } : i))
    );
  };

  const removeFromCart = (productId) => {
    if (submitting || (safe_cart.length === 1 && !clearLastItem())) return;
    setCart((prev) => prev.filter((i) => i.productId !== productId));
  };

  const { subtotal, discountAmount, total, valid } = checkoutTotals(safe_cart, discount);
  const { received: cashNum, change: changeAmount, validAmount, insufficient } = cashPayment(total, cashGiven);
  const hasCash = cashGiven !== "";

  const categories = useMemo(() => {
    return [
      "all",
      ...new Set(
        (products || [])
          .map((p) => String(p.category || p.type || "Без категории").trim())
          .filter(Boolean)
      ),
    ];
  }, [products]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();

    return (Array.isArray(products) ? products : []).filter((p) => {
      if (p.hidden) return false; // стоп-лист — скрыт из витрины кассы
      const category = String(p.category || p.type || "Без категории").trim();
      const okCategory = activeCategory === "all" || category === activeCategory;
      const okSearch =
        !q ||
        String(p.name || "").toLowerCase().includes(q) ||
        category.toLowerCase().includes(q);

      return okCategory && okSearch;
    });
  }, [products, search, activeCategory]);

  const grouped = useMemo(() => {
    return filteredProducts.reduce((acc, p) => {
      const key = p.category || p.type || "Без категории";
      if (!acc[key]) acc[key] = [];
      acc[key].push(p);
      return acc;
    }, {});
  }, [filteredProducts]);

  const currentEmployee = safe_employees.find((e) => String(e.id) === String(employeeId));

  const confirmSale = async () => {
    if (submitting) return;

    if (!employeeId) {
      window.notify?.("Выберите сотрудника", "error");
      return;
    }

    if (!safe_cart.length) {
      window.notify?.("Корзина пустая", "error");
      return;
    }

    if (paymentType === "transfer" && !cardId) {
      window.notify?.("Выберите карту для перевода", "error");
      return;
    }

    if (!valid || (paymentType === "cash" && (!validAmount || insufficient))) {
      window.notify?.("Проверьте сумму к оплате", "error");
      return;
    }

    if (!registerShift.cashShift) return setRequested(true);
    setSubmitting(true);
    try {
      const submit = (path, body) => apiPost(path, { ...body, shiftId: registerShift.cashShift.id }, { dataAccountId: registerShift.point });
      const completed = await saveCheckout(submit, saleClientRef, "/sales", {
        employeeId: Number(employeeId),
        paymentType,
        cardId: paymentType === "transfer" ? Number(cardId) : 0,
        discountPercent: discount,
        cashGiven: paymentType === "cash" ? cashNum : 0,
        items: cart,
      });

      window.notify?.("Продажа завершена", "success");

      setCart([]);
      setCashGiven("");
      setDiscount(0);
      setCardId("");
      setCartOpen(false);
      if (completed?.receipt) setPurchaseReceipt(completed.receipt);
    } catch (e) {
      if (e.code === "shift_required") {
        registerShift.loadCashShift(true);
        setRequested(true);
      } else window.notify?.(e?.message || "Не удалось провести продажу", "error");
    } finally {
      setSubmitting(false);
    }
  };


  const renderCart = (mobile = false) => (
    <aside
      className="shop-cart"
      role={mobile ? "dialog" : undefined}
      tabIndex={mobile ? -1 : undefined}
      aria-modal={mobile || undefined}
      aria-label="Корзина"
    >
      <div className="shop-cart-heading">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">Заказ</h2>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              {currentEmployee ? currentEmployee.name : "Сотрудник не выбран"}
            </p>
          </div>

          {mobile && (
            <button
              type="button"
              onClick={() => setCartOpen(false)}
              aria-label="Закрыть корзину"
              title="Закрыть корзину"
              className="shop-icon-button"
            >
              <X size={18} />
            </button>
          )}
        </div>
      </div>

      <div className="shop-cart-lines">
        {safe_cart.map((item) => (
          <div
            key={item.productId}
            className="shop-cart-line"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold">{item.name}</p>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  {formatMoney(item.price)} ₽ / шт.
                </p>
              </div>

              <button
                type="button"
                onClick={() => removeFromCart(item.productId)}
                aria-label="Удалить товар"
                title="Удалить товар"
                className="shop-remove"
              >
                <Trash2 size={17} />
              </button>
            </div>

            <div className="mt-2 flex items-center justify-between gap-3">
              <div className="shop-quantity">
                <button
                  type="button"
                  onClick={() => decreaseQty(item.productId)}
                  aria-label="Уменьшить количество"
                  title="Уменьшить количество"
                  className="shop-quantity-button"
                >
                  <Minus size={18} />
                </button>
                <span className="min-w-7 text-center text-sm tabular-nums">{item.qty}</span>
                <button
                  type="button"
                  onClick={() => increaseQty(item.productId)}
                  aria-label="Увеличить количество"
                  title="Увеличить количество"
                  className="shop-quantity-button"
                >
                  <Plus size={18} />
                </button>
              </div>

              <p className="text-sm font-semibold tabular-nums">
                {formatMoney(lineTotal(item))} ₽
              </p>
            </div>
          </div>
        ))}

        {!safe_cart.length && (
          <div className="shop-empty">
            <div className="mb-3 text-[var(--text-muted)]">
              <ReceiptText size={30} />
            </div>
            <p className="font-semibold">Корзина пустая</p>
            <p className="mt-1 text-sm text-[var(--text-muted)]">
              Выберите товар в каталоге.
            </p>
          </div>
        )}
      </div>

      <div className="shop-checkout p-3.5">
        <Select
          value={employeeId}
          onChange={(e) => setEmployeeId(e.target.value)}
          aria-label="Сотрудник на кассе"
          className="ui-control min-h-11 w-full"
        >
          <option value="">Выберите сотрудника</option>
          {safe_employees.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </Select>

        <Select
          value={paymentType}
          aria-label="Способ оплаты"
          onChange={(e) => setPaymentType(e.target.value)}
          className="shop-payment-method ui-control w-full"
        >
          <option value="cash">Наличные</option>
          <option value="transfer">Перевод</option>
        </Select>

        <Select
          value={discount}
          aria-label="Скидка на чек"
          onChange={(e) => setDiscount(Number(e.target.value))}
          className="shop-discount ui-control w-full"
        >
          <option value={0}>Без скидки</option>
          <option value={5}>Скидка 5%</option>
          <option value={10}>Скидка 10%</option>
          <option value={15}>Скидка 15%</option>
        </Select>

        {paymentType === "transfer" && (
          <Select
            value={cardId}
            aria-label="Счёт для перевода"
            onChange={(e) => setCardId(e.target.value)}
            className="ui-control w-full"
          >
            <option value="">Выберите счёт</option>
            {safe_cards.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}{c.owner ? ` · ${c.owner}` : ""}
              </option>
            ))}
          </Select>
        )}

        {paymentType === "cash" && (
          <input
            value={cashGiven}
            aria-label="Сумма от клиента"
            onChange={(e) => setCashGiven(e.target.value)}
            placeholder="Сумма от клиента"
            type="text"
            inputMode="decimal"
            className="ui-control w-full"
          />
        )}

        <div className="shop-checkout-amounts">
          {discountAmount > 0 && (
            <>
              <div className="flex justify-between text-sm text-[var(--text-muted)]">
                <span>До скидки</span>
                <span>{formatMoney(subtotal)} ₽</span>
              </div>
              <div className="mt-1 flex justify-between text-sm text-[var(--text-muted)]">
                <span>Скидка</span>
                <span>−{formatMoney(discountAmount)} ₽</span>
              </div>
            </>
          )}

          <div className="flex items-baseline justify-between gap-3">
            <span className="font-semibold">Итого</span>
            <span className="text-3xl font-semibold tabular-nums tracking-tight">
              {formatMoney(total)} ₽
            </span>
          </div>

          {paymentType === "cash" && !validAmount && <p role="alert">Введите сумму с точностью до копеек</p>}
          {paymentType === "cash" && hasCash && cashNum >= total && (
            <div className="shop-change">
              <span>Сдача</span>
              <span>{formatMoney(Math.max(0, changeAmount))} ₽</span>
            </div>
          )}

          {paymentType === "cash" && hasCash && cashNum < total && (
            <div className="shop-change is-short">
              <span>Не хватает</span>
              <span>{formatMoney(total - cashNum)} ₽</span>
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={confirmSale}
          disabled={submitting || !safe_cart.length || !valid || (paymentType === "cash" && (!validAmount || insufficient))}
          className="w-full workspace-primary"
        >
          {submitting ? "Провожу…" : "Провести продажу"}
        </button>
      </div>
    </aside>
  );

  return (
    <div className="shop-page" ref={pageRef}>
      {requiresStart && <ShiftStart registerShift={registerShift} cashierName={currentEmployee?.name}
        requireCashier={() => currentEmployee && { employeeId: Number(currentEmployee.id), employeeName: currentEmployee.name }}
        onExit={() => setRequested(false)} />}
      <div className="shop-layout">
        <main className="shop-menu">
          <div className="shop-menu-header shrink-0 p-3.5 sm:p-5">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h1 className="text-xl font-semibold leading-tight tracking-tight sm:text-3xl">Быстрая продажа</h1>
              </div>

              <div className="shop-menu-actions">
                <Select
                  value={employeeId}
                  onChange={(e) => setEmployeeId(e.target.value)}
                  aria-label="Сотрудник на кассе"
                  className="ui-control min-h-10 min-w-0 max-w-[45vw]"
                >
                  <option value="">Сотрудник</option>
                  {safe_employees.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.name}
                    </option>
                  ))}
                </Select>

                <button
                  type="button"
                  onClick={load}
                  aria-label="Обновить"
                  title="Обновить"
                  className="shop-icon-button"
                >
                  <RefreshCw size={17} className={loading ? "animate-spin" : ""} />
                </button>
                <ThemeToggle compact />
              </div>
            </div>

            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Найти товар…"
              aria-label="Поиск товаров"
              className="ui-control mt-3 w-full text-sm"
            />

            <div className="mt-3 flex gap-2 overflow-x-auto pb-1">
              {categories.map((category) => (
                <button
                  key={category}
                  type="button"
                  onClick={() => setActiveCategory(category)}
                  aria-pressed={activeCategory === category}
                  className="shop-category"
                >
                  {category === "all" ? "Все" : category}
                </button>
              ))}
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-3 sm:p-5">
            {Object.entries(grouped).map(([category, items]) => (
              <section key={category} className="mb-6 last:mb-0">
                <div className="mb-3 flex items-center gap-2">
                  <h2 className="text-base font-semibold">{category}</h2>
                  <span className="text-xs text-[var(--text-muted)]">
                    {items.length}
                  </span>
                </div>

                <div className="shop-products">
                  {items.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => addToCart(p)}
                      className={`shop-product${quantities.has(p.id) ? " is-in-cart" : ""}`}
                    >
                      <strong>{p.name}</strong>
                      <span>{formatMoney(p.price)} ₽<span className="shop-product-add">
                        {quantities.has(p.id) ? `×${quantities.get(p.id)}` : <Plus size={17} />}
                      </span></span>
                    </button>
                  ))}
                </div>
              </section>
            ))}

            {!filteredProducts.length && (
              <div className="shop-empty">
                <div>
                  <div className="mb-3 flex justify-center text-[var(--text-muted)]">
                    <Search size={26} />
                  </div>
                  <p className="font-semibold">Товары не найдены</p>
                  <p className="mt-1 text-sm text-[var(--text-muted)]">
                    Попробуйте изменить поиск или категорию
                  </p>
                </div>
              </div>
            )}


          </div>
        </main>

        {!mobile && <div className="shop-desktop-cart">{renderCart()}</div>}
      </div>

      {mobile && (
        <button type="button" onClick={() => setCartOpen(true)} className="shop-mobile-cart workspace-primary">
          <span className="flex items-center gap-2 text-sm"><ReceiptText size={16} /> Корзина · {safe_cart.reduce((s, i) => s + i.qty, 0)} шт</span>
          <span className="text-base">{formatMoney(total)} ₽</span>
        </button>
      )}

      {mobile && cartOpen && (
        <div
          className="shop-cart-overlay"
          onClick={() => setCartOpen(false)}
        >
          <div
            className="shop-cart-sheet"
            onClick={(e) => e.stopPropagation()}
          >
            {renderCart(true)}
          </div>
        </div>
      )}
      {purchaseReceipt && <PurchaseReceiptDialog saleId={purchaseReceipt.saleId} initialReceipt={purchaseReceipt} onClose={() => setPurchaseReceipt(null)} />}
    </div>
  );
}
