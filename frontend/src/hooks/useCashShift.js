import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { get, workspaceAccountId } from "../api";
import useBusinessDay from "./useBusinessDay";

// Остаток общий для точки. Смена продавца не начинает новый кассовый день.
export default function useCashShift() {
  const { today, resetAt } = useBusinessDay();
  const point = workspaceAccountId();
  const scope = [point, today, resetAt].join("|");
  const [snapshot, setSnapshot] = useState(null);
  const current = snapshot?.scope === scope ? snapshot : null;
  const requests = useRef({ scope, sequence: 0 });
  // Ответ на внесение или открытие мог прийти уже после сброса.
  useLayoutEffect(() => {
    const active = { scope, sequence: 0 };
    requests.current = active;
    return () => { active.scope = null; };
  }, [scope]);

  const setCashShift = useCallback((shift, businessDate) => {
    if (requests.current.scope !== scope) return;
    ++requests.current.sequence;
    setSnapshot(previous => ({
      scope, shift,
      businessDate: businessDate || (previous?.scope === scope && previous.businessDate) || today,
    }));
  }, [scope, today]);

  const loadCashShift = useCallback(async (invalidate = false) => {
    const active = requests.current;
    if (active.scope !== scope) return null;
    const request = ++active.sequence;
    if (invalidate === true) setSnapshot(null);
    try {
      const result = await get("/cash/shift/current", { dataAccountId: point, cache: "no-store" });
      if (active.scope !== scope || request !== active.sequence) return null;
      if (typeof result?.open !== "boolean" || (result.open && !result.shift?.id)) throw new Error("Нет данных смены");
      const shift = result.open ? result.shift : null;
      setCashShift(shift, result.businessDate);
      return shift;
    } catch {
      if (active.scope === scope && request === active.sequence) {
        // При кратком обрыве связи не стираем корзину или уже введённую сумму.
        // Сервер повторно сверяет смену перед каждой операцией.
        setSnapshot(previous => ({ ...(previous?.scope === scope ? previous : {}), scope, unavailable: true }));
      }
      return null;
    }
  }, [point, scope, setCashShift]);

  const open = !!current?.shift;
  useEffect(() => {
    loadCashShift();
  }, [loadCashShift]);
  useEffect(() => {
    const refresh = () => { if (!document.hidden) loadCashShift(); };
    const timer = setInterval(refresh, open ? 45000 : 15000);
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [loadCashShift, open]);

  return {
    cashShift: current?.shift ?? null, shiftUnavailable: !!current?.unavailable,
    checking: !current, scope, point, resetAt, businessDate: current?.businessDate || today,
    loadCashShift, setCashShift,
  };
}
