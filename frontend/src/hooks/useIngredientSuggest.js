import { useMemo, useRef, useState } from "react";
import { getSession, post, workspaceAccountId } from "../api.js";

const clean = value => String(value ?? "").trim().replace(/\s+/g, " ");
const norm = value => clean(value).toLowerCase();
const EMPTY = [];
const active = w => w?.id && !w.deleted && !w.hidden;

// Старый сервер мог прислать только имя. Связываем однозначные совпадения,
// чтобы, например, «молоко» не стало «молоком кокосовым».
export function matchSuggestedIngredient(ingredient, items) {
  const name = norm(ingredient.name);
  const unit = { "г": "g", "мл": "ml", "шт": "pcs" }[ingredient.unit];
  if (!name || !unit) return null;
  const matches = items.filter((w) => active(w) && norm(w.name) === name && w.unit === unit &&
    (ingredient.warehouseId == null || String(w.id) === String(ingredient.warehouseId)));
  return matches.length === 1 ? matches[0] : null;
}

// Набор текста, вставка, изменение состава и повторный фокус бесплатны.
// Запрос запускается только кнопкой. Кэш и проверка прав находятся на сервере.
function useSuggestion(path, field, query, enabled) {
  const [result, setResult] = useState(null);
  const pending = useRef(null);
  const point = enabled ? workspaceAccountId() : null;
  const session = enabled ? getSession() : null;
  const user = session?.userId || session?.id;
  const key = enabled ? JSON.stringify([point, user, norm(query)]) : null;
  const current = result?.key === key ? result : null;
  const dismiss = () => {
    pending.current = null;
    setResult(null);
  };
  const ask = async () => {
    if (!enabled || pending.current?.key === key || point !== workspaceAccountId()) return;
    const request = { key, loading: true };
    pending.current = request;
    setResult(request);
    try {
      const data = await post(path, { [field]: query }, { dataAccountId: point });
      if (pending.current === request) setResult({ key, data });
    } catch (error) {
      if (pending.current === request) setResult({ key, error: error.message || "Не удалось получить подсказку." });
    } finally {
      if (pending.current === request) pending.current = null;
    }
  };
  return { ...current, ask: enabled ? ask : null, dismiss };
}

export function localIngredientSuggestions(query, stock, minLen) {
  if (query.length < minLen || query.length > 100) return [];
  const key = query.replaceAll("ё", "е");
  const direct = [], partial = [];
  for (const w of stock) {
    if (!active(w)) continue;
    const name = norm(w.name).replaceAll("ё", "е");
    if (name === key) direct.push(w);
    else if (partial.length < 4 && name.includes(key)) partial.push(w);
    if (direct.length >= 4) break;
  }
  return direct.concat(partial).slice(0, 4)
    .map(w => ({ name: w.name, warehouseId: w.id, hint: "есть на складе" }));
}

export function useIngredientSuggest(text, warehouseItems, { minLen = 2 } = {}) {
  const query = norm(text);
  const stock = Array.isArray(warehouseItems) ? warehouseItems : EMPTY;
  const local = useMemo(() => localIngredientSuggestions(query, stock, minLen), [stock, minLen, query]);
  const remote = !local.length && query.length >= Math.max(4, minLen) && query.length <= 100 && /\p{L}/u.test(query);
  const { ask, loading, data, error } = useSuggestion("/ai/ingredient/suggest", "text", query, remote);
  if (!remote) return { suggestions: local };
  const suggestions = (Array.isArray(data?.suggestions) ? data.suggestions : []).filter(s =>
    typeof s?.name === "string" && norm(s.name) &&
    (s.warehouseId == null ? norm(s.name) !== query : stock.some(w =>
      active(w) && String(w.id) === String(s.warehouseId) && norm(w.name) === norm(s.name)))
  ).slice(0, 4);
  return {
    suggestions, loading, ask: data && !data.retry ? null : ask,
    message: error || data?.message || (data && !suggestions.length ? "Других вариантов нет." : ""),
  };
}

export function useMenuSuggestion(name) {
  const query = clean(name);
  const enabled = query.length >= 3 && query.length <= 200 && /\p{L}/u.test(query);
  const { ask, loading, data, error, dismiss } = useSuggestion("/ai/menu/suggest", "name", query, enabled);
  return {
    ask, loading, dismiss, data: data?.displayName ? data : null,
    error: error || (data && !data.displayName ? "Не удалось подобрать состав." : ""),
  };
}
