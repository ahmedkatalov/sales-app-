import test from "node:test";
import { assistantPreviewResponse, assistantPreviewChat, setAssistantPreviewScenario } from "../src/assistant-preview-data.js";
import assert from "node:assert/strict";
import {
  askAssistant, assistantAccess, assistantStorageKey, assistantDraft, executeAssistantDraft,
  makeAIHistory, isAssistantConfirmation, localPurchaseReply, matchPurchaseItem, purchasePackaging, saveAssistantPurchase,
} from "../src/utils/assistantCommands.js";

const owner = assistantAccess("owner", null);
const stock = [{ id: 8, name: "Молоко", unit: "ml", quantity: 2400 }];
const draft = data => assistantDraft(data, stock, owner);

test("Права на закупку, списание и создание товаров зависят от роли и разделов", () => {
  const warehouse = assistantAccess("worker", ["/warehouse"]);
  assert.equal(warehouse.writeoff, true);
  assert.equal(warehouse.purchase, false);
  assert.equal(assistantAccess("workspace", ["/expenses"]).purchase, false);
  const employee = assistantAccess("worker", ["*"]);
  assert.equal(employee.purchase, true);
  for (const intent of ["menu_type_create", "menu_cat_create", "menu_price", "menu_create", "cash_deposit"]) {
    assert.equal(owner[intent], true);
    assert.throws(() => assistantDraft({ intent }, [], employee), /правами/);
  }
  assert.equal(assistantAccess("branch_admin", ["/work"]).menu_price, true);
  assert.throws(() => assistantDraft({ intent: "purchase" }, [], warehouse), /правами/);
});

test("История изолирована для компании, пользователя, сотрудника, точки и прав", () => {
  const session = { id: 1, accountId: 3, role: "admin", token: "hidden" };
  const id = (user, profile = 20, point = 30, pages = ["a", "b"]) =>
    assistantStorageKey({ ...session, ...user }, { id: profile }, point, pages);
  const key = id();
  for (const other of [id({id: 2}), id({accountId: 9}), id({role: "worker"}), id({}, 32), id({}, 20, 45), id({}, 20, 30, ["a"])]) {
    assert.notEqual(key, other);
  }
  assert.equal(id({}, 20, 30, ["b", "a"]), key);
  assert.doesNotMatch(key, /hidden/);
  assert.equal(assistantStorageKey({}, null, 2), "");
});

test("В API уходит только короткая переписка без файлов, карточек, ошибок и приветствия", () => {
  const history = makeAIHistory([
    ...Array.from({ length: 10 }, (_, n) => ({ role: "user", text: "Вопрос " + n })),
    { role: "bot", text: "х".repeat(900), cards: [{ id: 2 }] },
    { text: "привет", welcome: true }, { text: "ошибка", error: true }, { text: "фото", image: "data:image/png;base64,..." },
  ]);
  assert.equal(history.length, 6);
  assert.deepEqual(history[0], { role: "user", text: "Вопрос 5" });
  assert.deepEqual(history.at(-1), { role: "assistant", text: "х".repeat(480) });
});

test("Для вопроса и уточнения выполняется один вызов, без повторного текста и выгрузки каталога", async () => {
  for (const intent of ["question", "clarify"]) {
    const calls = [];
    const result = await askAssistant(async (url, body) => {
      calls.push({ url, body });
      return { intent, source: "local", answer: "Вчера 300 ₽" };
    }, "А вчера?", [{ role: "user", text: "Выручка сегодня" }]);
    assert.deepEqual(calls, [{ url: "/ai/intent", body: { text: "А вчера?", smart: true, history: [{ role: "user", text: "Выручка сегодня" }], hasPending: false } }]);
    assert.equal(result.source, "local");
  }
});

test("Совместимость со старым классификатором и защита от лишнего запроса при пустом ответе новой версии", async () => {
  const calls = [];
  const result = await askAssistant(async url => {
    calls.push(url);
    return url === "/ai/intent" ? { intent: "question" } : { answer: "Ответ" };
  }, "Сколько?", []);
  assert.deepEqual(calls, ["/ai/intent", "/ai/warehouse/ask"]);
  assert.equal(result.answer, "Ответ");
  calls.length = 0;
  await askAssistant(async url => {
    calls.push(url);
    return { intent: "question", source: "model" };
  }, "Сколько?", []);
  assert.deepEqual(calls, ["/ai/intent"]);
});

test("Поправка с «да» не исполняет черновик, модели отправляется краткое описание с источником оплаты", async () => {
  for (const t of ["да, но на 600", "да?", "измени цену", "да нет"]) assert.equal(isAssistantConfirmation(t), false);
  assert.equal(isAssistantConfirmation(" Подтверждаю! "), true);
  const row = draft({ intent: "expense", expense: { name: "Такси", amount: 400, paymentSource: "card" } });
  await askAssistant(async (url, body) => {
    assert.equal(url, "/ai/intent");
    assert.equal(body.hasPending, true);
    assert.match(body.history.at(-1).text, /Такси.*400.*С карты/);
    return { intent: "clarify", answer: "На какую сумму?" };
  }, "да, но измени", [], row);
});

test("Расходы отправляют фактический профиль и выбранную оплату, лишние поля модели отбрасываются", async () => {
  const expense = { name: "Такси", amount: 450.25, type: "Доставка", category: "household", paymentSource: "owner", accountId: 10, employeeId: 77 };
  const row = draft({ intent: "expense", expense });
  assert.equal(row.paymentSource, "owner");
  const result = await executeAssistantDraft(row, { employeeId: 42, post: async (url, payload) => {
    assert.equal(url, "/global-expenses");
    assert.deepEqual(payload, { name: "Такси", amount: 450.25, type: "Доставка", category: "household", comment: "", paymentSource: "owner", employeeId: 42 });
    return { ...payload, id: 5 };
  } });
  assert.equal(result.cards[0].expenseId, 5);
  await assert.rejects(executeAssistantDraft(row, { post: async () => ({ id: 5, amount: 450.25, paymentSource: "cash" }) }), /подтверждения/);
  assert.throws(() => draft({ intent: "expense", expense: { ...expense, amount: "450,255" } }));
});

test("Вклад владельца проверяет подтверждённую запись", async () => {
  const row = draft({ intent: "cash_deposit", cash: { amount: 600, note: "Размен" } });
  await executeAssistantDraft(row, { post: async (url, payload) => {
    assert.equal(url, "/finance/owner");
    assert.deepEqual(payload, { kind: "contribution", amount: 600, note: "Размен", employeeId: 0 });
    return { entries: [payload] };
  } });
  await assert.rejects(executeAssistantDraft(row, { post: async () => ({ entries: [] }) }), /подтверждения/);
});

test("Списание проверяет сырьё, единицу и остаток, не конвертирует объём повторно", async () => {
  const writeoff = { itemId: 8, name: "Молоко", unit: "ml", quantity: 500, reason: "Брак" };
  const row = draft({ intent: "writeoff", writeoff });
  await executeAssistantDraft(row, { post: async (url, payload) => {
    assert.equal(url, "/warehouse/items/8/writeoff");
    assert.deepEqual(payload, { quantity: 500, reason: "Брак" });
    return { success: true };
  } });
  for (const change of [{ itemId: 9 }, {name: "Сливки"}, {unit: "l"}, {quantity: 2500}, {quantity: 0}]) {
    assert.throws(() => draft({ intent: "writeoff", writeoff: { ...writeoff, ...change } }));
  }
  await assert.rejects(executeAssistantDraft(row, { post: async () => ({ success: false }) }), /подтверждения/);
});

test("Изменение цены указывает прошлую цену и не отправляет состав", async () => {
  const menuPrice = { productId: 18, name: "Латте", category: "Кофе", type: "Бар", oldPrice: 300, price: 350, recipe: [] };
  const row = draft({ intent: "menu_price", menuPrice });
  await executeAssistantDraft(row, { post: async (url, body) => {
    assert.equal(url, "/ai/menu/price");
    assert.deepEqual(body, { productId: 18, oldPrice: 300, price: 350 });
    return { success: true, price: 350 };
  } });
  await assert.rejects(executeAssistantDraft(row, { post: async () => ({success: true, price: 300}) }), /подтверждения/);
  for (const price of [0, -4, 300]) assert.throws(() => draft({ intent: "menu_price", menuPrice: { ...menuPrice, price } }));
});

test("Товар и полный состав создаются одним импортом, даже когда ингредиент ещё не заведён", async () => {
  const menu = { name: "Латте", type: "Бар", category: "Кофе", price: 320,
    recipe: [{ name: "молоко", warehouseItemId: 8, quantity: 200, unit: "ml" }, { name: "Зерно", quantity: 16, unit: "g" }] };
  const row = draft({ intent: "menu_create", menu });
  const result = await executeAssistantDraft(row, { post: async (url, body) => {
    assert.equal(url, "/menu/import");
    assert.deepEqual(body.categories[0].dishes[0].recipe, [{ name: "Молоко", quantity: 200, unit: "ml" }, { name: "Зерно", quantity: 16, unit: "g" }]);
    return { createdDishes: 1, recipeRows: 2, pendingLinks: 1 };
  } });
  assert.match(result.text, /привязк/);
  await assert.rejects(executeAssistantDraft(row, { post: async () => ({ createdDishes: 1, recipeRows: 1 }) }));
  for (const change of [{ price: 0 }, {recipe: [{}]}, {recipe: "молоко"}]) {
    assert.throws(() => draft({ intent: "menu_create", menu: { ...menu, ...change } }));
  }
});

test("Разделы и папки с одинаковыми названиями не дублируются", async () => {
  const folders = draft({ intent: "menu_cat_create", catName: "Кофе", typeName: "Бар" });
  const sections = draft({ intent: "menu_type_create", names: ["Бар", "бар", "Кухня"] });
  const calls = [];
  const api = {
    get: async url => url === "/product-types" ? [{ id: 7, name: "бар" }] : [{ id: 2, name: "кофе", typeId: 7 }],
    post: async (url, body) => { calls.push({ url, body }); return { id: 8 }; },
  };
  await executeAssistantDraft(folders, api);
  await executeAssistantDraft(sections, api);
  assert.deepEqual(calls, [{ url: "/product-types", body: { name: "Кухня" } }]);
});

test("Простые ответы по закупке распознаются локально, неоднозначные оставляются для уточнения", () => {
  const row = { purchaseQuantity: 3, purchaseUnit: "pack" };
  assert.equal(localPurchaseReply(row, "за 245,50 ₽").price, "245.50");
  assert.equal(localPurchaseReply(row, "по 0,7 л").basePerUnit, "700");
  assert.equal(localPurchaseReply({}, "500"), null);
  assert.equal(localPurchaseReply(row, "2 пачки за 300"), null);
  assert.equal(localPurchaseReply(row, "0 кг"), null);
  assert.equal(localPurchaseReply(row, "200,123 ₽"), null);
  assert.equal(matchPurchaseItem({ matchedItemId: 0, name: "Молоко" }, stock), null);
  assert.equal(matchPurchaseItem({ name: "Молоко кокосовое" }, stock), null);
  assert.equal(matchPurchaseItem({ name: "молоко" }, stock), stock[0]);
  assert.equal(matchPurchaseItem({ name: "молоко", matchedItemId: 8 }, stock), stock[0]);
});

test("Коэффициент килограмма и литра не перезаписывает размер складской упаковки", () => {
  for (const purchaseUnit of ["kg", "l", "g", "ml"]) assert.equal(purchasePackaging({ purchaseUnit, basePerUnit: 1000 }), 1);
  for (const purchaseUnit of ["pcs", "pack", "box", "bottle"]) assert.equal(purchasePackaging({ purchaseUnit, basePerUnit: "750" }), 750);
});

test("Простой ответ по цене не снимает вопрос о наименовании, фасовке и несовместимых единицах", () => {
  const item = { purchaseQuantity: 3, purchaseUnit: "pack", unit: "g" };
  const price = "Сколько заплатили за всю позицию?";
  const size = "Какой вес или объём в одной упаковке?";
  assert.equal(localPurchaseReply(item, "500 ₽", [price]).price, "500");
  for (const other of [size, "Уточните вид или размер товара «Сахар».", "Единица закупки отличается от складской. Уточните фасовку."]) {
    assert.equal(localPurchaseReply(item, "500 ₽", [price, other]), null);
  }
  assert.equal(localPurchaseReply(item, "250 мл", [size]), null);
  assert.equal(localPurchaseReply(item, "250 г", [size]).basePerUnit, "250");
});

test("Накладная проходит одной транзакцией. Сбой фото не отменяет подтверждённые приходы и расход", async () => {
  const draft = { ...assistantPreviewChat("purchase").pendingPurchaseConfirmation, purchaseRef: "receipt-1" };
  const calls = [];
  const post = async (path, body) => {
    calls.push(path);
    if (path === "/global-expenses/15/photo") throw new Error("Сеть недоступна");
    assert.equal(path, "/ai/warehouse/purchase");
    assert.deepEqual(body.items.map(x => x.id), [1, 0]);
    assert.equal(body.purchaseRef, "receipt-1");
    assert.equal(body.employeeId, 20);
    assert.equal(body.paymentSource, "card");
    assert.equal(body.photo, undefined);
    return {
      items: [{ id: 1, name: "Молоко", batchId: 5 }, { id: 4, name: "Бананы", batchId: 6 }],
      expense: { id: 15, amount: 770, paymentSource: "card" },
    };
  };
  const { cards, photoAttached } = await saveAssistantPurchase(draft, { post, employeeId: 20, paymentSource: "card", photo: "receipt" });
  assert.deepEqual(calls, ["/ai/warehouse/purchase", "/global-expenses/15/photo"]);
  assert.deepEqual(cards.map(c => c.batchId || c.expenseId), [5, 6, 15]);
  assert.equal(photoAttached, false);
});

test("Неполный ответ не считается успехом. Повтор сохраняет ключ и не переходит к отдельным приходам", async () => {
  const draft = { ...assistantPreviewChat("purchase").pendingPurchaseConfirmation, purchaseRef: "receipt-2" };
  const calls = [];
  const post = async (path, body) => {
    calls.push([path, body.purchaseRef]);
    if (calls.length > 1) throw Object.assign(new Error("Уже записано"), { status: 409 });
    return { items: [], expense: { id: 15, amount: 770, paymentSource: "owner" } };
  };
  const send = () => saveAssistantPurchase(draft, { post, paymentSource: "owner", photo: "receipt" });
  await assert.rejects(send, /подтверждения/);
  await assert.rejects(send, { status: 409 });
  assert.deepEqual(calls, Array(2).fill(["/ai/warehouse/purchase", "receipt-2"]));
});

test("Демо помощника проверяет атомарную закупку, повторы, изменение цены и списание", async t => {
  const prev = globalThis.window;
  globalThis.window = { location: { href: "http://localhost/design-preview.html?page=assistant" } };
  t.after(() => { if (prev) globalThis.window = prev; else delete globalThis.window; });
  setAssistantPreviewScenario("normal");
  const post = async (path, body) => {
    const res = assistantPreviewResponse("/api" + path, { method: body ? "POST" : "GET", body: JSON.stringify(body) });
    if (!res.ok) throw Object.assign(new Error("Ошибка"), { status: res.status });
    return res.json();
  };
  const rows = assistantPreviewChat("purchase").pendingPurchaseConfirmation;
  const receipt = { ...rows, purchaseRef: "receipt-3" };
  const milk = async () => (await post("/warehouse/items"))[0].quantity;
  const bad = structuredClone(receipt);
  bad.items[1].matched = { id: 404, name: "Бананы", unit: "g" };
  await assert.rejects(saveAssistantPurchase(bad, { post, paymentSource: "cash" }), { status: 400 });
  assert.equal(await milk(), 2200);
  await saveAssistantPurchase(receipt, { post, paymentSource: "cash" });
  await assert.rejects(saveAssistantPurchase(receipt, { post, paymentSource: "cash" }), { status: 409 });
  assert.equal(await milk(), 6200);
  const items = await post("/warehouse/items");
  for (const text of ["Спиши 200 мл молока", "Измени цену латте 350 мл на 300 ₽"]) {
    const command = await post("/ai/intent", { text });
    await executeAssistantDraft(assistantDraft(command, items, owner), { post });
  }
  assert.equal(await milk(), 6000);
  assert.equal((await post("/ai/intent", { text: "Измени цену латте 350 мл на 330 ₽" })).menuPrice.oldPrice, 300);
});

test("Сумма и источник исправляются без запроса и только в новом черновике", async () => {
  const post = () => assert.fail("Для однозначного исправления модель не нужна");
  const original = draft({ intent: "expense", expense: { name: "Такси", amount: 350, category: "household", type: "Доставка", comment: "Ночная смена", paymentSource: "card" } });
  for (const [text, amount, paymentSource] of [
    ["Сумма 500", 500, "card"], ["нет, на 600", 600, "card"], ["да, но на 600", 600, "card"],
    ["не 350, а 1 200,50 ₽", 1200.50, "card"], ["лучше наличными", 350, "cash"], ["С личной карты", 350, "owner"],
  ]) {
    const data = await askAssistant(post, text, [], original);
    assert.equal(data.source, "local");
    const result = draft(data);
    assert.deepEqual(result.body, { ...original.body, amount });
    assert.equal(result.paymentSource, paymentSource);
    assert.equal(original.body.amount, 350);
    assert.equal(original.paymentSource, "card");
    assert.throws(() => assistantDraft(data, stock, assistantAccess("worker", [])), /правами/);
  }
  const deposit = draft({intent: "cash_deposit", cash: { amount: 250, note: "Размен" }});
  const revised = draft(await askAssistant(post, "исправь сумму на 350 рублей", [], deposit));
  assert.deepEqual(revised.body, { ...deposit.body, amount: 350 });
  await assert.rejects(askAssistant(post, "0 ₽", [], deposit), /положительную/);
});

test("Неоднозначная поправка сохраняет контекст и не подтверждает старую сумму", async () => {
  const original = draft({ intent: "expense", expense: { name: "Такси", amount: 350, paymentSource: "cash" } });
  original.paymentSource = "card";
  for (const text of ["не 450, а 550", "с карты?", "500 и доставка 300", "да, но на 600 с карты", "с карты или наличными"]) {
    const result = await askAssistant(async (url, body) => {
      assert.equal(url, "/ai/intent");
      assert.equal(body.hasPending, true);
      assert.equal(body.history.length, 2);
      assert.match(body.history.at(-1).text, /Такси.*350.*С карты/);
      return { intent: "clarify", source: "model", answer: "Уточните" };
    }, text, [{role: "user", text: "Такси 350"}, {role: "bot", text: "Проверьте черновик", draftHint: true}], original);
    assert.equal(result.intent, "clarify");
  }
});
