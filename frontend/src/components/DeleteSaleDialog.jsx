import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Trash2 } from "lucide-react";
import { del, getSession, workspaceAccountId } from "../api";
import { formatMoney } from "../utils/format";
import { salePaymentLabel } from "../utils/sales";
import Modal from "./Modal";
import "./DeleteSaleDialog.css";

export function DeleteSaleButton({ sale, onDelete }) {
  return <button type="button" className="sale-delete-trigger" aria-label={`Удалить чек №${sale.id}`}
    onClick={() => onDelete(sale)}><Trash2 size={15} aria-hidden="true" />Удалить чек</button>;
}

export default function DeleteSaleDialog({ sale, pointName, onDeleted, onClose }) {
  const [point] = useState(workspaceAccountId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [bridgeMessage, setBridgeMessage] = useState("");
  const [bridgeChecked, setBridgeChecked] = useState(false);
  const started = useRef(false);
  const samePoint = () => point && point === workspaceAccountId() &&
    (sale.accountId == null || String(sale.accountId) === String(point));

  const remove = async () => {
    if (started.current || (bridgeMessage && !bridgeChecked)) return;
    if (!samePoint() || getSession()?.role !== "owner") {
      setError("Точка или аккаунт изменились. Откройте чек заново.");
      return;
    }
    started.current = true;
    setBusy(true);
    setError("");
    let result;
    try {
      const path = `/sales/${sale.id}${bridgeMessage && bridgeChecked ? "?bridgeChecked=1" : ""}`;
      result = await del(path, undefined, { dataAccountId: point });
      if (result?.ok !== true) throw new Error("Сервер не подтвердил удаление. Обновите список чеков.");
    } catch (failure) {
      started.current = false;
      setBusy(false);
      if (failure.status === 409 && failure.code === "receipt_bridge") {
        setBridgeChecked(false);
        setBridgeMessage(failure.message || "Проверьте чек в программе ККТ. Удаление в кассе не отменяет фискальный чек.");
        return;
      }
      setError(failure.message || "Не удалось удалить чек. Обновите список.");
      return;
    }
    if (!samePoint()) return onClose();
    const note = result.warning || (result.stockReview ? "Сверьте остатки на складе. Для части списаний нет данных о партиях." : "");
    if (note) setWarning(note);
    if (sale.paymentType === "debt") window.dispatchEvent(new Event("sales-debt-change"));
    onDeleted(sale.id);
    if (note) setBusy(false);
    else {
      window.notify?.(`Чек №${sale.id} удалён`, "success");
      onClose();
    }
  };

  return createPortal(
    <Modal section={<span className="sale-delete-point">{pointName}</span>} title={warning ? `Чек №${sale.id} удалён` : `Удалить чек №${sale.id}?`}
      legacyLight={false} zIndex={80} onClose={busy ? undefined : onClose}
      footer={<div className="sale-delete-actions">
        <button type="button" disabled={busy} onClick={onClose} data-initial-focus>{warning ? "Понятно" : "Оставить чек"}</button>
        {!warning && <button className="sale-delete-confirm" type="button" disabled={busy || (!!bridgeMessage && !bridgeChecked)} onClick={remove}>
          <Trash2 size={16} aria-hidden="true" />{busy ? "Удаляю…" : "Удалить чек"}
        </button>}
      </div>}>
      <div className="sale-delete-details">
        {error && <p role="alert" className="sale-delete-error">{error}</p>}
        <div className="sale-delete-summary">
          <strong>{formatMoney(sale.total)} ₽</strong>
          <span>{salePaymentLabel(sale)}</span>
          <span>{[sale.dateLabel, sale.timeLabel].filter(Boolean).join(" · ")}</span>
          <span>Кассир · {sale.employeeName || "Не указан"}</span>
        </div>
        {warning ? <p role="alert" className="sale-delete-note"><AlertTriangle size={17} />{warning}</p> : <>
          {bridgeMessage ? <>
            <p role="alert" className="sale-delete-note"><AlertTriangle size={17} />{bridgeMessage}</p>
            <label className="sale-delete-check">
              <input type="checkbox" checked={bridgeChecked} disabled={busy}
                onChange={event => setBridgeChecked(event.target.checked)} />
              Проверил чек в программе ККТ
            </label>
          </> : <p>Касса пересчитает продажи и открытую смену, вернёт списанные ингредиенты на склад. По старым чекам может потребоваться сверка остатков.</p>}
          <p className="sale-delete-note"><AlertTriangle size={17} />{sale.paymentType === "debt"
            ? "Долг по чеку тоже удалится. Если возникнет переплата, касса отклонит удаление."
            : "Деньги покупателю автоматически не вернутся."}</p>
        </>}
      </div>
    </Modal>, document.body);
}
