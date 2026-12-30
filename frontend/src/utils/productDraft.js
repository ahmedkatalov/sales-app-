import { asArray, num } from "./format.js";
import { getWarehouseUnitCost, CONTAINER_UNITS, UNIT_LABELS } from "./menu.js";

const piece = unit => unit === "pcs" || CONTAINER_UNITS.includes(unit);
const units = { "г": "g", "кг": "kg", "мл": "ml", "л": "l", "шт": "pcs", "бут": "bottle", "упак": "pack", "кор": "box" };
const input = value => String(value ?? "").replace(".", ",");
const decimal = value => {
  const clean = String(value).trim().replace(/\s/g, "");
  return /^(?:\d+[.,]?\d*|[.,]\d+)$/.test(clean) && Number.isFinite(num(clean));
};

// Keep the original unit selectable for existing recipes imported from another system.
export function recipeUnits(storage, current) {
  const allowed = Object.keys(UNIT_LABELS).filter(unit => {
    if (!storage || unit === storage) return true;
    if (piece(storage)) return !piece(unit);
    if (piece(unit)) return true;
    return ["g", "kg"].includes(unit) === ["g", "kg"].includes(storage);
  });
  if (current && !allowed.includes(current)) allowed.push(current);
  return allowed;
}

const isEmpty = row => !row.warehouseItemId && !row.ingredientName.trim() && !row.quantity.trim();

export function ingredientRow(row, key) {
  const id = row.warehouseItemId || row.warehouse_item_id || "";
  const unit = row.quantityUnit || row.quantity_unit || row.unit || "g";
  return {
    key, warehouseItemId: String(id),
    ingredientName: row.ingredientName || row.itemName || row.item_name || row.name || "",
    quantity: input(row.quantity), quantityUnit: units[unit] || unit,
    mode: id ? "warehouse" : "manual",
  };
}

export function productDraft(product, mode, initialCategoryId) {
  const source = product || {};
  return {
    name: mode === "duplicate" ? source.name + " (копия)" : source.name || "",
    categoryId: String((product ? source.categoryId || source.category_id : initialCategoryId) || ""),
    price: input(source.price), cost: input(source.cost),
    hidden: mode === "edit" && !!source.hidden, isExtra: !!source.isExtra,
    costMode: source.costMode === "manual" ? "manual" : "auto",
    recipe: asArray(source.recipe).map(ingredientRow),
  };
}

// A piece without a pack size needs the server's ingredient-specific conversion.
// Never present a partial total as the cost of the whole recipe.
export function ingredientCost(row, item) {
  if (!item || !decimal(row.quantity) || num(row.quantity) <= 0) return null;
  let quantity = num(row.quantity);
  let unit = row.quantityUnit || item.unit;
  if (unit !== item.unit) {
    if (unit === "kg" || unit === "l") {
      quantity *= 1000;
      unit = unit === "kg" ? "g" : "ml";
    }
    const pack = num(item.packagingQuantity);
    if ((unit === "g" && item.unit === "kg") || (unit === "ml" && item.unit === "l")) quantity /= 1000;
    else if (unit !== item.unit) {
      if (pack <= 0 || pack === 1) return null;
      if (piece(unit) && ["g", "ml"].includes(item.unit)) quantity *= pack;
      else if (piece(item.unit) && ["g", "ml"].includes(unit)) quantity /= pack;
      else return null;
    }
  }
  const cost = quantity * (1 + Math.max(0, num(item.lossPercent)) / 100) * getWarehouseUnitCost(item);
  return Number.isFinite(cost) && cost > 0 ? cost : null;
}

export function recipeEstimate(recipe, stock) {
  const costs = recipe.map(row => ingredientCost(row, stock.get(row.warehouseItemId)));
  const filled = costs.filter((_, index) => !isEmpty(recipe[index]));
  const total = filled.length && filled.every(cost => cost !== null) ? filled.reduce((a, b) => a + b, 0) : null;
  return { costs, total, count: filled.length };
}

export function prepareProduct(form, stock, { editing, categoryRequired }) {
  const fail = (field, error) => ({ field, error });
  if (!form.name.trim()) return fail("name", "Введите название товара");
  if (categoryRequired && !form.categoryId) return fail("category", "Выберите категорию товара");
  if (!decimal(form.price)) return fail("price", "Укажите цену продажи. Для бесплатного товара введите 0.");
  const recipe = [];
  for (const row of form.recipe) {
    const item = stock.get(row.warehouseItemId);
    const name = (item?.name || row.ingredientName).trim();
    if (isEmpty(row)) continue;
    if (!name && !row.warehouseItemId) return fail("ingredient-" + row.key, "Выберите сырьё или введите название ингредиента");
    if (!decimal(row.quantity) || num(row.quantity) <= 0) {
      return fail("quantity-" + row.key, "Укажите количество больше нуля для «" + (name || "Ингредиент") + "»");
    }
    const id = Number(row.warehouseItemId) || 0;
    recipe.push({
      warehouseItemId: id, warehouse_item_id: id, ingredientName: name, itemName: name,
      quantity: num(row.quantity), quantityUnit: row.quantityUnit, quantity_unit: row.quantityUnit,
    });
  }
  const automatic = recipe.length > 0 && form.costMode === "auto";
  if (!automatic && form.cost.trim() && !decimal(form.cost)) return fail("cost", "Проверьте себестоимость товара");
  const estimate = automatic ? recipeEstimate(form.recipe, stock).total : null;
  return { payload: {
    name: form.name.trim(), categoryId: Number(form.categoryId) || 0,
    price: num(form.price), cost: estimate ?? (decimal(form.cost) ? num(form.cost) : 0),
    hidden: form.hidden, isExtra: form.isExtra, recipe,
    ...(editing && { costMode: automatic ? "auto" : "manual" }),
  } };
}
