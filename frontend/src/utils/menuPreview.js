const clean = value => String(value ?? '').trim().replace(/\s+/gu, ' ');
const key = (...parts) => JSON.stringify(parts.map(part => clean(part).toLowerCase()));

// Cleanup is stricter than matching an import. A namesake with another
// price, stock link, recipe or sale state must stay in the catalogue.
export function menuDuplicates(products, folders) {
  if (!Array.isArray(products) || !Array.isArray(folders)) {
    throw new Error('Не удалось проверить весь каталог. Повторите проверку.');
  }
  const section = item => item.typeId || item.typeName || item.type;
  const seen = new Set();
  const occupied = new Set();
  const toDelete = [];
  for (const p of [...products].sort((a, b) => a.id - b.id)) {
    const recipe = (p.recipe || []).map(r => [
      r.warehouseItemId, r.ingredientName, r.itemName, r.quantity, r.quantityUnit,
      r.unit, r.storageQuantity, r.conversionNote, r.unlinked,
    ]);
    const id = JSON.stringify([key(section(p), p.category, p.name), p.price, p.cost,
      p.costMode, p.isExtra, p.hidden, recipe]);
    if (seen.has(id)) toDelete.push(p);
    else {
      occupied.add(p.categoryId);
      seen.add(id);
    }
  }
  // Keep the oldest folder even when all copies are empty.
  const kept = new Set();
  const foldersToDelete = [];
  const ordered = [...folders].sort((a, b) => Number(occupied.has(b.id)) - Number(occupied.has(a.id)) || a.id - b.id);
  for (const folder of ordered) {
    const id = key(section(folder), folder.name);
    if (kept.has(id) && !occupied.has(folder.id)) foldersToDelete.push(folder);
    kept.add(id);
  }
  return { toDelete, foldersToDelete };
}

export function menuDraft(parsed, defaultType) {
  const rows = [];
  for (const folder of parsed.categories || []) {
    for (const dish of folder.dishes || []) {
      rows.push({
        id: rows.length, selected: true, type: folder.type || defaultType, category: folder.name,
        name: dish.name, priceText: dish.price == null ? '' : String(dish.price).replace('.', ','),
        cost: dish.cost, recipe: dish.recipe || [], warnings: dish.warnings || [],
      });
    }
  }
  if (!rows.length) throw new Error('В файле нет товаров для импорта.');
  if (rows.length > 10000) throw new Error('Разделите файл на части до 10 000 товаров.');
  return rows;
}

// The server is authoritative and rechecks every key inside the transaction.
export function previewMenu(rows, products, options) {
  const known = new Map();
  for (const product of products) {
    const id = key(product.typeName || product.type, product.category, product.name);
    known.set(id, known.has(id) ? null : product);
  }
  const occurrences = new Map();
  const identity = r => key(r.type, r.category, r.name);
  for (const row of rows) {
    if (row.selected) occurrences.set(identity(row), (occurrences.get(identity(row)) || 0) + 1);
  }
  const folders = new Map();
  const stats = { selected: 0, added: 0, updated: 0, skipped: 0, hidden: 0, invalid: 0, review: 0, recipes: 0 };
  const list = rows.map(row => {
    const id = identity(row);
    const existing = known.get(id);
    const priceText = row.priceText.trim().replace(',', '.');
    const price = Number(priceText);
    let issue = '';
    if (!clean(row.name) || !clean(row.category) || !clean(row.type)) issue = 'Заполните название, раздел и папку.';
    else if (priceText && (!/^\d+(?:\.\d{1,2})?$/.test(priceText) || !Number.isFinite(price))) issue = 'Введите цену с точностью до копеек.';
    else if (row.selected && occurrences.get(id) > 1) issue = 'Повтор в файле. Уточните объём в названии или снимите лишнюю строку.';
    const add = existing === undefined;
    const changePrice = existing && options.updatePrices && price > 0 && price !== existing.price;
    const fill = existing && options.fillRecipes && !existing.recipe?.length && row.recipe.length > 0;
    const action = add ? 'added' : (changePrice || fill) ? 'updated' : 'skipped';
    const hidden = add && !price;
    const review = Boolean(issue || hidden || row.warnings.length || existing === null);
    if (row.selected) {
      stats.selected++;
      if (issue) stats.invalid++;
      if (review) stats.review++;
      if (!issue) {
        stats[action]++;
        if (hidden) stats.hidden++;
        if ((add || fill) && row.recipe.length) stats.recipes++;
        const folderKey = key(row.type, row.category);
        if (!folders.has(folderKey)) folders.set(folderKey, { type: clean(row.type), name: clean(row.category), dishes: [] });
        folders.get(folderKey).dishes.push({ name: clean(row.name), price, cost: row.cost, recipe: row.recipe });
      }
    }
    return { ...row, existing, changePrice, fill, action, hidden, issue, review };
  });
  return { list, stats, categories: [...folders.values()] };
}
