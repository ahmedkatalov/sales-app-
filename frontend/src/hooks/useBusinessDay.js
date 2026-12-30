import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { get } from "../api";
import { businessDayAt, businessSettings, cachedBusinessDay, clockKey, configureBusinessDay } from "../utils/businessDay";
import { cashierWindow } from "../utils/cashierClock";
import { validateProfileSetting } from "../utils/profile";

export const BusinessDayContext = createContext(null);
export default function useBusinessDay() {
  // Standalone previews render the page without App.
  const clock = useContext(BusinessDayContext);
  const [preview] = useState(() => clock || businessDayAt());
  return clock ?? preview;
}

// Relative report periods follow the register. A range selected on the
// calendar stays fixed, even if it originally coincided with a preset.
export function useBusinessPeriod(makePresets, initial) {
  const day = useBusinessDay();
  const presets = useMemo(() => makePresets(day.today), [day, makePresets]);
  const [selection, select] = useState({ id: initial });
  const period = useMemo(() => {
    const { from, to } = presets.find(p => p.id === selection.id) || selection;
    return { from, to };
  }, [presets, selection]);
  return { presets, period, preset: selection.id || "custom", select };
}

const endpoint = "/settings/business-day";

// Keep the POS mounted during rollover, including an open cart or payment.
// Refresh from the server separately so that changes made on another device
// also reach registers left open overnight.
export function usePointClock(point, token) {
  const [snapshot, setSnapshot] = useState(null);
  useEffect(() => {
    if (!point) {
      configureBusinessDay();
      setSnapshot(null);
      return;
    }
    let active = true;
    let settings, timer, last;
    let revision = 0;
    const tick = () => {
      if (!active || !settings) return;
      clearTimeout(timer);
      const now = Date.now();
      const day = businessDayAt(new Date(now), settings);
      if (!last || Object.keys(day).some(key => last[key] !== day[key])) {
        last = day;
        setSnapshot({ point, token, day });
      }
      const boundaries = [day.resetAt, day.opensAt, day.closesAt].filter(Boolean);
      const next = Math.min(...boundaries.map(t => cashierWindow(t, now, day.utcOffsetMinutes).end));
      timer = setTimeout(tick, Math.max(1, next - now));
    };
    const apply = (value, save) => {
      settings = businessSettings(value);
      configureBusinessDay(settings);
      if (save) {
        try { localStorage.setItem(clockKey(point), JSON.stringify(settings)); }
        catch { /* The in-memory clock is still usable. */ }
      }
      tick();
    };
    const load = async () => {
      const request = ++revision;
      try {
        const result = await get(endpoint, { dataAccountId: point, cache: "no-store" });
        if (active && request === revision) apply(validateProfileSetting(endpoint, result), true);
      } catch {
        if (!active || request !== revision || settings) return;
        const cached = cachedBusinessDay(point);
        if (cached) {
          apply(cached, false);
          window.notify?.("Использую последние настройки кассового дня этой точки.", "warning");
        } else {
          // Keep the register usable, but never invent a midnight cutoff
          // or display the previous point's dates as the current totals.
          configureBusinessDay();
          setSnapshot({ point, token, day: { unavailable: true, retry: load } });
          window.notify?.("Не удалось загрузить время сброса. Итоги дня временно недоступны.", "warning");
        }
      }
    };
    const refresh = () => {
      if (!document.hidden) {
        tick();
        load();
      }
    };
    const saved = event => {
      if (String(event.detail?.point) !== String(point)) return;
      ++revision;
      apply(event.detail.settings, true);
    };
    const storage = event => {
      if (event.key !== clockKey(point)) return;
      const cached = cachedBusinessDay(point);
      if (!cached) return;
      ++revision;
      apply(cached, false);
    };
    load();
    const interval = setInterval(refresh, 60000);
    window.addEventListener("sales-business-day-change", saved);
    window.addEventListener("storage", storage);
    window.addEventListener("focus", tick);
    window.addEventListener("pageshow", tick);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      active = false;
      clearInterval(interval);
      clearTimeout(timer);
      window.removeEventListener("sales-business-day-change", saved);
      window.removeEventListener("storage", storage);
      window.removeEventListener("focus", tick);
      window.removeEventListener("pageshow", tick);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [point, token]);
  return snapshot?.point === point && snapshot?.token === token ? snapshot?.day : null;
}
