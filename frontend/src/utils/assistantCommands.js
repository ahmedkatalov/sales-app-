import { parseCash } from "./checkout.js";
import { expenseSource, OWNER_KINDS, SOURCE_LABELS } from "./expenses.js";
import { formatMoney } from "./format.js";

const clean = value => typeof value === "string" ? value.trim().replace(/\s+/gu, " ") : "";
const key = value => clean(value).toLowerCase();
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const money = amount => formatMoney(amount) + " ₽";
const units = { g: "г", ml: "мл", pcs: "шт", kg: "кг", l: "л", bottle: "бут", box: "кор", pack: "упак" };
const measure = ({quantity, unit}) => String(quantity).replace(".", ",") + " " + units[unit];

export function assistantAccess(role, pages) {
  const has = path => role === "owner" || (Array.isArray(pages) && (pages.includes("*") || pages.includes(path)));
  const manager = ["owner", "admin", "branch_admin"].includes(role);
  const expense = has("/expenses");
  const warehouse = has("/warehouse");
  const menu = manager && has("/work");
  return {
    manager, purchase: expense && warehouse, writeoff: warehouse, expense, cash_deposit: manager && expense,
    menu_create: menu, menu_price: menu, menu_cat_create: menu, menu_type_create: menu,
  };
}

export function assistantStorageKey(session, profile, point, pages) {
  if (!session?.id || !point) return "";
  const access = Array.isArray(pages) ? [...pages].sort() : [];
  return "sales_app_ai_chat_v2_" + JSON.stringify([
    session.ownerAccountId || session.accountId, session.id, session.role, profile?.id || 0, point, access,
  ]);
}

export function makeAIHistory(messages) {
  return messages
    .filter(msg => typeof msg?.text === "string" && msg.text.trim() && !msg.error && !msg.image && !msg.welcome && !msg.draftHint)
    .slice(-6)
    .map(msg => ({ role: msg.role === "user" ? "user" : "assistant", text: Array.from(msg.text).slice(0, 480).join("") }));
}

// Only an exact correction to an existing draft can skip the provider.
// The result still goes through assistantDraft and explicit confirmation.
export function paymentCorrection(text) {
  const phrase = key(text).replace(/ё/g, "е").replace(/^(?:нет,? |лучше |оплата |оплатил[аи]? )/u, "").replace(/[.!]$/u, "");
  if (/^(с карты|по карте|картой|безналом)$/u.test(phrase)) return "card";
  if (/^(из кассы|наличными|наличкой)$/u.test(phrase)) return "cash";
  if (/^(с личной карты|из своих|из личных|личными|за свой счет)$/u.test(phrase)) return "owner";
  return null;
}

function reviseDraft(draft, text) {
  if (!draft || !["expense", "cash_deposit"].includes(draft.intent)) return null;
  const source = draft.intent === "expense" && paymentCorrection(text);
  let amount = draft.body.amount;
  if (!source) {
    const phrase = key(text).replace(/[.!]$/u, "")
      .replace(/^(?:нет|да,? но),? /u, "")
      .replace(/^(?:(?:измени |поменяй |исправь )?сумм[ау](?: на |: ?| )|(?:лучше |исправь )?на )/u, "");
    const edit = phrase.match(/^(?:не (\d+(?: \d{3})*(?:[.,]\d{1,2})?),? а )?(\d+(?: \d{3})*(?:[.,]\d{1,2})?)\s*(?:₽|р|руб|рублей|рубля|рубль)?$/u);
    if (!edit || (edit[1] && parseCash(edit[1]) !== amount)) return null;
    amount = parseCash(edit[2]);
    if (!(amount > 0)) throw new Error("Укажите положительную сумму в рублях. Ничего не записано.");
  }
  const revision = source ? "Источник оплаты · " + SOURCE_LABELS[source] : "Сумма в черновике · " + money(amount);
  const result = { source: "local", intent: draft.intent, revision };
  if (draft.intent === "expense") {
    result.expense = { ...draft.body, amount, paymentSource: source || draft.paymentSource };
  } else {
    result.cash = { amount, note: draft.body.note };
  }
  return result;
}

// Current servers return the full answer in a single trip. Only an old
// question classifier lacking both source and answer needs a second request.
export async function askAssistant(post, text, messages, draft) {
  const revision = reviseDraft(draft, text);
  if (revision) return revision;
  const history = makeAIHistory(messages);
  if (draft) {
    const info = [draft.title, draft.summary, SOURCE_LABELS[draft.paymentSource], ...draft.details];
    history.push({ role: "assistant", text: ("Черновик, не записан. " + info.filter(Boolean).join(" · ")).slice(0, 480) });
    if (history.length > 6) history.shift();
  }
  const result = await post("/ai/intent", { text, smart: true, history, hasPending: Boolean(draft) });
  if (!result?.intent || result.error) throw new Error(result?.error || "Не удалось определить запрос.");
  if (!result.answer && !result.source && result.intent === "question") {
    const answer = await post("/ai/warehouse/ask", { text, history });
    return { intent: "question", answer: answer?.answer, source: answer?.source };
  }
  return result;
}

// A correction such as «да, но на 500» must never commit a stale draft.
export function isAssistantConfirmation(text) {
  return /^(да|ага|верно|подтверждаю|записывай|запиши|ок|окей|сохрани|сохраняй|давай)[.!]*$/iu.test(text.trim());
}

function required(condition, error) {
  if (!condition) throw new Error(error);
}

function ingredient(row, items) {
  const linked = row?.warehouseItemId && items.find(item => item.id === row.warehouseItemId);
  const name = clean(linked?.name || row?.name);
  required(name && Number.isFinite(row.quantity) && row.quantity > 0 && Object.hasOwn(units, row.unit),
    "Уточните название, количество и единицу каждого ингредиента.");
  return { name, quantity: row.quantity, unit: row.unit };
}

// Only copy validated values into the draft. The provider cannot choose an API
// URL or forward extra fields such as accountId, employeeId or updatePrices.
export function assistantDraft(data, items, access) {
  const { intent } = data;
  required(access[intent] === true, "Эта операция недоступна с вашими правами.");
  const qs = data.expense?.questions || data.cash?.questions || data.menu?.questions || data.writeoff?.questions;
  if (Array.isArray(qs) && qs.length) throw new Error(qs.join("\n"));
  switch (intent) {
    case "expense": {
      const row = data.expense || {};
      const amount = parseCash(row.amount), name = clean(row.name);
      required(name && amount > 0, "Что записать в расходы и на какую сумму?");
      const category = row.category === "products" ? "products" : "household";
      const type = clean(row.type) || "Прочее", comment = clean(row.comment);
      return {
        intent, title: "Расход", confirm: "Записать расход", summary: name + " · " + money(amount),
        details: [(category === "products" ? "Продукты" : "Бытовые") + " / " + type, comment].filter(Boolean),
        body: { name, amount, type, category, comment }, paymentSource: expenseSource({ paymentSource: row.paymentSource || data.paymentSource }),
      };
    }
    case "cash_deposit": {
      const amount = parseCash(data.cash?.amount), note = clean(data.cash?.note);
      required(amount > 0, "Сколько денег владелец вносит в кассу?");
      return {
        intent, title: "Вклад владельца", confirm: "Внести в кассу", summary: money(amount),
        details: [note, OWNER_KINDS.contribution.hint].filter(Boolean), body: { amount, note, kind: "contribution" },
      };
    }
    case "writeoff": {
      const row = data.writeoff || {};
      const item = items.find(item => item.id === row.itemId);
      required(item && positiveId(row.itemId) && !item.hidden && item.unit === row.unit && Object.hasOwn(units, row.unit)
        && key(row.name) === key(item.name), "Уточните наименование и единицы сырья на складе.");
      required(Number.isFinite(row.quantity) && row.quantity > 0 && row.quantity <= item.quantity, "Проверьте количество для списания и остаток сырья.");
      const reason = clean(row.reason) || "Утиль";
      return {
        intent, title: "Списание со склада", confirm: "Списать", summary: item.name + " · " + measure(row),
        details: ["На складе " + measure(item), reason], itemId: item.id, body: { quantity: row.quantity, reason },
      };
    }
    case "menu_price": {
      const row = data.menuPrice || {};
      const oldPrice = parseCash(row.oldPrice), price = parseCash(row.price), name = clean(row.name);
      required(positiveId(row.productId) && name && oldPrice >= 0 && price > 0 && price !== oldPrice, "Уточните товар и новую цену продажи.");
      return {
        intent, title: "Изменение цены", confirm: "Изменить цену", summary: name + " · " + money(oldPrice) + " → " + money(price),
        details: [[clean(row.type), clean(row.category)].filter(Boolean).join(" / ")].filter(Boolean),
        body: { productId: row.productId, oldPrice, price },
      };
    }
    case "menu_create": {
      const row = data.menu || {};
      const price = parseCash(row.price), name = clean(row.name), type = clean(row.type), category = clean(row.category);
      required(name && price > 0 && type && category, "Уточните название, цену продажи, раздел и папку товара.");
      required(row.recipe == null || Array.isArray(row.recipe), "Уточните состав товара.");
      const recipe = (row.recipe || []).map(r => ingredient(r, items));
      return {
        intent, title: "Новый товар", confirm: "Добавить товар", summary: name + " · " + money(price),
        details: [type + " / " + category, recipe.length ? recipe.map(r => r.name + " " + measure(r)).join(" · ") : "Без состава и списания сырья"],
        body: { categories: [{ type, name: category, dishes: [{ name, price, recipe }] }] },
      };
    }
    case "menu_type_create": {
      const names = new Map((Array.isArray(data.names) ? data.names : []).map(name => [key(name), clean(name)]));
      required(names.size && !names.has(""), "Как назвать раздел меню?");
      const list = [...names.values()];
      return { intent, title: "Разделы меню", confirm: "Создать", summary: list.join(", "), details: [], names: list };
    }
    case "menu_cat_create": {
      const type = clean(data.typeName), name = clean(data.catName);
      required(type && name, "Уточните раздел и название папки.");
      return { intent, title: "Папка меню", confirm: "Создать папку", summary: type + " / " + name,
        details: ["Если раздела нет, он тоже будет создан."], names: [type], category: name };
    }
    default: throw new Error("Неизвестная операция.");
  }
}

const confirmed = ok => required(ok, "Нет подтверждения от сервера. Проверьте данные перед повтором.");

export const purchaseTotal = rows => rows.reduce((sum, { payload }) => sum + Math.round(payload.price * 100), 0) / 100;

// One receipt, one transaction. Keep the same reference on every attempt.
export async function saveAssistantPurchase(draft, { post, employeeId = 0, paymentSource, photo }) {
  const { purchaseRef, items: rows } = draft;
  required(purchaseRef && rows.length && Object.hasOwn(SOURCE_LABELS, paymentSource), "Проверьте закупку и источник оплаты.");
  const items = rows.map(({ matched, payload, questions }) => {
    const name = clean(matched?.name || payload.name);
    required(!questions?.length && name && Number.isFinite(payload.quantity) && payload.quantity > 0 &&
      Number.isFinite(payload.price) && parseCash(payload.price) > 0 && Object.hasOwn(units, payload.unit) &&
      (!matched || (positiveId(matched.id) && payload.unit === matched.unit)), "Проверьте количество, единицы и цены закупки.");
    return { ...payload, name, id: matched?.id || 0 };
  });
  const result = await post("/ai/warehouse/purchase", { items, purchaseRef, employeeId, paymentSource });
  const expense = result?.expense;
  confirmed(positiveId(expense?.id) && expense.amount === purchaseTotal(rows) && expense.paymentSource === paymentSource &&
    Array.isArray(result.items) && result.items.length === items.length);
  const cards = result.items.map((row, i) => {
    const item = items[i];
    confirmed(positiveId(row?.id) && positiveId(row.batchId) && (!item.id || row.id === item.id) && key(row.name) === key(item.name));
    return { name: row.name, itemId: row.id, batchId: row.batchId, qty: measure(item), detail: rows[i].computed.detail + " · " + money(item.price) };
  });
  let photoAttached = false;
  if (photo) {
    try {
      const upload = await post("/global-expenses/" + expense.id + "/photo", { photo });
      photoAttached = upload?.hasPhoto === true;
    } catch { /* The expense already exists. Only retry its attachment. */ }
  }
  if (!photoAttached) cards.push({ kind: "photoPrompt", expenseId: expense.id });
  return { expense, cards, photoAttached };
}

export async function executeAssistantDraft(draft, { post, get, employeeId = 0 }) {
  const { intent, body, summary } = draft;
  switch (intent) {
    case "expense": {
      const result = await post("/global-expenses", { ...body, paymentSource: draft.paymentSource, employeeId });
      confirmed(positiveId(result?.id) && result.amount === body.amount && result.paymentSource === draft.paymentSource);
      return { text: "Расход записан. " + summary + " · " + SOURCE_LABELS[draft.paymentSource], cards: [{ kind: "photoPrompt", expenseId: result.id }] };
    }
    case "cash_deposit": {
      const result = await post("/finance/owner", { ...body, employeeId });
      confirmed(Array.isArray(result?.entries) && result.entries.some(row => row.kind === body.kind && row.amount === body.amount && row.note === body.note));
      return { text: "Вклад владельца записан. В кассу внесено " + summary + "." };
    }
    case "writeoff": {
      const result = await post("/warehouse/items/" + draft.itemId + "/writeoff", body);
      confirmed(result?.success === true);
      return { text: "Списание проведено. " + summary + "." };
    }
    case "menu_price": {
      const result = await post("/ai/menu/price", body);
      confirmed(result?.success === true && result.price === body.price);
      return { text: "Цена обновлена. " + summary + "." };
    }
    case "menu_create": {
      // The import transaction creates the entire folder, product and recipe,
      // preserving even ingredients without a stock link and skipping duplicates.
      const result = await post("/menu/import", body);
      if (result?.createdDishes === 0 && result.skippedDishes === 1) return { text: "Товар уже есть в этой папке. Цена и состав сохранены без изменений." };
      confirmed(result?.createdDishes === 1 && result.recipeRows === body.categories[0].dishes[0].recipe.length);
      return { text: "Товар добавлен. " + summary + "." + (result.pendingLinks ? " Проверьте привязку ингредиентов к складу. Без привязки осталось " + result.pendingLinks + "." : "") };
    }
    case "menu_type_create":
    case "menu_cat_create": {
      const [types, folders] = await Promise.all([get("/product-types"), draft.category ? get("/product-categories") : []]);
      confirmed(Array.isArray(types) && Array.isArray(folders));
      const created = [];
      for (const name of draft.names) {
        const matches = types.filter(t => key(t.name) === key(name));
        required(matches.length <= 1, "Есть несколько разделов с таким названием. Проверьте их в меню.");
        const type = matches[0] || await post("/product-types", { name });
        confirmed(positiveId(type?.id));
        if (!matches.length) created.push(name);
        if (draft.category) {
          if (folders.some(f => (f.typeId || f.type_id) === type.id && key(f.name) === key(draft.category))) return { text: "Папка уже есть в этом разделе." };
          const result = await post("/product-categories", { name: draft.category, typeId: type.id });
          confirmed(positiveId(result?.id));
          return { text: "Папка создана. " + summary + "." };
        }
      }
      return { text: created.length ? "Созданы разделы «" + created.join("», «") + "»." : "Все эти разделы уже есть в меню." };
    }
    default: throw new Error("Неизвестная операция.");
  }
}

const packageUnits = ["pack", "box", "bottle", "pcs"];

// For kg/l the value 1000 is a unit conversion, never a package size.
// Sending 1 tells the stock API to retain the item's existing packaging.
export function purchasePackaging(form) {
  if (!packageUnits.includes(form.purchaseUnit) || packageUnits.includes(form.unit)) return 1;
  const size = Number(form.basePerUnit || form.packagingQuantity || 1);
  return Number.isFinite(size) && size > 1 ? size : 1;
}

// Match only the known single-purpose questions. A price reply must never
// resolve an ambiguity about the product, its units or a second missing field.
const purchaseQuestions = {
  price: /^(?:Сколько заплатили за всю позицию\?|За сколько купили «[^»]+»\? Укажи общую цену закупки\.)$/iu,
  quantity: /^Сколько купили(?:\?| товара «[^»]+»\? Например: 4 пачки, 100 шт, 2 кг\.)$/iu,
  packaging: /^(?:Укажите|Какой) вес или объём в одной упаковке[.?]$/iu,
};

export function localPurchaseReply(form, reply, questions = []) {
  const asked = kind => questions.every(q => purchaseQuestions[kind].test(clean(q)));
  const text = clean(reply).toLowerCase().replace(/(\d),(\d)/g, "$1.$2");
  const amount = text.match(/^(?:за |итого |цена )?(\d+(?:\.\d{1,2})?)\s*(?:₽|р\.?|руб\.?|рублей|рубля|рубль)?$/u);
  const knownQuantity = Number(form.purchaseQuantity || form.quantity) > 0;
  if (asked("price") && amount && parseCash(amount[1]) > 0 && (knownQuantity && !(Number(form.price) > 0) || /[р₽]|за |итого |цена /u.test(text))) {
    return { ...form, price: amount[1] };
  }
  const measurement = text.match(/^(?:по )?(\d+(?:\.\d+)?)\s*(кг|г|гр|л|мл|шт\.?)$/u);
  if (!measurement || !(Number(measurement[1]) > 0)) return null;
  const purchaseUnit = { кг: "kg", г: "g", гр: "g", л: "l", мл: "ml", шт: "pcs", "шт.": "pcs" }[measurement[2]];
  const unit = { kg: "g", l: "ml" }[purchaseUnit] || purchaseUnit;
  if (knownQuantity && packageUnits.includes(form.purchaseUnit) && unit !== "pcs") {
    if (!asked("packaging") || (["g", "ml"].includes(form.unit) && form.unit !== unit)) return null;
    const basePerUnit = String(Number(measurement[1]) * (purchaseUnit === unit ? 1 : 1000));
    return { ...form, unit, basePerUnit, packagingQuantity: basePerUnit };
  }
  if (text.startsWith("по ") || !asked("quantity")) return null;
  return { ...form, purchaseQuantity: measurement[1], quantity: measurement[1], purchaseUnit, unit };
}

export function matchPurchaseItem(result, items) {
  if (result.matchedItemId != null) return items.find(i => i.id === result.matchedItemId && !i.hidden) || null;
  const exact = items.filter(i => !i.hidden && key(i.name) === key(result.name));
  return exact.length === 1 ? exact[0] : null;
}
