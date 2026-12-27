// Та же граница целых копеек и то же округление, что в backend/money.go.
const MAX_CENTS = 2 ** 52 - 1;

// Цена и количество могут быть дробными. Умножаем их десятичные записи
// до округления, поэтому 10,05 × 10% даёт скидку 1,01, а не 1,00.
function decimal(value) {
  const [digits, power = "0"] = String(value).split("e");
  const [whole, fraction = ""] = digits.split(".");
  return [BigInt(whole + fraction), Number(power) - fraction.length];
}

function roundedProduct(a, b, places) {
  if (![a, b].every(n => Number.isFinite(n) && n >= 0)) return NaN;
  if (Number.isSafeInteger(a) && Number.isSafeInteger(b)) return a * b * 10 ** places;
  const [x, xp] = decimal(a);
  const [y, yp] = decimal(b);
  const power = xp + yp + places;
  if (power >= 0) return Number(x * y * 10n ** BigInt(power));
  const scale = 10n ** BigInt(-power);
  return Number((x * y + scale / 2n) / scale);
}

export function parseCash(value) {
  const raw = String(value).trim().replace(/[\u00a0\u202f ]/g, "").replace(",", ".");
  if (!/^\d+(?:\.\d{0,2})?$/.test(raw)) return NaN;
  const amount = Number(raw);
  return amount <= MAX_CENTS / 100 ? amount : NaN;
}

const lineCents = item => roundedProduct(Number(item.price), Number(item.qty), 2);
export const lineTotal = item => lineCents(item) / 100;
export const roundMoney = n => Math.sign(n) * roundedProduct(Math.abs(n), 1, 2) / 100 || 0;

export function checkoutTotals(items, discount = 0) {
  const subtotalCents = items.reduce((sum, item) => sum + lineCents(item), 0);
  const subtotal = subtotalCents / 100;
  const percent = discount === "" ? 0 : Number(String(discount).trim().replace(",", "."));
  const validDiscount = /^\d+(?:[.,]\d*)?$/.test(String(discount || "0").trim()) && percent >= 0 && percent <= 100;
  const valid = validDiscount && items.every(item => Number(item.qty) > 0) &&
    Number.isSafeInteger(subtotalCents) && subtotalCents <= MAX_CENTS;
  const discountCents = valid ? roundedProduct(subtotal, percent, 0) : 0;
  return {
    subtotal, discountPct: validDiscount ? percent : 0, discountAmount: discountCents / 100,
    total: (subtotalCents - discountCents) / 100, valid, validDiscount,
  };
}

export function cashPayment(total, input) {
  const received = input === "" ? total : parseCash(input);
  const validAmount = [total, received].every(n => Number.isFinite(n) && n >= 0);
  const change = (Math.round(received * 100) - Math.round(total * 100)) / 100;
  return { received, change, validAmount, insufficient: validAmount && change < 0 };
}

export const newClientRef = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;

// The payment dialog can stay open across the daily reset or a change in
// another tab. Never silently replace the cashier whose name it shows.
export function checkoutCashier(displayed, active, isWorker, fallbackName) {
  if (!displayed && !active && !isWorker) {
    return { employeeId: 0, employeeName: fallbackName || "Владелец" };
  }
  const employeeId = Number(active?.id);
  if (!Number.isSafeInteger(employeeId) || employeeId <= 0 ||
      employeeId !== Number(displayed?.id) || !active?.name || active.name !== displayed?.name ||
      (active.accountId && displayed.accountId && String(active.accountId) !== String(displayed.accountId))) {
    return null;
  }
  return { employeeId, employeeName: active.name };
}

// После обрыва связи повторяем именно исходный запрос. Для изменённого
// заказа прежний ключ не подходит — иначе сервер вернёт чек другой суммы.
export async function saveCheckout(post, attempt, path, payload) {
  const key = JSON.stringify([path, payload]);
  if (attempt.current && attempt.current.key !== key) {
    if (!globalThis.confirm("Предыдущий чек не подтверждён, а заказ изменился. Убедитесь в списке продаж или «К оплате», что не создаёте дубль. Отправить изменённый чек отдельно?")) {
      throw new Error("Проверьте предыдущий чек в продажах или в разделе «К оплате».");
    }
    attempt.current = null;
  }
  attempt.current ??= {
    key,
    clientRef: newClientRef(),
  };
  try {
    const saved = await post(path, { ...payload, clientRef: attempt.current.clientRef });
    if (!saved?.id || !Number.isFinite(saved.total)) throw new Error("Нет подтверждения от сервера");
    attempt.current = null;
    return saved;
  } catch (error) {
    if (error.status >= 400 && error.status < 500 && error.status !== 408) {
      attempt.current = null;
      throw error;
    }
    throw new Error("Сохранение не подтверждено. Повторите отправку этого чека или проверьте его в списке.", { cause: error });
  }
}

export function canReplaceCart(attempt) {
  return !attempt.current || globalThis.confirm("Сохранение предыдущего чека не подтверждено. Проверьте продажи и раздел «К оплате». Начать новый чек?");
}

// В интернет-заказе один товар может встретиться несколько раз с разными
// ценами. Редактируем конкретную строку, сохраняя товар для списания склада.
export function onlineCartItems(order, menu) {
  const matchName = name => String(name || "").trim().toLowerCase();
  return (Array.isArray(order.items) ? order.items : []).map((item, index) => {
    const product = menu.find(p => Number(p.id) === Number(item.productId)) ||
      menu.find(p => matchName(p.name) === matchName(item.name));
    return {
      lineKey: `order-${order.id}-${index}`, productId: product?.id ?? -(index + 1),
      name: product?.name ?? item.name, type: product ? product.typeName || product.type : "Заказ с сайта",
      price: Number(item.price ?? product?.price), qty: Number(item.qty),
      cost: Number(product?.cost || 0), custom: !product,
    };
  });
}
