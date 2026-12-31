import { useId, useMemo, useRef, useState } from "react";
import { ChevronDown, Lightbulb, Plus, Store, X } from "lucide-react";
import { matchSuggestedIngredient, useMenuSuggestion } from "../hooks/useIngredientSuggest";
import { asArray, formatMoney, prettyName } from "../utils/format";
import { ingredientRow, prepareProduct, productDraft, recipeEstimate } from "../utils/productDraft";
import Modal from "./Modal";
import Select from "./Select";
import MenuGroupDialog from "./MenuGroupDialog";
import ProductRecipe from "./ProductRecipe";
import "./ProductEditor.css";

function SaleOptions({ id, form, update }) {
  const [open, setOpen] = useState(false);
  return <section className="product-disclosure">
    <button className="product-summary" type="button" aria-expanded={open} aria-controls={id + "sale"} onClick={e => {
      const section = e.currentTarget.parentElement;
      setOpen(!open);
      if (!open) requestAnimationFrame(() => section.scrollIntoView({ block: "nearest" }));
    }}>
      <Store size={20}/>
      <span>Продажа<small>{form.hidden ? "Скрыт в кассе" : "Доступен в кассе"} · {form.isExtra ? "Дополнительный товар" : "Основной товар"}</small></span>
      <ChevronDown size={17}/>
    </button>
    <div hidden={!open} id={id + "sale"}>
      <button type="button" className="product-switch" role="switch" aria-checked={!form.hidden} onClick={() => update({ hidden: !form.hidden })}>
        <span>Показывать в кассе<small>Скрытый товар останется в каталоге и отчётах.</small></span>
      </button>
      <button type="button" className="product-switch" role="switch" aria-checked={form.isExtra} onClick={() => update({ isExtra: !form.isExtra })}>
        <span>Дополнительный товар<small>Выручка от добавок и упаковки учитывается отдельно.</small></span>
      </button>
    </div>
  </section>;
}

function Suggestion({ data, onApply, onClose, replace }) {
  return <div className="product-suggestion">
    <button type="button" aria-label="Скрыть подсказку" onClick={onClose}><X size={16}/></button>
    <details open>
      <summary>Подсказка · {data.displayName}</summary>
      {data.description && <p>{data.description}</p>}
      <p>Цена {formatMoney(data.typicalPrice)} ₽ · Себестоимость ≈ {formatMoney(data.estimatedCost)} ₽</p>
      <p>{asArray(data.ingredients).map(row => [row.name, row.quantity, row.unit].join(" ")).join(", ")}</p>
      {data.tip && <p>{data.tip}</p>}
      <button type="button" onClick={onApply}>{replace && data.ingredients?.length ? "Применить и заменить состав" : "Применить подсказку"}</button>
    </details>
  </div>;
}

export default function ProductEditor({
  context, mode = "create", product, types, folders, warehouseItems,
  initialTypeId, initialCategoryId, onGroupAdded, onClose, onSave,
}) {
  const id = useId();
  const editing = mode === "edit";
  const [form, setForm] = useState(() => productDraft(product, mode, initialCategoryId));
  const [group, setGroup] = useState(false);
  const [expanded, setExpanded] = useState(!!form.recipe.length);
  const [issue, setIssue] = useState(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const rowKey = useRef(form.recipe.length);
  const nextKey = () => rowKey.current++;
  const suggestion = useMenuSuggestion(editing ? "" : form.name);
  const aiSuggestion = suggestion.data;
  const stock = useMemo(() => new Map(asArray(warehouseItems).map(item => [String(item.id), item])), [warehouseItems]);
  const estimate = recipeEstimate(form.recipe, stock);
  const auto = form.costMode === "auto" && estimate.count > 0;
  const categoryRequired = !form.isExtra && (!editing || Number(product.categoryId || product.category_id) > 0);
  const sections = new Map(asArray(types).map(type => [String(type.id), prettyName(type.name)]));
  const selected = asArray(folders).find(folder => String(folder.id) === form.categoryId);
  const preferred = selected?.typeId || product?.typeId || initialTypeId;
  const categories = asArray(folders).map(folder => {
    const parent = sections.get(String(folder.typeId)) || prettyName(folder.typeName || folder.type);
    return { ...folder, label: [parent, prettyName(folder.name)].filter(Boolean).join(" · ") };
  });
  if (preferred) categories.sort((a, b) => Number(String(b.typeId) === String(preferred)) - Number(String(a.typeId) === String(preferred)));
  const update = patch => {
    setIssue(null);
    setForm(prev => ({ ...prev, ...patch }));
  };
  const applySuggestion = () => {
    const recipe = asArray(aiSuggestion.ingredients).map(row => ingredientRow({
      ...row, warehouseItemId: matchSuggestedIngredient(row, asArray(warehouseItems))?.id,
    }, nextKey()));
    update({
      name: aiSuggestion.displayName || form.name,
      price: form.price || String(aiSuggestion.typicalPrice || ""),
      cost: form.cost || String(aiSuggestion.estimatedCost || ""),
      ...(recipe.length && { recipe }),
    });
    if (recipe.length) setExpanded(true);
    suggestion.dismiss();
  };

  const submit = async event => {
    event.preventDefault();
    if (saving.current || group) return;
    const result = form.categoryId && !selected
      ? { field: "category", error: "Категория больше недоступна. Выберите другую." }
      : prepareProduct(form, stock, { editing, categoryRequired });
    if (result.error) {
      setIssue(result);
      if (/^(ingredient|quantity)-/.test(result.field)) setExpanded(true);
      requestAnimationFrame(() => {
        const input = document.getElementById(id + result.field);
        input?.focus({ preventScroll: true });
        input?.scrollIntoView({ block: "nearest" });
      });
      return;
    }
    saving.current = true;
    setIssue(null);
    setBusy(true);
    try {
      await onSave(result.payload);
    } catch (e) {
      setIssue({ error: e?.message || "Не удалось сохранить товар. Попробуйте ещё раз." });
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const title = editing ? "Редактировать товар" : mode === "duplicate" ? "Копия товара" : "Новый товар";
  return <>
    <Modal title={title} wide legacyLight={false} onClose={busy ? undefined : onClose}
      footer={<>
        {issue && <p className="product-error" role="alert">{issue.error}</p>}
        <div className="product-actions">
          <button type="button" onClick={onClose} disabled={busy}>Отмена</button>
          <button type="submit" form={id} disabled={busy}>{busy ? "Сохраняю…" : editing ? "Сохранить" : "Создать товар"}</button>
        </div>
      </>}>
      <form id={id} onSubmit={submit}>
        <fieldset className="product-form" disabled={busy}>
          <div>
            <div className="product-caption">
              <label htmlFor={id + "name"}>Название товара</label>
              {!editing && !aiSuggestion && <button type="button" className="product-advisor"
                disabled={!suggestion.ask || suggestion.loading} onClick={suggestion.ask}
                title="Введите название от трёх символов, чтобы подобрать состав и цены">
                <Lightbulb size={15}/>{suggestion.loading ? "Подбираю…" : "Состав с ИИ"}
              </button>}
            </div>
            <input id={id + "name"} className="product-input" value={form.name} data-initial-focus autoComplete="off"
              aria-invalid={issue?.field === "name"} placeholder="Например, капучино" onChange={e => {
                suggestion.dismiss();
                update({ name: e.target.value });
              }}/>
            {suggestion.error && <p className="recipe-cost" role="status">{suggestion.error}</p>}
            {aiSuggestion && <Suggestion data={aiSuggestion} replace={!!form.recipe.length} onApply={applySuggestion} onClose={suggestion.dismiss}/>}
          </div>
          <div>
            <div className="product-caption">
              <label htmlFor={id + "category"}>Категория</label>
              {onGroupAdded && <button type="button" onClick={() => setGroup(true)}><Plus size={15}/>Новая категория</button>}
            </div>
            <Select id={id + "category"} className="product-input" value={form.categoryId} aria-label="Категория товара"
              aria-invalid={issue?.field === "category"} onChange={e => update({ categoryId: e.target.value })}>
              <option value="">{categoryRequired ? "Выберите категорию" : "Без категории"}</option>
              {form.categoryId && !selected && <option value={form.categoryId}>Категория недоступна</option>}
              {categories.map(folder => <option key={folder.id} value={folder.id}>{folder.label}</option>)}
            </Select>
          </div>
          <div className="product-prices">
            <label className="product-field">Цена продажи
              <span><input id={id + "price"} className="product-input" inputMode="decimal" placeholder="0" value={form.price}
                onChange={e => update({ price: e.target.value })} aria-invalid={issue?.field === "price"}/></span>
            </label>
            <label className="product-field">Себестоимость
              <span><input id={id + "cost"} className="product-input" inputMode="decimal" readOnly={auto}
                title={auto ? "Рассчитано по составу" : undefined}
                placeholder={auto ? "По составу" : "0"} aria-invalid={issue?.field === "cost"}
                value={auto ? (estimate.total === null ? "" : formatMoney(estimate.total)) : form.cost}
                onChange={e => update({ cost: e.target.value })}/></span>
            </label>
          </div>
          {editing && estimate.count > 0 && <div className="product-mode" role="group" aria-label="Расчёт себестоимости">
            <button type="button" aria-pressed={auto} onClick={() => update({ costMode: "auto" })}>По составу</button>
            <button type="button" aria-pressed={!auto} onClick={() => update({ costMode: "manual" })}>Вручную</button>
          </div>}
          {editing && !auto && estimate.count > 0 && <p className="recipe-cost">В каталоге себестоимость товара с рецептом пересчитывается по составу.</p>}
          <div>
            <ProductRecipe id={id} rows={form.recipe} stock={stock} available={asArray(warehouseItems)}
              estimate={estimate} field={issue?.field} expanded={expanded}
              setExpanded={setExpanded} nextKey={nextKey} onChange={recipe => update({ recipe })}/>
            {context !== "pos" && <SaleOptions id={id} form={form} update={update}/>}
          </div>
        </fieldset>
      </form>
    </Modal>
    {group && <MenuGroupDialog kind="folder" types={asArray(types)} initialTypeId={preferred}
      onClose={() => setGroup(false)} onGroupAdded={onGroupAdded}
      onComplete={folder => { update({ categoryId: String(folder.id) }); setGroup(false); }}/>}
  </>;
}
