import { useEffect, useState } from "react";
import { Download, Share, X } from "lucide-react";
import { isStandalone, isIOSSafari, canPromptInstall, promptInstall } from "../pwa";

const DISMISS_KEY = "okvion_pwa_dismissed";
const COOLDOWN = 14 * 24 * 60 * 60 * 1000; // не надоедаем: 14 дней после закрытия

function recentlyDismissed() {
  try {
    const t = Number(localStorage.getItem(DISMISS_KEY) || 0);
    return t && Date.now() - t < COOLDOWN;
  } catch {
    return false;
  }
}

export default function InstallPrompt() {
  const [available, setAvailable] = useState(canPromptInstall());
  const [visible, setVisible] = useState(false);
  const ios = isIOSSafari();

  useEffect(() => {
    if (isStandalone() || recentlyDismissed()) return;
    const onInstallable = (e) => {
      setAvailable(!!e.detail?.available);
      if (e.detail?.available) setVisible(true);
    };
    const onInstalled = () => setVisible(false);
    window.addEventListener("pwa:installable", onInstallable);
    window.addEventListener("pwa:installed", onInstalled);
    // iOS не шлёт beforeinstallprompt — показываем подсказку сами, с задержкой
    const t = ios ? setTimeout(() => setVisible(true), 1500) : null;
    return () => {
      if (t) clearTimeout(t);
      window.removeEventListener("pwa:installable", onInstallable);
      window.removeEventListener("pwa:installed", onInstalled);
    };
  }, [ios]);

  if (isStandalone() || !visible) return null;
  if (!ios && !available) return null; // на Android показываем только когда система готова

  const dismiss = () => {
    try { localStorage.setItem(DISMISS_KEY, String(Date.now())); } catch { /* ignore */ }
    setVisible(false);
  };

  const install = async () => {
    const res = await promptInstall();
    if (res.outcome === "dismissed") dismiss();
    else setVisible(false);
  };

  return (
    <div className="hide-on-modal pointer-events-none fixed inset-x-0 bottom-0 z-[60] p-3 sm:p-4"
      style={{ paddingBottom: "calc(var(--nav-h, 0px) + env(safe-area-inset-bottom, 0px) + 12px)" }}>
      <div className="animate-toast pointer-events-auto relative mx-auto max-w-sm ui-panel p-4 [box-shadow:var(--ui-shadow-float)]">
        <button onClick={dismiss} aria-label="Закрыть" title="Закрыть"
          className="absolute right-1.5 top-1.5 inline-flex h-9 w-9 items-center justify-center rounded-[var(--ui-radius)] text-[var(--text-muted)] transition hover:bg-[var(--surface-hover)]">
          <X size={18} />
        </button>

        <div className="flex items-start gap-3 pr-8">
          <Download size={22} className="mt-1 shrink-0 text-[var(--text-muted)]" aria-hidden="true" />
          <div className="min-w-0">
            {ios ? (
              <>
                <p className="text-sm font-semibold">Установить Okvion Sales</p>
                <p className="mt-1 text-xs leading-snug text-[var(--text-muted)]">
                  Нажмите <Share size={14} className="inline-block" aria-hidden="true" /> «Поделиться», затем «На&nbsp;экран „Домой“».
                </p>
              </>
            ) : (
              <>
                <p className="text-sm font-semibold">Установить приложение</p>
                <p className="mt-1 text-xs leading-snug text-[var(--text-muted)]">
                  Открывайте кассу с домашнего экрана.
                </p>
              </>
            )}
          </div>
        </div>

        {!ios && (
          <button onClick={install}
            className="mt-3 w-full rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold  transition active:scale-95 hover:from-blue-500 hover:to-blue-400">
            Установить
          </button>
        )}
      </div>
    </div>
  );
}
