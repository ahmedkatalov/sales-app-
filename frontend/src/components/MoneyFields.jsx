import { useId } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { businessISO } from "../utils/format";
import "./MoneyFields.css";

export function MoneyActions({ formId, busy, invalid, onClose, label = "Сохранить", error }) {
  return (
    <div className="money-actions">
      {error && <p className="money-invalid" role="alert">{error}</p>}
      <button type="button" disabled={busy} onClick={onClose}>Отмена</button>
      <button form={formId} type="submit" disabled={busy || invalid}>
        {busy ? <><Loader2 size={16} className="animate-spin" />Сохраняем…</> : label}
      </button>
    </div>
  );
}

export function MoneyField({ label = "Сумма", value, onChange, error, large, ...props }) {
  const errorId = useId();
  return (
    <label className="money-field">
      {label}
      <span className="money-input">
        <input inputMode="decimal" placeholder="0" autoComplete="off" className={large ? "money-amount" : undefined}
          value={value} onChange={(event) => onChange(event.target.value)} aria-label={label + ", ₽"}
          aria-invalid={!!error} aria-describedby={error ? errorId : undefined} {...props} />
        <span aria-hidden="true">₽</span>
      </span>
      {error && <span id={errorId} className="money-invalid" role="alert">{error}</span>}
    </label>
  );
}

export function PaymentDetails({ date, setDate, note, setNote, dateLabel, id }) {
  const today = businessISO();
  const day = date ? date.split("-").reverse().join(".") : "Сейчас";
  return (
    <details className="money-details" onToggle={(event) => {
      if (event.currentTarget.open) event.currentTarget.scrollIntoView({ block: "nearest" });
    }}>
      <summary>Дата и комментарий<small>{day}</small><ChevronDown size={16} /></summary>
      <label className="money-field">
        {dateLabel}
        <input id={id + "-date"} type="date" max={today} value={date} onInput={(event) => setDate(event.currentTarget.value)} onChange={(event) => setDate(event.target.value)} />
        <span className="money-hint">Оставьте дату пустой, чтобы записать операцию сейчас.</span>
      </label>
      <label className="money-field">
        <span>Комментарий <small>Необязательно</small></span>
        <input id={id + "-note"} value={note} onChange={(event) => setNote(event.target.value)} />
      </label>
    </details>
  );
}

export function OpeningFields({ form, change, fields, amounts, allowNegative = false }) {
  const amountError = (amount) => {
    if (!Number.isFinite(amount)) return "Введите сумму с точностью до копейки";
    return !allowNegative && amount < 0 ? "Укажите сумму не меньше нуля" : "";
  };
  return (
    <>
      <label className="money-field">Дата начала учёта
        <input type="date" value={form.asOfDate} onInput={(event) => change("asOfDate", event.currentTarget.value)} onChange={(event) => change("asOfDate", event.target.value)} required />
      </label>
      <div className="money-balances">
        {fields.map(([key, label]) => (
          <MoneyField key={key} label={label} value={form[key]} onChange={(value) => change(key, value)} error={amountError(amounts[key])} />
        ))}
      </div>
      <p className="money-hint">Сохранение заменит начальные остатки точки. Пустое поле означает 0 ₽. Оценка долгов действует до первого должника, стоимость склада — до первой позиции.</p>
      <label className="money-field">
        <span>Примечание <small>Необязательно</small></span>
        <textarea rows={2} value={form.note} onChange={(event) => change("note", event.target.value)} />
      </label>
    </>
  );
}
