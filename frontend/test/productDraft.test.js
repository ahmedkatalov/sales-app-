import test from "node:test";
import assert from "node:assert/strict";
import { ingredientRow, prepareProduct, productDraft, recipeEstimate, recipeUnits } from "../src/utils/productDraft.js";

const stock = new Map([
  ["1", { id: 1, name: "Кофе", unit: "g", unitCost: 1.5, lossPercent: 10 }],
  ["2", { id: 2, name: "Молоко", unit: "ml", unitCost: 0.1, packagingQuantity: 1000 }],
  ["3", { id: 3, name: "Вода", unit: "bottle", unitCost: 100, packagingQuantity: 500 }],
]);
const sample = { id: 13, categoryId: 7, name: "Латте", price: 250, hidden: true, isExtra: false, cost: 49,
  recipe: [{ warehouse_item_id: 1, quantity: 0.02, quantity_unit: "kg", item_name: "Кофе" },
    { warehouseItemId: 2, quantity: 0.16, quantityUnit: "l", itemName: "Молоко" }] };
const save = (form, editing = false) => prepareProduct(form, stock, { editing, categoryRequired: !form.isExtra });

test("New item accepts explicit zero, decimal comma and spaced prices, not missing or invalid values", () => {
  const draft = productDraft(null, "create", 7);
  assert.equal(save(draft).field, "name");
  draft.name = "  Вода  ";
  for (const price of ["", " ", "xyz", "2..2", "1,5,6", "-5", "1e2", "Infinity"]) {
    assert.equal(save({ ...draft, price }).field, "price");
  }
  draft.price = "0";
  assert.equal(save(draft).payload.price, 0);
  assert.equal(save({ ...draft, categoryId: "" }).field, "category");
  assert.equal(save({ ...draft, categoryId: "", isExtra: true }).payload.categoryId, 0);
  assert.equal(save({ ...draft, cost: "-1" }).field, "cost");
  assert.deepEqual(save({ ...draft, price: "1 050,5", cost: "25,52" }).payload, {
    name: "Вода", categoryId: 7, price: 1050.5, cost: 25.52, isExtra: false, hidden: false, recipe: [],
  });
});

test("Copies start visible and don't send the original product id, edits keep visibility and manual cost mode", () => {
  const copy = productDraft(sample, "duplicate", 3);
  assert.equal(copy.name, "Латте (копия)");
  assert.equal(copy.hidden, false);
  assert.equal(copy.categoryId, "7");
  assert.ok(!("id" in save(copy).payload));
  const edit = productDraft(sample, "edit");
  assert.equal(save(edit, true).payload.hidden, true);
  assert.equal(save(edit, true).payload.costMode, "auto");
  const { payload } = save({ ...edit, costMode: "manual", cost: "85,5" }, true);
  assert.equal(payload.costMode, "manual");
  assert.equal(payload.cost, 85.5);
  assert.deepEqual(payload.recipe[0], { warehouseItemId: 1, warehouse_item_id: 1, ingredientName: "Кофе",
    itemName: "Кофе", quantity: .02, quantityUnit: "kg", quantity_unit: "kg" });
});

test("All product forms use the same estimate, including package sizes and loss", () => {
  const form = productDraft(sample, "edit");
  assert.equal(save(form, true).payload.cost, 49);
  form.recipe.push(ingredientRow({ warehouseItemId: 2, quantityUnit: "pcs", quantity: 1 }, 2));
  form.recipe.push(ingredientRow({ warehouseItemId: 3, quantityUnit: "ml", quantity: 250 }, 3));
  assert.deepEqual(recipeEstimate(form.recipe, stock), { costs: [33, 16, 100, 50], total: 199, count: 4 });
  assert.equal(save(form).payload.cost, 199);
});

test("Missing price or package size never yields a misleading partial estimate", () => {
  const draft = productDraft(sample, "edit");
  const manual = ingredientRow({ name: "Мята", quantity: 3, unit: "г" }, 2);
  assert.equal(manual.quantityUnit, "g");
  assert.equal(recipeEstimate([...draft.recipe, manual], stock).total, null);
  const piece = { ...draft.recipe[0], quantityUnit: "pcs" };
  assert.equal(recipeEstimate([...draft.recipe, piece], stock).total, null);
  assert.equal(recipeEstimate([], stock).total, null);
});

test("An incomplete ingredient blocks saving and points to the specific field, an untouched row is ignored", () => {
  const form = productDraft(sample, "duplicate");
  const add = fields => save({ ...form, recipe: [...form.recipe, ingredientRow(fields, 3)] });
  assert.equal(add({}).payload.recipe.length, 2);
  assert.equal(add({ quantity: "3" }).field, "ingredient-3");
  for (const quantity of ["", "0", "-2", "нан", "1,,2"]) {
    assert.equal(add({ quantity, name: "Сироп" }).field, "quantity-3");
  }
  assert.equal(add({ quantity: "3,5", name: "Сироп" }).payload.recipe[2].quantity, 3.5);
});

test("A blank row does not hide a valid estimate and new choices exclude incompatible units", () => {
  const draft = productDraft(sample, "edit");
  draft.recipe.push(ingredientRow({}, 2));
  assert.equal(recipeEstimate(draft.recipe, stock).total, 49);
  assert.ok(!recipeUnits("g", "g").includes("ml"));
  assert.ok(!recipeUnits("ml", "l").includes("kg"));
  assert.ok(recipeUnits("g", "g").includes("kg"));
  assert.ok(recipeUnits("pcs", "pcs").includes("ml"));
  assert.ok(recipeUnits("pcs", "шт").includes("шт"));
});
