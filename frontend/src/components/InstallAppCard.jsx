import { useEffect, useState } from "react";
import { Download, Check, Share } from "lucide-react";
import { isStandalone, isIOS, canPromptInstall, promptInstall } from "../pwa";

// Постоянная точка установки приложения (в Настройках) — доступна всегда,
// в отличие от всплывающего баннера. На Android — реальная установка,
// на iOS — инструкция «Поделиться → На экран Домой».
export default function InstallAppCard() {
  const [standalone] = useState(isStandalone());
  const [available, setAvailable] = useState(canPromptInstall());
  const [installing, setInstalling] = useState(false);
  const ios = isIOS();

  useEffect(() => {
    const onInstallable = (e) => setAvailable(!!e.detail?.available);
    const onInstalled = () => setAvailable(false);
    window.addEventListener("pwa:installable", onInstallable);
    window.addEventListener("pwa:installed", onInstalled);
    return () => {
      window.removeEventListener("pwa:installable", onInstallable);
      window.removeEventListener("pwa:installed", onInstalled);
    };
  }, []);

  const install = async () => {
    setInstalling(true);
    try { await promptInstall(); } finally { setInstalling(false); }
  };

  return (
    <div className="pr-install-row">
      <span className="pr-avatar">{standalone ? <Check size={19} aria-hidden="true" /> : <Download size={19} aria-hidden="true" />}</span>
      <div>
        <strong>{standalone ? "Приложение установлено" : "Установить приложение"}</strong>
        {!standalone && (ios
          ? <p>В Safari нажмите <Share size={14} aria-hidden="true" /> «Поделиться», затем «На экран „Домой“».</p>
          : <p>{available ? "Запускайте кассу с домашнего экрана." : "В Chrome откройте меню и выберите «Установить приложение»."}</p>)}
      </div>
      {!standalone && !ios && available && <button type="button" onClick={install} disabled={installing} className="pr-button">
        {installing ? "Устанавливаем…" : "Установить"}
      </button>}
    </div>
  );
}
