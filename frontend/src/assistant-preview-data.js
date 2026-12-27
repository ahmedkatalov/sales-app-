// All assistant requests in the design preview stay in this in-memory fixture.
export const assistantPreviewWorkspace = { id: 9001, dataAccountId: 9001, name: "Noor Coffee" };
const workspaces = [assistantPreviewWorkspace, { id: 9002, dataAccountId: 9002, name: "Merenda · Центр" }];
const itemSeed = [
  { id: 1, name: "Молоко", quantity: 2200, unit: "ml", minQuantity: 3000, unitCost: .09 },
  { id: 2, name: "Кофе в зёрнах", quantity: 4200, unit: "g", minQuantity: 1500, unitCost: 1.2 },
  { id: 3, name: "Стаканы 250 мл", quantity: 45, unit: "pcs", minQuantity: 100, unitCost: 6 },
  { id: 4, name: "Сироп ванильный", quantity: 1800, unit: "ml", minQuantity: 500, unitCost: .5 },
  { id: 5, name: "Сливки", quantity: 1500, unit: "ml", minQuantity: 1000, unitCost: .2 },
];
let itemsByPoint = {}, prices = {}, demoExpenses = [], scenario = "normal", nextId = 100;
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const items = (point) => itemsByPoint[point] ||= structuredClone(itemSeed).map((item) => ({ ...item, id: point === 9002 ? item.id + 20 : item.id, quantity: point === 9002 ? item.quantity * 2 : item.quantity }));
const movements = (point) => [
  { id: 1, itemName: "Кофе в зёрнах", quantity: 2000, unit: "g", movementType: "in", createdAt: new Date().toISOString() },
  { id: 2, itemName: "Молоко", quantity: point === 9002 ? 8000 : 4000, unit: "ml", movementType: "in", createdAt: new Date(Date.now() - 86400000).toISOString() },
];
export function setAssistantPreviewScenario(value) {
  scenario = value;
  itemsByPoint = {};
  prices = {};
  demoExpenses = [];
}
function preparedPurchase(name, quantity, unit, price, extra = {}) {
  const storageUnit = unit === "l" ? "ml" : unit === "kg" ? "g" : "g";
  const multiplier = ["l", "kg"].includes(unit) ? 1000 : 120;
  const form = { name, purchaseQuantity: String(quantity), quantity: String(quantity), purchaseUnit: unit, unit: storageUnit, price: String(price), unitsPerPackage: "1", basePerUnit: String(multiplier === 120 ? 120 : 1), packagingQuantity: "1", controlMode: "approximate", lossPercent: 3, inventoryMethod: "average" };
  return { form, payload: { name, quantity: quantity * multiplier, unit: storageUnit, price }, computed: { quantity: quantity * multiplier, unit: storageUnit, detail: `${quantity} ${unit === "l" ? "л" : unit === "kg" ? "кг" : "шт"} × ${multiplier}` }, result: { name, ...extra }, matched: name === "Молоко" ? itemSeed[0] : null, questions: [] };
}
export function assistantPreviewChat(value) {
  const history = [
    { role: "user", text: "Покажи продажи за сегодня" },
    { role: "bot", text: "**Продажи за сегодня**\n\nВыручка — **48 750 ₽**, оформлено **76 чеков**. Средний чек — **641 ₽**.\n\n**Как платили**\n- Картой и переводом — 29 500 ₽\n- Наличными — 19 250 ₽\n\nЧаще всего заказывали капучино, латте и круассаны. Эти позиции стоит проверить перед вечерней сменой." },
    { role: "user", text: "Что стоит заказать на склад?" },
    { role: "bot", text: "На складе ниже минимального остатка две позиции:\n\n- **Молоко** — 2 200 мл при минимуме 3 000 мл.\n- **Стаканы 250 мл** — 45 шт. при минимуме 100 шт.\n\nНачните с них. Остальные позиции из списка пока выше заданного минимума." },
  ];
  if (value === "history") return { messages: history };
  if (["purchase", "many-purchase"].includes(value)) {
    const prepared = value === "many-purchase" ? Array.from({ length: 18 }, (_, index) => preparedPurchase(`Позиция ${index + 1}`, 1, "kg", 250)) : [preparedPurchase("Молоко", 4, "l", 420), preparedPurchase("Бананы", 5, "pcs", 350, { assumedWeight: true, assumedNote: "120 г за штуку" })];
    return { messages: [{ role: "user", text: "Проверь закупку перед записью" }, { role: "bot", text: "Подготовил позиции. Проверьте количество, стоимость и выбранную точку. При необходимости уточните вес." }], pendingPurchaseConfirmation: { wsName: assistantPreviewWorkspace.name, items: prepared } };
  }
  if (value === "clarification") {
    const prepared = preparedPurchase("Молоко", 4, "l", 0);
    return { messages: [{ role: "user", text: "Купили молоко 4 л" }, { role: "bot", text: "Уточните стоимость молока, чтобы подготовить закупку." }], pendingItems: [{ ...prepared, originalText: "Молоко 4 л", questions: ["Сколько заплатили за всю позицию?"] }] };
  }
  return undefined;
}
export function assistantPreviewResponse(url, options = {}) {
  const location = new URL(window.location.href);
  if (location.searchParams.get("page") !== "assistant" && location.pathname !== "/ai-warehouse") return null;
  const parsed = new URL(url, location.origin);
  const path = parsed.pathname.replace(/^\/api/, "");
  const point = Number(parsed.searchParams.get("accountId")) || 9001;
  const method = options.method || "GET";
  if (method === "GET") {
    if (path === "/my-workspaces") return json(workspaces);
    if (["/warehouse/items", "/warehouse/movements", "/product-types", "/product-categories"].includes(path) && scenario === "context-error") return json({ error: "Не удалось загрузить данные точки. Проверьте соединение." }, 503);
    if (path === "/warehouse/items") return json(scenario === "empty-stock" ? [] : items(point));
    if (path === "/warehouse/movements") return json(scenario === "empty-stock" ? [] : movements(point));
    if (path === "/product-types") return json([{ id: 1, name: "Бар" }, { id: 2, name: "Кухня" }]);
    if (path === "/product-categories") return json([{ id: 1, typeId: 1, name: "Кофе" }, { id: 2, typeId: 2, name: "Десерты" }]);
    if (path === "/global-expenses") return json(demoExpenses.filter(e => e.accountId === point));
    return null;
  }
  const body = JSON.parse(options.body || "{}");
  if (path.startsWith("/ai/") && scenario === "response-error") return json({ error: "Помощник временно недоступен. Попробуйте отправить запрос позже." }, 503);
  const stock = items(point);
  const oldPrice = prices[point] ?? 270;
  if (path === "/ai/intent") {
    const price = body.text.match(/цену латте.* на (\d+)/i);
    if (price) return json({ intent: "menu_price", source: "local", menuPrice: {
      productId: 7, name: "Латте 350 мл", type: "Бар", category: "Кофе", oldPrice, price: Number(price[1]),
    } });
    const waste = body.text.match(/спиши (\d+) мл молок/i);
    if (waste) return json({ intent: "writeoff", source: "local", writeoff: {
      itemId: stock[0].id, name: stock[0].name, unit: "ml", quantity: Number(waste[1]), reason: "Утиль",
    } });
    if (/купили|закупк|молоко.*(?:л|пачк)/i.test(body.text)) return json({ intent: "purchase", source: "local", items: [{ name: "Молоко", purchaseQuantity: 4, quantity: 4, purchaseUnit: "l", unit: "ml", price: 420, matchedItemId: point === 9002 ? 21 : 1, questions: [] }] });
    if (/запиши расход/i.test(body.text)) return json({ intent: "expense", source: "local", expense: { name: "Доставка продуктов", category: "household", type: "Доставка", amount: 650, questions: [] } });

    const branch = workspaces.find((workspace) => workspace.id === point)?.name || assistantPreviewWorkspace.name;
    if (/продаж|выручк/i.test(body.text)) return json({ intent: "question", source: "local", answer: `**Продажи за сегодня · ${branch}**\n\nВыручка — **48 750 ₽**, оформлено **76 чеков**. Средний чек — **641 ₽**.\n\n- Картой и переводом — 29 500 ₽\n- Наличными — 19 250 ₽\n\nСамые популярные позиции — капучино, латте и круассаны.` });
    if (/заканч|остат|склад/i.test(body.text)) return json({ intent: "question", source: "local", answer: scenario === "empty-stock" ? "На выбранной точке пока нет складских позиций." : `**Остатки · ${branch}**\n\n${point === 9002 ? "Все позиции из списка выше заданного минимума." : "Пора пополнить две позиции:\n- **Молоко** — 2 200 мл, минимум 3 000 мл.\n- **Стаканы 250 мл** — 45 шт., минимум 100 шт."}\n\nМожно записать закупку сообщением или прикрепить фото накладной.` });
    return json({ intent: "question", source: "local", answer: "**Разберём задачу по шагам**\n\nНачните с самых продаваемых позиций. Проверьте их состав и себестоимость, затем сравните расходы на сырьё с выручкой.\n\nМогу помочь с остатками, продажами, меню и расходами. Напишите, какой период или товар вас интересует." });
  }
  if (path === "/global-expenses" && method === "POST") { const expense = { ...body, id: ++nextId }; demoExpenses.push(expense); return json(expense); }
  if (path === "/ai/menu/price") {
    if (body.productId !== 7 || body.oldPrice !== oldPrice) return json({ error: "Цена изменилась." }, 409);
    prices[point] = body.price;
    return json({ success: true, price: body.price });
  }
  const waste = path.match(/^\/warehouse\/items\/(\d+)\/writeoff$/);
  if (waste) {
    const item = stock.find(i => i.id === Number(waste[1]));
    if (!item || body.quantity > item.quantity) return json({ error: "Проверьте остаток." }, 400);
    item.quantity -= body.quantity;
    return json({ success: true });
  }
  if (path === "/ai/warehouse/purchase") {
    if (demoExpenses.some(e => e.accountId === point && e.purchaseRef === body.purchaseRef)) {
      return json({ error: "Закупка уже записана." }, 409);
    }
    const next = structuredClone(stock);
    const saved = [];
    let cents = 0;
    for (const row of body.items) {
      const item = row.id ? next.find(i => i.id === row.id) : { ...row, id: ++nextId, quantity: 0 };
      if (!item || item.unit !== row.unit || item.name !== row.name || !(row.quantity > 0 && row.price > 0)) {
        return json({ error: "Проверьте товар, количество и цену." }, 400);
      }
      if (!row.id) next.push(item);
      item.quantity += row.quantity;
      saved.push({ id: item.id, name: item.name, batchId: ++nextId });
      cents += Math.round(row.price * 100);
    }
    itemsByPoint[point] = next;
    const expense = { id: ++nextId, accountId: point, purchaseRef: body.purchaseRef, paymentSource: body.paymentSource, amount: cents / 100 };
    demoExpenses.push(expense);
    return json({ items: saved, expense });
  }
  return json({ error: "Этот сценарий доступен в рабочем приложении." }, 400);
}
