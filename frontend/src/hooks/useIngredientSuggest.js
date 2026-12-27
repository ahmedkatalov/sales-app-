import { useEffect, useMemo, useState } from "react";
import { getCurrentWorkspace, getSession, post } from "../api";

const TTL = 5 * 60 * 1000;
const cache = new Map();
let inventory = "";
const norm = (value) => String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const active = (w) => w?.id && !w.deleted && !w.hidden;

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

export function useIngredientSuggest(text, warehouseItems, { minLen = 2, debounce = 750 } = {}) {
  const [result, setResult] = useState(null);
  const query = norm(text);
  const local = useMemo(() => {
    if (query.length < minLen || query.length > 100) return [];
    return (Array.isArray(warehouseItems) ? warehouseItems : [])
      .filter(w => active(w) && norm(w.name).includes(query)).slice(0, 4)
      .map(w => ({ name: w.name, warehouseId: w.id, hint: "есть на складе" }));
  }, [warehouseItems, minLen, query]);
  const remote = !local.length && query.length >= Math.max(4, minLen) && query.length <= 100 && /\p{L}/u.test(query);
  const session = remote ? getSession() : null;
  const point = remote ? getCurrentWorkspace()?.dataAccountId || session?.dataAccountId || session?.accountId : null;
  const user = session?.userId || session?.id;
  // Один снимок на весь кэш. Переименование в середине списка также сбрасывает подсказки.
  const signature = useMemo(() => remote ? JSON.stringify([user, point,
    (Array.isArray(warehouseItems) ? warehouseItems : []).filter(active).map(w => [w.id, w.name, w.unit]),
  ]) : "", [warehouseItems, user, point, remote]);

  useEffect(() => {
    if (!remote) return;
    if (inventory !== signature) {
      cache.clear();
      inventory = signature;
    }
    const hit = cache.get(query);
    if (hit && Date.now() < hit.expires) {
      const id = setTimeout(() => setResult({ signature, query, loading: false, suggestions: hit.suggestions }), 0);
      return () => clearTimeout(id);
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      const current = cache.get(query);
      if (current && inventory === signature && Date.now() < current.expires) {
        setResult({ signature, query, loading: false, suggestions: current.suggestions });
        return;
      }
      setResult({ signature, query, loading: true, suggestions: [] });
      let list = [];
      try {
        const response = await post("/ai/ingredient/suggest", { text: query }, { dataAccountId: point });
        if (cancelled) return;
        const stock = JSON.parse(signature)[2];
        list = (Array.isArray(response?.suggestions) ? response.suggestions : []).filter(s =>
          typeof s?.name === "string" && norm(s.name) &&
          (s.warehouseId == null || stock.some(([id, name]) =>
            String(id) === String(s.warehouseId) && norm(name) === norm(s.name)))
        ).slice(0, 4);
        if (inventory === signature) {
          cache.set(query, { suggestions: list, expires: Date.now() + TTL });
          if (cache.size > 200) cache.delete(cache.keys().next().value);
        }
      } catch {
        // Локальные совпадения доступны и при недоступном провайдере.
      }
      if (!cancelled) setResult({ signature, query, loading: false, suggestions: list });
    }, debounce);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, signature, remote, point, debounce]);

  if (!remote) return { suggestions: local, loading: false };
  if (result?.signature === signature && result.query === query) return result;
  return { suggestions: [], loading: false };
}

// Запускаем подбор только после редактирования названия. Подстановка готового
// рецепта, копирование и закрытие формы не должны создавать новые запросы.
export function useMenuSuggestion(open) {
  const [name, setSuggestionName] = useState("");
  const [result, setResult] = useState(null);
  const point = getCurrentWorkspace()?.dataAccountId || getSession()?.dataAccountId;
  const query = open ? name.trim() : "";

  useEffect(() => {
    if (query.length < 3 || query.length > 200) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      setResult({ query, point, loading: true });
      try {
        const data = await post("/ai/menu/suggest", { name: query }, { dataAccountId: point });
        if (!cancelled) setResult({ query, point, data: data?.displayName ? data : null });
      } catch {
        if (!cancelled) setResult(null);
      }
    }, 1000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, point]);

  const current = result?.query === query && result.point === point ? result : null;
  return { aiSuggestion: current?.data, aiSuggestionLoading: !!current?.loading, setSuggestionName };
}
