import { useState } from "react";
import { ChevronDown, ClipboardList, Package, Pencil, Trash2 } from "lucide-react";
import Select from "./Select";
import { useIngredientSuggest } from "../hooks/useIngredientSuggest";
import { formatMoney, prettyName } from "../utils/format";
import { unitLabel } from "../utils/menu";
import { ingredientRow, recipeUnits } from "../utils/productDraft";

function ManualIngredient({ row, id, stock, advisor, onChange, onPick, invalid }) {
  const [active, setActive] = useState(false);
  const query = active ? row.ingredientName.trim() : "";
  const { suggestions, loading } = useIngredientSuggest(advisor ? query : "", stock);
  const local = query && (!advisor || query.length < 2)
    ? stock.filter(item => !item.hidden && item.name.toLowerCase().includes(query.toLowerCase()))
      .slice(0, 4).map(item => ({ name: item.name, warehouseId: item.id }))
    : suggestions;

  return <div onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setActive(false); }}>
    <input id={id} className="product-input" value={row.ingredientName} placeholder="Название ингредиента"
      autoComplete="off" aria-invalid={invalid} onFocus={() => setActive(true)}
      onChange={e => { setActive(true); onChange({ ingredientName: e.target.value }); }}/>
    {active && (loading || !!local.length) && <div className="recipe-suggestions">
      {loading && <span>Ищу ингредиенты…</span>}
      {local.map(option => <button key={option.warehouseId || option.name} type="button"
        onMouseDown={e => e.preventDefault()}
        onClick={() => {
          setActive(false);
          if (option.warehouseId) onPick(String(option.warehouseId));
          else onChange({ ingredientName: option.name });
        }}>
        {option.warehouseId && <Package size={15}/>} {option.name}
        <small>{option.warehouseId ? "Со склада" : option.hint}</small>
      </button>)}
    </div>}
  </div>;
}

function Ingredient({ id, row, stock, available, advisor, cost, showCost, field, onChange, onRemove }) {
  const manual = row.mode === "manual";
  const item = stock.get(row.warehouseItemId);
  const ingredient = "ingredient-" + row.key;
  const quantity = "quantity-" + row.key;
  const pick = value => {
    const next = stock.get(value);
    onChange({
      mode: value === "manual" ? "manual" : "warehouse",
      warehouseItemId: next ? value : "",
      ingredientName: next?.name || (value === "manual" ? row.ingredientName : ""),
      quantityUnit: next?.unit || row.quantityUnit,
    });
  };
  return <div className="recipe-entry">
    <div className="recipe-item">
      <div className="product-caption">
        <label htmlFor={id + ingredient}>{manual ? "Ингредиент" : "Сырьё со склада"}</label>
        {manual && <button type="button" onClick={() => pick("")}>Со склада</button>}
      </div>
      {manual
        ? <ManualIngredient id={id + ingredient} row={row} stock={available} advisor={advisor}
            onChange={onChange} onPick={pick} invalid={field === ingredient} />
        : <Select id={id + ingredient} value={row.warehouseItemId} onChange={e => pick(e.target.value)}
            aria-invalid={field === ingredient} className="product-input">
            <option value="">Выберите сырьё</option>
            <option value="manual">Ввести вручную</option>
            {!item && row.warehouseItemId && <option value={row.warehouseItemId}>{row.ingredientName || "Сырьё недоступно"}</option>}
            {available.map(w => <option key={w.id} value={w.id}>{prettyName(w.name)} · {formatMoney(w.quantity)} {unitLabel(w.unit)}</option>)}
          </Select>}
    </div>
    <div className="recipe-amount">
      <label className="product-field">Количество
        <input id={id + quantity} className="product-input" inputMode="decimal" placeholder="0" value={row.quantity}
          aria-invalid={field === quantity} onChange={e => onChange({ quantity: e.target.value })}/>
      </label>
      <div className="product-field">
        <label htmlFor={id + "unit-" + row.key}>Ед.</label>
        <Select id={id + "unit-" + row.key} aria-label="Единица измерения" className="product-input"
          value={row.quantityUnit} onChange={e => onChange({ quantityUnit: e.target.value })}>
          {recipeUnits(item?.unit, row.quantityUnit).map(unit => <option key={unit} value={unit}>{unitLabel(unit)}</option>)}
        </Select>
      </div>
    </div>
    <button className="recipe-remove" type="button" onClick={onRemove}
      aria-label={"Удалить ингредиент " + (item?.name || row.ingredientName)}><Trash2 size={17}/></button>
    {row.quantity && (row.ingredientName || item) && (showCost || cost === null) && <small className="recipe-cost">
      {cost !== null ? formatMoney(cost) + " ₽ за порцию" : item ? "Проверьте цену и размер упаковки на складе" : "Стоимость уточнится при привязке к складу"}
    </small>}
  </div>;
}

export default function ProductRecipe({ id, rows, stock, available, estimate, advisor, field, expanded, setExpanded, onChange, nextKey }) {
  const add = mode => {
    const key = nextKey();
    onChange([...rows, { ...ingredientRow({}, key), mode }]);
    requestAnimationFrame(() => {
      const field = document.getElementById(id + "ingredient-" + key);
      field?.closest(".recipe-entry")?.scrollIntoView({ block: "nearest" });
      field?.focus({ preventScroll: true });
    });
  };
  return <section className="product-disclosure">
    <button type="button" className="product-summary" aria-expanded={expanded} aria-controls={id + "recipe"} onClick={e => {
      const section = e.currentTarget.parentElement;
      setExpanded(!expanded);
      if (!expanded) requestAnimationFrame(() => section.scrollIntoView({ block: "nearest" }));
    }}>
      <ClipboardList size={20}/>
      <span>Состав<small>{expanded
        ? "Количество на одну порцию"
        : estimate.count ? (estimate.total === null ? "Стоимость уточняется" : formatMoney(estimate.total) + " ₽ за порцию")
        : "Без списания со склада"}</small></span>
      {!rows.length && !expanded && <strong>Добавить</strong>}
      <ChevronDown size={17}/>
    </button>
    <div id={id + "recipe"} hidden={!expanded}>
      {expanded && rows.map((row, i) => <Ingredient key={row.key} id={id} row={row} stock={stock} available={available}
        field={field} advisor={advisor} cost={estimate.costs[i]} showCost={estimate.count > 1}
        onChange={patch => onChange(rows.map(r => r === row ? { ...row, ...patch } : r))}
        onRemove={() => onChange(rows.filter(r => r !== row))}/>)}
      <div className="recipe-add">
        <button type="button" onClick={() => add("warehouse")}><Package size={16}/>Со склада</button>
        <button type="button" onClick={() => add("manual")}><Pencil size={15}/>Вручную</button>
      </div>
    </div>
  </section>;
}
