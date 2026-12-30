import { useId, useRef, useState } from "react";
import { ChevronRight, MapPin, UserRound } from "lucide-react";
import { getCurrentWorkspace, post, workspaceAccountId } from "../api";
import { parseCash } from "../utils/checkout";
import Modal from "./Modal";
import { MoneyField } from "./MoneyFields";
import "./ShiftStart.css";

export default function ShiftStart(props) {
  const { scope, businessDate } = props.registerShift;
  return <StartForm key={scope + "/" + businessDate} {...props} />;
}

function StartForm({ registerShift, requireCashier, cashierName, pointName, openProfile, onExit }) {
  const { businessDate, checking, shiftUnavailable, point, resetAt, setCashShift, loadCashShift } = registerShift;
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const formId = useId();
  const amount = parseCash(value);
  const valid = Number.isFinite(amount);
  const pointLabel = pointName || getCurrentWorkspace()?.name;
  const date = businessDate?.split("-").reverse().join(".");
  const submit = async event => {
    event.preventDefault();
    if (pending.current || !valid || checking || shiftUnavailable || !businessDate) return;
    if (point !== workspaceAccountId()) return setError("Точка изменилась. Обновите страницу кассы.");
    const cashier = requireCashier();
    if (!cashier) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await post("/cash/shift/open", {
        ...cashier, openingCash: amount, openedBy: cashier.employeeName, businessDate,
      }, { dataAccountId: point });
      if (!result?.open || !result.shift?.id) throw new Error("Открытие смены не подтверждено.");
      setCashShift(result.shift, result.businessDate || businessDate);
    } catch (failure) {
      const actual = await loadCashShift();
      if (actual) {
        window.notify?.("Смена уже открыта. Проверьте сумму в кассе.", "warning");
      } else {
        setError(failure.message || "Не удалось открыть смену. Проверьте соединение и повторите.");
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <Modal title="Открыть смену" legacyLight={false} zIndex={120} footer={
      <div className="money-actions">
        {error && <p className="money-invalid" role="alert">{error}</p>}
        <button type="button" disabled={busy} onClick={onExit}>Назад</button>
        {shiftUnavailable
          ? <button type="button" onClick={() => loadCashShift()} disabled={busy}>Проверить снова</button>
          : <button type="submit" form={formId} disabled={busy || checking || !valid || !businessDate}>
            {busy ? "Открываем…" : "Открыть смену"}
          </button>}
      </div>
    }>
      <form className="money-form shift-start" id={formId} onSubmit={submit}>
        <div className="shift-context">
          {pointLabel && <div><MapPin size={16} aria-hidden="true" /><strong>{pointLabel}</strong></div>}
          <span>{date}{resetAt && <> · Сброс в {resetAt}</>}</span>
        </div>
        {checking ? <p role="status">Проверяем смену…</p> : <>
          <div className="shift-cashier">
            <UserRound size={17} aria-hidden="true" />
            <span>Кассир</span>
            {openProfile
              ? <button type="button" disabled={busy} onClick={() => openProfile()}>{cashierName || "Выбрать"}<ChevronRight size={16} /></button>
              : <strong>{cashierName}</strong>}
          </div>
          {shiftUnavailable && <p role="alert" className="money-invalid">Не удалось проверить смену. Проверьте соединение.</p>}
          <MoneyField label="Наличные в кассе" value={value} onChange={next => { setValue(next); setError(""); }}
            large required data-initial-focus disabled={busy || shiftUnavailable} placeholder="Введите сумму"
            error={value && !valid ? "Введите сумму от 0 ₽ с точностью до копейки." : ""} />
          <p className="money-hint">Пересчитайте все деньги в кассе, включая размен. Если касса пуста, введите 0.</p>
        </>}
      </form>
    </Modal>
  );
}
