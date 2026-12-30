import { useCallback, useEffect, useState } from "react";
import { get, getCashierTime, getCurrentProfile, getSession, saveCashierTime, setCurrentProfile } from "../api";
import { cashierTime, cashierWindow } from "../utils/cashierClock";
import { cashierChoices } from "../utils/profile";

const EMPTY = [];

// Refresh in place. A daily handover must not unmount the POS, clear its
// cart or close the cash shift and change the amount in the drawer.
export default function useCashierRoster(session, point, setProfile, utcOffsetMinutes) {
  const [roster, setRoster] = useState(null);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(n => n + 1), []);
  const user = session?.id, token = session?.token;
  const scope = user && point ? user + "/" + point : "";
  const current = scope && roster?.scope === scope && roster.token === token ? roster : null;
  const resetTime = current?.resetTime || getCashierTime(point);

  useEffect(() => {
    if (!scope) return;
    let active = true;
    let loading = false;
    let ready = false;
    const load = async () => {
      if (loading || document.hidden) return;
      loading = true;
      try {
        const opts = { dataAccountId: point };
        const [items, settings] = await Promise.all([get("/employees", opts), get("/settings/cashier", opts)]);
        if (!active || getSession()?.token !== token) return;
        if (!Array.isArray(items) || !settings?.resetTime || cashierTime(settings.resetTime) !== settings.resetTime) {
          throw new Error("Не удалось получить кассы и время выбора.");
        }
        saveCashierTime(point, settings.resetTime);
        const selected = getCurrentProfile();
        const match = selected && items.find(e => e.id === selected.id);
        if (selected && (!match || match.name !== selected.name || match.hasPassword !== selected.hasPassword)) {
          setCurrentProfile(null);
        } else {
          setProfile(selected);
        }
        ready = true;
        setRoster({ scope, token, items: cashierChoices(items), resetTime: settings.resetTime, error: "", revision });
      } catch (error) {
        if (active && !ready) setRoster({ scope, token, items: EMPTY, error: error.message || "Не удалось загрузить кассы.", revision });
      } finally {
        loading = false;
      }
    };
    load();
    // An owner can change the time or the allowed profiles on another device.
    const interval = setInterval(load, 60000);
    window.addEventListener("sales-cashiers-change", refresh);
    window.addEventListener("online", load);
    document.addEventListener("visibilitychange", load);
    return () => {
      active = false;
      clearInterval(interval);
      window.removeEventListener("sales-cashiers-change", refresh);
      window.removeEventListener("online", load);
      document.removeEventListener("visibilitychange", load);
    };
  }, [scope, point, token, revision, refresh, setProfile]);

  useEffect(() => {
    if (!scope) return;
    let timer;
    const sync = () => {
      clearTimeout(timer);
      if (getSession()?.token !== token) return;
      setProfile(getCurrentProfile());
      const now = Date.now();
      timer = setTimeout(sync, Math.max(1, cashierWindow(resetTime, now, utcOffsetMinutes).end - now));
    };
    const storage = e => {
      if (e.key === "sales_app_profile" || e.key === "sales_app_cashier_time_" + point) sync();
    };
    sync();
    window.addEventListener("storage", storage);
    window.addEventListener("focus", sync);
    window.addEventListener("pageshow", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("storage", storage);
      window.removeEventListener("focus", sync);
      window.removeEventListener("pageshow", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [scope, point, token, resetTime, setProfile, utcOffsetMinutes]);

  return {
    items: current?.items || EMPTY, resetTime, refresh,
    loading: !current || current.revision !== revision, error: current?.error || "",
  };
}
