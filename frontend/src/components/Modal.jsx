import { useCallback, useEffect, useId, useRef } from "react";
import { X } from "lucide-react";
import useDialogFocus from "../utils/useDialogFocus";
import "./Modal.css";

// legacyLight адаптирует старые формы со светлыми utility-классами к текущей теме.
// Новые формы на семантических токенах используют legacyLight={false}.
// zIndex — для случая «модалка над модалкой» (напр. добавление карты поверх
// окна оплаты). По умолчанию 50; вложенной передаём больше, чтобы она была сверху.
export default function Modal({ title, section, children, footer, wide, onClose, legacyLight = true, zIndex }) {
  const overlayRef = useRef(null);
  const panelRef = useRef(null);
  const headingId = useId();
  const isTopLayer = useCallback(() => {
    let top = null;
    let topZ = -Infinity;
    for (const overlay of document.querySelectorAll(".app-modal-overlay")) {
      if (!overlay.getClientRects().length) continue;
      const z = Number(getComputedStyle(overlay).zIndex) || 0;
      if (z >= topZ) {
        top = overlay;
        topZ = z;
      }
    }
    return top === overlayRef.current;
  }, []);
  useDialogFocus(panelRef, true, undefined, isTopLayer);

  // Mobile keyboards can shrink only the visual viewport, leaving 100dvh unchanged.
  useEffect(() => {
    const viewport = window.visualViewport;
    const overlay = overlayRef.current;
    if (!viewport || !overlay) return;
    let frame;
    const fit = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const reduced = viewport.scale === 1 && viewport.height < window.innerHeight - 60;
        if (!reduced) {
          overlay.style.removeProperty("--modal-height");
          overlay.style.removeProperty("--modal-top");
          overlay.removeAttribute("data-compact");
          return;
        }
        overlay.style.setProperty("--modal-height", viewport.height + "px");
        overlay.style.setProperty("--modal-top", viewport.offsetTop + "px");
        overlay.toggleAttribute("data-compact", viewport.height < 500);
        const focused = document.activeElement;
        if (!overlay.contains(focused) || !focused.matches("input, textarea")) return;
        const body = focused.closest(".app-modal-body");
        if (!body) return;
        const bounds = body.getBoundingClientRect();
        const rect = focused.getBoundingClientRect();
        if (rect.bottom > bounds.bottom) body.scrollTop += rect.bottom - bounds.bottom + 8;
        else if (rect.top < bounds.top) body.scrollTop -= bounds.top - rect.top + 8;
      });
    };
    fit();
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
    };
  }, []);

  useEffect(() => {
    if (!onClose) return;
    const onKey = (event) => {
      if (event.key === "Escape" && isTopLayer()) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, isTopLayer]);

  // Пока открыта модалка — прячем нижнюю панель и install-баннер (иначе их кнопки
  // перекрывают кнопки модалки снизу). Счётчик — на случай вложенных модалок.
  useEffect(() => {
    window.__modalOpenCount = (window.__modalOpenCount || 0) + 1;
    document.body.classList.add("modal-open");
    return () => {
      window.__modalOpenCount = Math.max(0, (window.__modalOpenCount || 1) - 1);
      if (window.__modalOpenCount === 0) document.body.classList.remove("modal-open");
    };
  }, []);

  const handleBackdrop = (e) => {
    if (onClose && e.target === e.currentTarget) onClose();
  };

  return (
    <div
      ref={overlayRef}
      className="app-modal-overlay fixed inset-0 z-50 overflow-y-auto"
      style={zIndex ? { zIndex } : undefined}
      onClick={handleBackdrop}
    >
      <div
        className="app-modal-align"
        onClick={handleBackdrop}
      >
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={headingId}
          tabIndex={-1}
          className={`smart-modal-panel ${legacyLight ? "legacy-light" : ""} flex w-full flex-col overflow-hidden rounded-3xl ${
            wide ? "max-w-[760px]" : "max-w-[460px]"
          }`}
        >
          <div className="app-modal-heading">
            <div className="min-w-0">
              {section && <p>{section}</p>}
              <h2 id={headingId}>{title}</h2>
            </div>
            {onClose && (
              <button type="button" onClick={onClose} aria-label="Закрыть" className="app-modal-close">
                <X size={20} />
              </button>
            )}
          </div>

          <div className="app-modal-body">
            {children}
          </div>
          {footer && <div className="app-modal-footer">{footer}</div>}
        </div>
      </div>
    </div>
  );
}
