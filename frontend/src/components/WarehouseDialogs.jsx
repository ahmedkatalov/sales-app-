import Select from "./Select";
import { useEffect, useId, useState } from "react";
import { AlertTriangle, Check, ChevronDown, History, Loader2 } from "lucide-react";
import { get } from "../api";
import Modal from "./Modal";
import { useIngredientSuggest } from "../hooks/useIngredientSuggest";
import { formatMoney, num } from "../utils/format";
import { CONTAINER_UNITS, unitLabel } from "../utils/menu";
import { computeWarehousePurchase, STOCK_EPSILON, warehouseDate, warehouseNumber, warehouseQuantity as qty, warehouseUnitPrice } from "../utils/warehouse";

export function WarehouseError({ children }) {
  return children ? <div className="wh-error" role="alert"><AlertTriangle size={17} /><span>{children}</span></div> : null;
}

function WarehouseDialog({ title, section, wide, busy, error, onClose, onSubmit, submitLabel, invalid, danger, onBack, backLabel = "Отмена", children }) {
  const formId = useId();
  const footer = onSubmit && <div className="wh-form-footer">
    <WarehouseError>{error}</WarehouseError>
    <div className="wh-form-actions">
      <button type="button" className="wh-button" disabled={busy} onClick={onBack || onClose}>{backLabel}</button>
      <button type="submit" form={formId} className={danger ? "wh-button wh-danger" : "wh-primary"} disabled={busy || invalid}>
        {busy ? <><Loader2 size={16} className="animate-spin" />Сохраняем…</> : submitLabel}
      </button>
    </div>
  </div>;
  return <Modal title={title} section={section} wide={wide} legacyLight={false} onClose={() => { if (!busy) onClose(); }} footer={footer}>
    {onSubmit ? (
      <form id={formId} onSubmit={onSubmit}>
        <fieldset className="wh-dialog-fields" disabled={busy}>{children}</fieldset>
      </form>
    ) : (
      <>
        <div className="wh-modal-message"><WarehouseError>{error}</WarehouseError></div>
        <fieldset disabled={busy}>{children}</fieldset>
      </>
    )}
  </Modal>;
}

function NoteField({ value, onChange, placeholder }) {
  return <details className="wh-additional-fields">
    <summary>Комментарий{value.trim() ? " добавлен" : ""}<ChevronDown size={16} aria-hidden="true" /></summary>
    <textarea aria-label="Комментарий" rows={2} placeholder={placeholder} value={value} onChange={event => onChange(event.target.value)} />
  </details>;
}

const units = [["g", "Граммы"], ["kg", "Килограммы"], ["ml", "Миллилитры"], ["l", "Литры"], ["pcs", "Штуки"], ["pack", "Упаковки"], ["box", "Коробки"], ["bottle", "Бутылки"]];

export function WarehousePurchaseDialog({ item, items, workspaceName, busy, error, onCheck, onSave, onClose }) {
  const [form, setForm] = useState(() => ({ name: item?.name || "", quantity: "", price: "", minimum: String(item?.minimum ?? ""), purchaseUnit: item?.unit || "g", unit: item?.unit || "g", unitsPerPackage: "1", basePerUnit: String(item?.packagingQuantity ?? item?.packaging_quantity ?? 1), supplier: item?.supplier || "", expiryDate: "", note: "" }));
  const [allowZero, setAllowZero] = useState(false);
  const [duplicates, setDuplicates] = useState(null);
  const [localError, setLocalError] = useState("");
  const computed = computeWarehousePurchase(form);
  const { suggestions, ask, loading: suggesting, message } = useIngredientSuggest(!item && !duplicates ? form.name : "", items, { minLen: 3 });
  const availableUnits = item ? units.filter(([unit]) => CONTAINER_UNITS.includes(unit) || unit === item.unit || item.unit === "g" && unit === "kg" || item.unit === "ml" && unit === "l") : units;
  const change = (key, value) => { setLocalError(""); setForm((old) => ({ ...old, [key]: value })); };
  const payload = (target = item || items.find((entry) => entry.unit === computed.unit && entry.name.trim().toLowerCase() === form.name.trim().toLowerCase())) => ({
    name: form.name.trim().replace(/\s+/g, " "), quantity: computed.quantity, unit: computed.unit, price: computed.price,
    minQuantity: computed.minimum, min_quantity: computed.minimum, supplier: form.supplier.trim(), expiryDate: form.expiryDate,
    expiry_date: form.expiryDate,
    note: [form.note.trim(), computed.packaged ? `Пересчёт закупки: ${form.quantity} ${unitLabel(form.purchaseUnit)} × ${form.unitsPerPackage} шт × ${form.basePerUnit} ${unitLabel(computed.unit)}` : computed.multiplier === 1000 ? `Пересчёт закупки: ${form.quantity} ${unitLabel(form.purchaseUnit)} × 1000` : ""].filter(Boolean).join(" · "),
    controlMode: target?.controlMode || target?.control_mode || (["g", "ml"].includes(computed.unit) ? "approximate" : "piece"),
    lossPercent: num(target?.lossPercent ?? target?.loss_percent ?? (computed.unit === "ml" ? 5 : computed.unit === "g" ? 3 : 0)),
    inventoryMethod: target?.inventoryMethod || target?.inventory_method || (["g", "ml"].includes(computed.unit) ? "average" : "fifo"),
    packagingQuantity: computed.packaged ? warehouseNumber(form.basePerUnit) : num(target?.packagingQuantity ?? target?.packaging_quantity ?? 1),
  });
  const submit = async (event) => {
    event.preventDefault();
    if (busy) return;
    if (computed.error) { setLocalError(computed.error); return; }
    if (!computed.price && !allowZero) { setLocalError("Подтвердите закупку без стоимости или укажите цену"); return; }
    if (item) { onSave(payload(), item.id); return; }
    const list = await onCheck(payload());
    if (list === null) return;
    if (list.length) setDuplicates(list);
    else onSave(payload());
  };
  if (duplicates) return (
    <WarehouseDialog title="Похожие позиции" section={workspaceName} wide busy={busy} error={error}
      onClose={onClose} onBack={() => setDuplicates(null)} backLabel="К форме" submitLabel="Оставить название"
      onSubmit={event => { event.preventDefault(); if (!busy) onSave(payload()); }}>
      <div className="wh-duplicates">
        <p>Поступление «{form.name}» · {qty(computed.quantity)} {unitLabel(computed.unit)}. Можно пополнить одну из позиций ниже или оставить введённое название.</p>
        {duplicates.map(candidate => <article key={candidate.id}>
          <div>
            <strong>{candidate.name}</strong>
            <p>{qty(candidate.quantity)} {unitLabel(candidate.unit)} на складе{candidate.unit !== computed.unit && " · другая единица хранения"}</p>
          </div>
          <button type="button" className="wh-primary" disabled={busy || candidate.unit !== computed.unit} onClick={() => onSave(payload(candidate), candidate.id)}>Пополнить</button>
        </article>)}
        <p>При совпадении названия и единицы хранения остаток пополнится автоматически.</p>
      </div>
    </WarehouseDialog>
  );

  const matches = suggestions.filter(entry => entry.name?.trim().toLowerCase() !== form.name.trim().toLowerCase()).slice(0, 3);
  const hasAmount = Number.isFinite(computed.quantity) && computed.quantity > 0;
  const hasCost = hasAmount && (computed.price > 0 || allowZero) && Number.isFinite(computed.unitCost);
  const stockUnit = unitLabel(computed.unit);
  const changeUnit = (purchaseUnit) => {
    setLocalError("");
    setForm(old => ({
      ...old, purchaseUnit,
      unit: item?.unit || (purchaseUnit === "kg" ? "g" : purchaseUnit === "l" ? "ml" : ["g", "ml", "pcs"].includes(purchaseUnit) ? purchaseUnit : old.unit),
    }));
  };

  return (
    <WarehouseDialog title={item ? "Пополнение запаса" : "Новая закупка"} section={workspaceName} wide busy={busy}
      error={error || localError || (form.name.trim() && form.quantity.trim() ? computed.error : "")}
      onClose={onClose} onSubmit={submit} submitLabel="Сохранить закупку" invalid={!!computed.error || computed.price === 0 && !allowZero}>
      <div className="wh-purchase-layout">
        <div className="wh-purchase-inputs">
          {item ? <div className="wh-item-summary">
            <strong>{item.name}</strong>
            <span>На складе {qty(item.quantity)} {unitLabel(item.unit)}</span>
          </div> : <div>
            <label className="wh-field">
              <span className="wh-required">Сырьё</span>
              <input value={form.name} onChange={event => change("name", event.target.value)} placeholder="Например, молоко 3,2%" data-initial-focus required />
            </label>
            {(ask || message || matches.length > 0) && <div className="wh-name-suggestions">
              {ask && <button type="button" onClick={ask} disabled={suggesting}>
                {suggesting ? "Ищем варианты…" : "Уточнить с ИИ"}
              </button>}
              {message && <span role="status">{message}</span>}
              {matches.map(entry => <button key={entry.warehouseId || entry.name} type="button" onClick={() => change("name", entry.name)}>
                {entry.name}{entry.warehouseId ? " · на складе" : ""}
              </button>)}
            </div>}
          </div>}

          <div className="wh-field-grid wh-purchase-quantity">
            <label className="wh-field">
              <span className="wh-required">Количество</span>
              <input value={form.quantity} onChange={event => change("quantity", event.target.value)} inputMode="decimal" placeholder="0" data-initial-focus={item ? true : undefined} required />
            </label>
            <label className="wh-field">Единица закупки
              <Select value={form.purchaseUnit} onChange={event => changeUnit(event.target.value)}>
                {availableUnits.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </Select>
            </label>
          </div>

          {computed.packaged && <div className="wh-packaging-fields">
            {!item && <label className="wh-field">В чём вести учёт
              <Select value={form.unit} onChange={event => change("unit", event.target.value)}>
                <option value="g">Граммы</option>
                <option value="ml">Миллилитры</option>
                <option value="pcs">Штуки</option>
              </Select>
            </label>}
            <div className="wh-field-grid">
              <label className="wh-field">
                <span className="wh-required">Штук в упаковке</span>
                <input inputMode="decimal" required value={form.unitsPerPackage} onChange={event => change("unitsPerPackage", event.target.value)} />
              </label>
              <label className="wh-field">
                <span className="wh-required">В 1 шт., {stockUnit}</span>
                <input inputMode="decimal" required value={form.basePerUnit} onChange={event => change("basePerUnit", event.target.value)} />
              </label>
            </div>
          </div>}

          <div>
            <label className="wh-field">
              <span className={allowZero ? "" : "wh-required"}>Сумма за всю партию, ₽</span>
              <input value={form.price} onChange={event => { change("price", event.target.value); setAllowZero(false); }} inputMode="decimal" placeholder="0,00" required={!allowZero} />
            </label>
            {computed.price === 0 && <label className="wh-checkbox">
              <input type="checkbox" checked={allowZero} onChange={event => { setLocalError(""); setAllowZero(event.target.checked); }} />
              Принять партию без стоимости (0 ₽)
            </label>}
          </div>
        </div>

        <aside className="wh-purchase-preview" aria-live="polite">
          <div><span>Поступит на склад</span><strong>{hasAmount ? qty(computed.quantity) + " " + stockUnit : "—"}</strong></div>
          {hasAmount && computed.packaged && <p>{form.quantity} × {form.unitsPerPackage} × {form.basePerUnit} {stockUnit}</p>}
          {hasAmount && computed.multiplier === 1000 && !computed.packaged && <p>{form.quantity} {unitLabel(form.purchaseUnit)} × 1 000</p>}
          <div><span>Стоимость 1 {stockUnit}</span><b>{hasCost ? warehouseUnitPrice(computed.unitCost) + " ₽" : "—"}</b></div>
          {item && <div><span>Остаток после закупки</span><b>{qty(item.quantity + (hasAmount ? computed.quantity : 0))} {stockUnit}</b></div>}
        </aside>
      </div>

      <details className="wh-additional-fields">
        <summary>Данные партии и минимальный остаток<ChevronDown size={16} aria-hidden="true" /></summary>
        <div className="wh-field-grid wh-batch-fields">
          <label className="wh-field">Поставщик
            <input value={form.supplier} onChange={event => change("supplier", event.target.value)} placeholder="Название или имя" />
          </label>
          <label className="wh-field">Срок годности до
            <input type="date" value={form.expiryDate} onInput={event => change("expiryDate", event.currentTarget.value)} onChange={event => change("expiryDate", event.target.value)} />
          </label>
          <label className="wh-field">Минимальный остаток, {stockUnit}
            <input inputMode="decimal" value={form.minimum} onChange={event => change("minimum", event.target.value)} placeholder="0" />
          </label>
          <label className="wh-field">Комментарий
            <input value={form.note} onChange={event => change("note", event.target.value)} placeholder="Например, номер партии" />
          </label>
        </div>
        <p className="wh-help">При пополнении пустое поле или ноль сохранят прежний минимальный остаток.</p>
      </details>
    </WarehouseDialog>
  );
}

export function WarehouseWriteOffDialog({ item, items, workspaceName, busy, error, onSave, onClose }) {
  const [id, setId] = useState(String(item?.id || ""));
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("Негодно / утиль");
  const [note, setNote] = useState("");
  const selected = items.find((entry) => String(entry.id) === id);
  const quantity = warehouseNumber(amount);
  const invalid = !selected || !Number.isFinite(quantity) || quantity <= 0 || quantity > selected.quantity;
  const unit = selected ? unitLabel(selected.unit) : "";
  const available = selected ? Math.max(0, selected.quantity) : 0;
  const amountError = selected && available <= 0 ? "Нет остатка для списания"
    : selected && amount.trim() && invalid ? (!Number.isFinite(quantity) || quantity <= 0
      ? "Введите количество больше нуля" : `Доступно только ${qty(available)} ${unit}`) : "";
  return (
    <WarehouseDialog title="Списание сырья" section={workspaceName} busy={busy} error={error} onClose={onClose}
      onSubmit={event => { event.preventDefault(); if (!busy && !invalid) onSave(selected.id, { quantity, reason, note: note.trim() }); }}
      submitLabel="Списать" invalid={invalid} danger>
      <label className="wh-field">
        <span className="wh-required">Сырьё для списания</span>
        <Select value={id} onChange={event => { setId(event.target.value); setAmount(""); }} required>
          <option value="">Выберите сырьё</option>
          {items.filter(entry => !entry.hidden).map(entry => (
            <option value={entry.id} key={entry.id} data-note={`На складе ${qty(entry.quantity)} ${unitLabel(entry.unit)}`}>{entry.name}</option>
          ))}
        </Select>
      </label>
      <div>
        <div className="wh-writeoff-quantity">
          <label className="wh-field">
            <span className="wh-required">Сколько списать{unit && ", " + unit}</span>
            <input inputMode="decimal" value={amount} onChange={event => setAmount(event.target.value)} placeholder="0" data-initial-focus={item ? true : undefined} required aria-invalid={!!amountError} />
          </label>
          {available > 0 && <button className="wh-button" type="button" onClick={() => setAmount(String(available))} aria-label="Подставить весь остаток">Всё</button>}
        </div>
        {selected && <div className="wh-quantity-result" aria-live="polite">
          <span>На складе <b>{qty(selected.quantity)} {unit}</b></span>
          {!invalid && <span>Останется <b>{qty(selected.quantity - quantity)} {unit}</b></span>}
          {amountError && <p className="wh-invalid">{amountError}</p>}
        </div>}
      </div>
      <label className="wh-field">Причина списания
        <Select value={reason} onChange={event => setReason(event.target.value)}>
          {["Негодно / утиль", "Просрочилось", "Брак", "Потеря", "Другое"].map(value => <option key={value}>{value}</option>)}
        </Select>
      </label>
      <NoteField value={note} onChange={setNote} placeholder="Уточните причину списания" />
    </WarehouseDialog>
  );
}

export function WarehouseInventoryDialog({ item, busy, error, onSave, onClose }) {
  const [actual, setActual] = useState(String(item.quantity));
  const [note, setNote] = useState("");
  const value = warehouseNumber(actual), difference = value - item.quantity;
  const invalid = !actual.trim() || !Number.isFinite(value) || value < 0;
  return (
    <WarehouseDialog title="Пересчёт остатка" section={item.name} busy={busy} error={error} onClose={onClose}
      onSubmit={event => { event.preventDefault(); if (!busy && !invalid) onSave(item.id, { actualQuantity: value, note: note.trim() }); }}
      submitLabel="Пересчитать" invalid={invalid}>
      <div className="wh-form-summary"><span>По учёту</span><strong>{qty(item.quantity)} {unitLabel(item.unit)}</strong></div>
      <div>
        <label className="wh-field">
          <span className="wh-required">Фактический остаток, {unitLabel(item.unit)}</span>
          <input inputMode="decimal" value={actual} onChange={event => setActual(event.target.value)} onFocus={event => event.target.select()} data-initial-focus required aria-invalid={invalid} />
        </label>
        <div className="wh-quantity-result" aria-live="polite">
          {invalid ? <p className="wh-invalid">Укажите остаток от нуля</p> :
            Math.abs(difference) < STOCK_EPSILON ? "Совпадает с учётом" :
              <span>{difference < 0 ? "Спишется" : "Добавится"} <b>{qty(Math.abs(difference))} {unitLabel(item.unit)}</b></span>}
        </div>
      </div>
      <NoteField value={note} onChange={setNote} placeholder="Например, пересчёт после смены" />
    </WarehouseDialog>
  );
}

export function WarehouseDeleteDialog({ item, busy, error, onSave, onClose }) {
  const [reason, setReason] = useState("Дубль / ошибочно добавили");
  const [note, setNote] = useState("");
  return (
    <WarehouseDialog title="Удалить сырьё со склада?" section={item.name} busy={busy} error={error} onClose={onClose}
      onSubmit={event => { event.preventDefault(); if (!busy) onSave(item.id, { reason, note: note.trim() }); }}
      submitLabel="Удалить сырьё" danger>
      <p className="wh-help">Сырьё исчезнет с активного склада. Название, остаток и причина сохранятся в истории удалений. В рецептах ингредиент останется без привязки. Если он в резерве, сначала закройте заказ.</p>
      <div className="wh-form-summary"><span>Остаток</span><strong>{qty(item.quantity)} {unitLabel(item.unit)}</strong></div>
      <label className="wh-field">Причина удаления
        <Select value={reason} onChange={event => setReason(event.target.value)}>
          {["Дубль / ошибочно добавили", "Больше не используем", "Испорчено / списано полностью", "Перенесли в другой товар", "Другая причина"].map(value => <option key={value}>{value}</option>)}
        </Select>
      </label>
      <NoteField value={note} onChange={setNote} placeholder="Пояснение для истории удалений" />
    </WarehouseDialog>
  );
}

function useWarehouseList(url, refreshKey = 0) {
  const [state, setState] = useState({ rows: [], loading: true, error: "" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setState((old) => ({ ...old, loading: true, error: "" }));
    get(url).then((rows) => {
      if (!Array.isArray(rows)) throw new Error("Сервер вернул неполную историю");
      if (active) setState({ rows, loading: false, error: "" });
    }).catch((failure) => { if (active) setState((old) => ({ ...old, loading: false, error: failure.message || "Не удалось загрузить историю" })); });
    return () => { active = false; };
  }, [url, refreshKey, attempt]);
  return { ...state, reload: () => setAttempt((old) => old + 1) };
}

export function WarehouseHistoryDialog({ item, busy, blocked, error, onCancel, onClose }) {
  const state = useWarehouseList(`/warehouse/items/${item.id}/batches`);
  const [review, setReview] = useState(null);
  return (
    <WarehouseDialog title={review ? "Отменить закупку?" : "Партии и закупки"} section={item.name} wide busy={busy} error={error || state.error} onClose={onClose}>
      {review ? <div className="wh-batch-review"><History size={28} /><strong>{qty(review.quantity)} {unitLabel(item.unit)}</strong><p>Партия от {warehouseDate(review.createdAt)} будет снята со склада. Связанный расход, если он есть, пересчитается.</p><div className="wh-form-actions"><button className="wh-button" type="button" onClick={() => setReview(null)}>К партиям</button><button className="wh-button wh-danger" type="button" disabled={busy || blocked} onClick={() => onCancel(item.id, review.id)}>Отменить закупку</button></div></div> : <>
        <div className="wh-form-summary"><span>Текущий остаток</span><strong>{qty(item.quantity)} {unitLabel(item.unit)}</strong></div>
        {state.loading ? <div className="wh-empty" role="status"><Loader2 size={25} className="animate-spin" /><p>Загружаем партии…</p></div> : state.error ? <button className="wh-button" type="button" onClick={state.reload}>Попробовать снова</button> : state.rows.length ? <div className="wh-batch-list">{state.rows.map((batch) => {
          const used = num(batch.remainingQuantity) < num(batch.quantity) - STOCK_EPSILON;
          const inventory = String(batch.note || "").includes("Инвентаризация");
          return <article key={batch.id}><header><span>{warehouseDate(batch.createdAt)}</span><strong>{formatMoney(batch.purchasePrice)} ₽</strong></header><div className="wh-batch-amounts"><span>Купили<strong>{qty(batch.quantity)} {unitLabel(item.unit)}</strong></span><span>Осталось<strong>{qty(batch.remainingQuantity)} {unitLabel(item.unit)}</strong></span><span>Цена 1 {unitLabel(item.unit)}<strong>{warehouseUnitPrice(batch.unitCost)} ₽</strong></span></div><p>{batch.supplier || "Поставщик не указан"}{batch.expiryDate ? ` · срок до ${warehouseDate(batch.expiryDate)}` : ""}</p>{batch.note && <p>{batch.note}</p>}<button type="button" className="wh-text-button wh-danger" disabled={busy || blocked || used || inventory} onClick={() => setReview(batch)}>Отменить закупку</button>{(used || inventory) && <p className="wh-help">{inventory ? "Корректировка инвентаризации. Изменить остаток можно через пересчёт." : "Партия частично израсходована. Для корректировки используйте пересчёт."}</p>}</article>;
        })}</div> : <div className="wh-empty"><History size={26} /><p>У этой позиции пока нет партий.</p></div>}
        <button type="button" className="wh-button wh-full" onClick={onClose}>Закрыть историю</button>
      </>}
    </WarehouseDialog>
  );
}

export function WarehouseDeleted({ refreshKey }) {
  const state = useWarehouseList("/warehouse/deleted-items", refreshKey);
  const [search, setSearch] = useState("");
  const rows = state.rows.filter((item) => [item.name, item.deleteReason, item.deleteNote].some((value) => String(value || "").toLowerCase().includes(search.trim().toLowerCase())));
  return <section className="wh-panel wh-deleted" aria-label="История удалений"><div className="wh-section-heading"><div><h2>История удалений</h2><p>Последние 300 записей с остатком и причиной удаления.</p></div><input className="wh-search-input" aria-label="Найти удалённое сырьё" placeholder="Найти в истории…" value={search} onChange={(event) => setSearch(event.target.value)} /></div><WarehouseError>{state.error}</WarehouseError>{state.loading ? <div className="wh-empty" role="status"><Loader2 size={25} className="animate-spin" /><p>Загружаем историю…</p></div> : state.error ? <button className="wh-button" onClick={state.reload}>Попробовать снова</button> : rows.length ? <div className="wh-deleted-list">{rows.map((item) => <article key={item.id}><div><h3>{item.name}</h3><p>{warehouseDate(item.deletedAt, true)}</p></div><strong>{qty(item.quantity)} {unitLabel(item.unit)}<small>{formatMoney(item.totalValue ?? num(item.quantity) * num(item.unitCost))} ₽ по учёту</small></strong><div><span>{item.deleteReason || "Причина не указана"}</span><p>{item.deleteNote || item.note || "Без комментария"}</p></div></article>)}</div> : <div className="wh-empty"><Check size={28} /><h3>{search ? "Записи не найдены" : "Удалённых позиций пока нет"}</h3><p>{search ? "Попробуйте другое название или причину." : "При удалении сырья его данные сохранятся здесь."}</p></div>}</section>;
}
