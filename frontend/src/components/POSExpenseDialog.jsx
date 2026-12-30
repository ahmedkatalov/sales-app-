import { useId, useRef, useState } from "react";
import { post, workspaceAccountId } from "../api";
import { newClientRef } from "../utils/checkout";
import { BASE_PRODUCT_TYPE } from "../utils/expenses";
import { formatMoney } from "../utils/format";
import { ExpenseForm } from "./ExpenseDialogs";
import Modal from "./Modal";

export default function POSExpenseDialog({ shift, cashier, types = [], isWorker, requireCashier, onClose, onSaved, onConflict }) {
  // Не переносим открытый черновик на другого кассира, точку или смену.
  const [origin] = useState(() => ({
    dataAccountId: workspaceAccountId(), shiftId: shift?.id, clientRef: newClientRef(),
    employeeId: cashier?.employeeId, employeeName: cashier?.employeeName,
  }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(null);
  const sending = useRef(false);
  const retryId = useId();
  const productTypes = [...new Set([BASE_PRODUCT_TYPE, ...types.map((item) => item.name).filter(Boolean)])];
  const options = { dataAccountId: origin.dataAccountId };

  const upload = async (expense, photo) => {
    if (photo && !expense.hasPhoto) {
      try {
        await post(`/global-expenses/${expense.id}/photo`, { photo }, options);
      } catch (failure) {
        setPending({ expense, photo });
        setError(failure.message || "Не удалось прикрепить фото.");
        return;
      }
    }
    onSaved(expense);
  };
  const submit = async (form, photo) => {
    if (sending.current) return;
    if (!origin.shiftId || shift?.id !== origin.shiftId || workspaceAccountId() !== origin.dataAccountId) {
      onConflict("Точка или смена изменилась. Сверьте кассу перед добавлением расхода.");
      return;
    }
    const active = requireCashier();
    if (!active || active.employeeId !== origin.employeeId || active.employeeName !== origin.employeeName || (isWorker && !active.employeeId)) {
      onClose();
      if (active) window.notify?.("Кассир изменился. Откройте расход заново.", "warning");
      return;
    }
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const expense = await post("/global-expenses", {
        ...form, employeeId: origin.employeeId, shiftId: origin.shiftId, clientRef: origin.clientRef,
      }, options);
      if (!expense?.id) throw new Error("Сохранение не подтверждено. Повторите отправку в этой форме.");
      await upload(expense, photo);
    } catch (failure) {
      if (failure.code === "cashier_required") {
        onClose();
        window.notify?.(failure.message, "warning");
      } else if (failure.status === 409 && failure.code !== "expense_changed") {
        onConflict(failure.message);
      } else {
        setError(failure.message || "Не удалось записать расход. Повторите отправку в этой форме.");
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  if (pending) {
    // Расход уже проведён. Повторное нажатие отправляет только фотографию.
    const finish = () => { if (!sending.current) onSaved(pending.expense); };
    const retry = async (event) => {
      event.preventDefault();
      if (sending.current || workspaceAccountId() !== origin.dataAccountId) return;
      setBusy(true);
      sending.current = true;
      try {
        await upload(pending.expense, pending.photo);
      } finally {
        sending.current = false;
        setBusy(false);
      }
    };
    return (
      <Modal title="Расход сохранён" onClose={finish} legacyLight={false}
        footer={<div className="money-actions">
          <button type="button" disabled={busy} onClick={finish}>Без фото</button>
          <button type="submit" form={retryId} disabled={busy}>{busy ? "Загрузка…" : "Повторить загрузку"}</button>
        </div>}>
        <form id={retryId} className="money-form" onSubmit={retry}>
          <strong>{pending.expense.name} · {formatMoney(pending.expense.amount)} ₽</strong>
          <p>Фото чека не прикреплено. Повторная загрузка не спишет деньги ещё раз.</p>
          <p className="money-invalid" role="alert">{error}</p>
        </form>
      </Modal>
    );
  }
  return <ExpenseForm productTypes={productTypes} busy={busy} error={error} onSave={submit} onClose={onClose}
    cashierName={origin.employeeName} expectedCash={shift?.expectedCash} />;
}
