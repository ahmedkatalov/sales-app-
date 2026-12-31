import test from "node:test";
import assert from "node:assert/strict";
import { localIngredientSuggestions, matchSuggestedIngredient } from "../src/hooks/useIngredientSuggest.js";

const milk = { id: 8, name: "Молоко", unit: "ml" };
const stock = [
  { id: 1, name: "Молоко", unit: "ml", hidden: true },
  { id: 2, name: "Молоко", unit: "ml", deleted: true },
  { id: 3, name: "Молоко кокосовое", unit: "ml" },
  { id: 4, name: "Молоко овсяное", unit: "ml" },
  { id: 5, name: "Молоко банановое", unit: "ml" },
  { id: 6, name: "Молоко сухое", unit: "g" },
  { id: 7, name: "Кофе в зёрнах", unit: "g" },
  milk,
];

test("Stock suggestions prioritise an exact match and skip unavailable items", () => {
  const ids = query => localIngredientSuggestions(query, stock, 2).map(item => item.warehouseId);
  assert.deepEqual(ids("молоко"), [8, 3, 4, 5]);
  assert.deepEqual(ids("зерна"), [7]);
  assert.deepEqual(ids("м"), []);
  assert.deepEqual(ids("несуществующий ингредиент"), []);
});

test("A suggested ingredient is linked only to a current, unambiguous warehouse item", () => {
  const row = { name: "  молоко  ", unit: "мл" };
  assert.equal(matchSuggestedIngredient(row, stock), milk);
  assert.equal(matchSuggestedIngredient({ ...row, unit: "г" }, stock), null);
  assert.equal(matchSuggestedIngredient({ ...row, warehouseId: 1 }, stock), null);
  assert.equal(matchSuggestedIngredient({ ...row, warehouseId: 3 }, stock), null);
  const ambiguous = [...stock, { ...milk, id: 12 }];
  assert.equal(matchSuggestedIngredient(row, ambiguous), null);
  assert.equal(matchSuggestedIngredient({ ...row, warehouseId: 8 }, ambiguous), milk);
  assert.equal(matchSuggestedIngredient({ ...row, warehouseId: 8 }, [{ ...milk, name: "Сливки" }]), null);
});
