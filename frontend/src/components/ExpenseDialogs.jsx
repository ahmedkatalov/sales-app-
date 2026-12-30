import Select from "./Select";
import { useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, Camera, Check, Loader2, MessageSquare, Paperclip, X } from "lucide-react";
import Modal from "./Modal";
import { MoneyActions, MoneyField, OpeningFields, PaymentDetails } from "./MoneyFields";
import { fetchBlobUrl } from "../api";
import { compressImageToDataURL } from "../utils/image";
import { businessISO, formatMoney, num } from "../utils/format";
import { BASE_PRODUCT_TYPE, HOUSEHOLD_TYPES, OPENING_FIELDS, OWNER_KINDS, parseExpenseAmount } from "../utils/expenses";
import "./ExpenseDialogs.css";

export function ExpenseError({ children }) {
  return children ? <div className="expense-error" role="alert"><AlertTriangle size={17} /><span>{children}</span></div> : null;
}

export function ExpenseForm({ productTypes, busy, error, onSave, onClose, cashierName, expectedCash }) {
  const id = useId();
  const defaultType = cashierName ? "Прочее" : HOUSEHOLD_TYPES[0];
  const nameInput = useRef(null);
  const commentInput = useRef(null);
  const [showComment, setShowComment] = useState(false);
  const [form, setForm] = useState({ category: "household", type: defaultType, name: "", amount: "", paymentSource: "cash", comment: "" });
  const [photo, setPhoto] = useState(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState("");
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (showComment) {
      commentInput.current.focus({ preventScroll: true });
      commentInput.current.closest("label").scrollIntoView({ block: "nearest" });
    }
  }, [showComment]);
  const change = (key, value) => setForm((old) => ({ ...old, [key]: value }));
  const options = form.category === "household" ? HOUSEHOLD_TYPES : productTypes;
  const amount = parseExpenseAmount(form.amount);
  const validAmount = Number.isFinite(amount) && amount > 0;
  const locked = busy || photoBusy;
  const close = () => { if (!locked) onClose(); };
  const pickPhoto = async (file) => {
    if (!file || locked) return;
    setPhotoBusy(true);
    setPhotoError("");
    try {
      const result = await compressImageToDataURL(file);
      if (alive.current) setPhoto(result);
    } catch (failure) {
      if (alive.current) setPhotoError(failure.message || "Не удалось обработать фото");
    } finally {
      if (alive.current) setPhotoBusy(false);
    }
  };
  const invalid = !validAmount || !form.name.trim() || !form.type;
  const cashHint = Number.isFinite(expectedCash) && validAmount
    ? `Остаток в кассе после расхода · ${formatMoney((Math.round(expectedCash * 100) - Math.round(amount * 100)) / 100)} ₽`
    : "Сумма спишется из наличных в кассе.";
  return (
    <Modal title="Новый расход" section={cashierName ? `Кассир · ${cashierName}` : `Рабочий день · ${businessISO().split("-").reverse().join(".")}`} legacyLight={false} onClose={close}
      footer={<MoneyActions formId={id} busy={locked} invalid={invalid} onClose={close} label="Добавить расход" error={error || photoError} />}>
      <form id={id} onSubmit={(event) => {
        event.preventDefault();
        if (!locked && !invalid) onSave({ ...form, amount, name: form.name.trim(), comment: form.comment.trim() }, photo);
      }}>
        <fieldset className="money-form" disabled={locked}>
          <MoneyField value={form.amount} onChange={(value) => change("amount", value)} large required data-initial-focus enterKeyHint="next"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (validAmount) nameInput.current?.focus();
              }
            }}
            error={form.amount.trim() && !validAmount ? "Введите сумму больше нуля с точностью до копейки" : ""} />
          <label className="money-field">За что заплатили
            <input ref={nameInput} value={form.name} onChange={(event) => change("name", event.target.value)}
              placeholder={form.category === "products" ? "Например, молоко" : "Например, салфетки"} required />
          </label>
          <div className="money-group">
            Категория
            <div className="money-choices" role="group" aria-label="Категория нового расхода">
              {[["household", "Бытовые"], ["products", "Продукты"]].map(([value, label]) => (
                <button type="button" key={value} aria-pressed={form.category === value} onClick={() => {
                  if (form.category !== value) setForm((old) => ({ ...old, category: value, type: value === "household" ? defaultType : productTypes[0] || BASE_PRODUCT_TYPE }));
                }}>{label}</button>
              ))}
            </div>
          </div>
          <label className="money-field">Статья расхода
            <Select value={form.type} onChange={(event) => change("type", event.target.value)}>{options.map((type) => <option key={type}>{type}</option>)}</Select>
          </label>
          <div className="money-group">
            Источник оплаты
            <div className="money-choices expense-source-choices" role="group" aria-label="Источник оплаты нового расхода">
              {[["cash", "Касса"], ["card", "Карта"], ["owner", "Владелец"]].map(([value, label]) => (
                <button type="button" key={value} aria-pressed={form.paymentSource === value} onClick={() => change("paymentSource", value)}>{label}</button>
              ))}
            </div>
            <p className="money-hint">{form.paymentSource === "cash" ? cashHint : form.paymentSource === "card" ? "Карта или перевод. Наличные останутся в кассе." : "Владелец платит из своих денег. Долг перед ним увеличится."}</p>
          </div>
          <div className="expense-extras">
            <button type="button" aria-expanded={showComment} aria-controls={id + "-comment"} onClick={() => setShowComment((old) => !old)}>
              {form.comment.trim() ? <Check size={16} /> : <MessageSquare size={16} />}Комментарий
            </button>
            {photo ? (
              <button type="button" aria-label="Убрать фото" onClick={() => setPhoto(null)}>
                <img src={photo} alt="Чек" />Убрать<X size={15} />
              </button>
            ) : (
              <label><Camera size={17} />{photoBusy ? "Обработка…" : "Фото чека"}
                <input aria-label="Фото чека или накладной" type="file" accept="image/*" onChange={(event) => { pickPhoto(event.target.files?.[0]); event.target.value = ""; }} />
              </label>
            )}
          </div>
          <label className="money-field" id={id + "-comment"} hidden={!showComment}>Комментарий
            <textarea ref={commentInput} value={form.comment} onChange={(event) => change("comment", event.target.value)} placeholder="Поставщик или другие детали" rows={2} />
          </label>
        </fieldset>
      </form>
    </Modal>
  );
}

export function OwnerEntryForm({ kind, owed, busy, error, onSave, onClose }) {
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState("");
  const [note, setNote] = useState("");
  const value = parseExpenseAmount(amount);
  const excessive = kind === "reimbursement" && value > Math.max(0, owed);
  const invalid = !Number.isFinite(value) || value <= 0 || excessive;
  const meta = OWNER_KINDS[kind];
  const id = useId();
  return (
    <Modal title={meta.action} section="Расчёты с владельцем" legacyLight={false} onClose={onClose}
      footer={<MoneyActions formId={id} busy={busy} invalid={invalid} onClose={onClose} error={error} />}>
      <form id={id} onSubmit={(event) => { event.preventDefault(); if (!busy && !invalid) onSave({ kind, amount: value, note: note.trim(), date }); }}>
        <fieldset className="money-form" disabled={busy}>
          <div className="money-group">
            <MoneyField value={amount} onChange={setAmount} required data-initial-focus large
              error={amount.trim() && invalid ? excessive ? `Возврат больше долга перед владельцем (${formatMoney(Math.max(0, owed))} ₽)` : "Введите сумму больше нуля с точностью до копейки" : ""} />
            {kind === "reimbursement" && <button type="button" className="expense-fill-debt" onClick={() => setAmount(String(Math.max(0, owed)))}>Весь долг · {formatMoney(Math.max(0, owed))} ₽</button>}
            <p className="money-hint">{meta.hint}</p>
          </div>
          <PaymentDetails id={id} dateLabel="Дата операции" date={date} setDate={setDate} note={note} setNote={setNote} />
        </fieldset>
      </form>
    </Modal>
  );
}

export function OpeningBalancesForm({ opening, busy, error, onSave, onClose }) {
  const id = useId();
  const [form, setForm] = useState(() => Object.fromEntries([
    ["asOfDate", opening?.asOfDate || ""], ["note", opening?.note || ""],
    ...OPENING_FIELDS.map(([key]) => [key, String(opening?.[key] ?? "")]),
  ]));
  const values = Object.fromEntries(OPENING_FIELDS.map(([key]) => [key, form[key].trim() ? parseExpenseAmount(form[key]) : 0]));
  const invalidAmounts = Object.values(values).some((value) => !Number.isFinite(value) || value < 0);
  const change = (key, value) => setForm((old) => ({ ...old, [key]: value }));
  return (
    <Modal title="Остатки на начало учёта" wide legacyLight={false} onClose={onClose}
      footer={<MoneyActions formId={id} busy={busy} invalid={!form.asOfDate || invalidAmounts} onClose={onClose} error={error} />}>
      <form id={id} onSubmit={(event) => {
        event.preventDefault();
        if (!busy && form.asOfDate && !invalidAmounts) onSave({
          ...values, asOfDate: form.asOfDate, note: form.note.trim(),
          // The endpoint replaces the whole row. Preserve the other balances.
          revenue: num(opening?.revenue), expenses: num(opening?.expenses),
        });
      }}>
        <fieldset className="money-form" disabled={busy}>
          <OpeningFields form={form} change={change} fields={OPENING_FIELDS} amounts={values} />
        </fieldset>
      </form>
    </Modal>
  );
}

export function ExpensePhotoViewer({ expense, onClose }) {
  const [state, setState] = useState({ url: "", error: "", loading: true });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true, objectUrl = "";
    fetchBlobUrl(`/global-expenses/${expense.id}/photo`).then((url) => {
      objectUrl = url;
      if (active) setState({ url, error: "", loading: false });
      else URL.revokeObjectURL(url);
    }).catch((failure) => {
      if (active) setState({ url: "", error: failure.message || "Не удалось загрузить фото", loading: false });
    });
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [expense.id, attempt]);
  return (
    <Modal title="Чек или накладная" section={expense.name} legacyLight={false} onClose={onClose}>
      <div className="expense-photo-viewer">
        {state.loading ? <Loader2 className="animate-spin" size={28} aria-label="Загрузка фото" /> : state.url ? <img src={state.url} alt={`Чек: ${expense.name}`} /> : <><Paperclip size={28} /><ExpenseError>{state.error}</ExpenseError><button className="expense-button" onClick={() => { setState({ url: "", error: "", loading: true }); setAttempt((old) => old + 1); }}>Попробовать снова</button></>}
      </div>
      <button type="button" className="expense-button expense-full" onClick={onClose}>Закрыть фото</button>
    </Modal>
  );
}
