import { useEffect, useState } from "react";
import { get } from "../api";
import { receiptTime } from "../utils/businessDay";
import { formatMoney } from "../utils/format";

export default function ShiftMovements({ shift, refresh }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    let active = true;
    setList(null);
    setError("");
    get(`/cash/shift/movements?shiftId=${shift.id}`, { cache: "no-store" }).then(items => {
      if (!Array.isArray(items)) throw new Error("Нет данных о движениях.");
      if (active) setList(items);
    }).catch(failure => {
      if (!active) return;
      if (failure.code === "shift_required") refresh(true);
      else setError(failure.message || "Не удалось загрузить операции.");
    });
    return () => { active = false; };
  }, [open, shift.id, shift.cashIn, shift.cashOut, refresh]);

  return (
    <details className="pos-movements" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>Внесения и изъятия</summary>
      {error ? <p role="alert" className="money-invalid">{error}</p>
        : !list ? <p role="status" className="money-hint">Загружаем операции…</p>
        : <ul>{list.map(item => (
          <li key={item.id}>
            <div>
              <strong>{item.by || "Кассир не указан"}</strong>
              <span>{item.type === "out" ? "Изъятие" : "Внесение"} · {receiptTime(item.createdAt)}</span>
              {item.note && <p>{item.note}</p>}
            </div>
            <b className={item.type === "out" ? "pos-dialog-loss" : "pos-dialog-matched"}>
              {item.type === "out" ? "−" : "+"}{formatMoney(item.amount)} ₽
            </b>
          </li>
        ))}</ul>}
    </details>
  );
}
