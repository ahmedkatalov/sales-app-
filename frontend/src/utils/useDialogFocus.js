import { useEffect } from "react";

// Keep keyboard navigation inside an open sheet and return focus on close.
export default function useDialogFocus(rootRef, active, selector, isActiveLayer) {
  useEffect(() => {
    if (!active) return;
    const panel = selector ? rootRef.current?.querySelector(selector) : rootRef.current;
    if (!panel) return;
    const previous = document.activeElement;
    const focusable = () => [...panel.querySelectorAll('button, a[href], input, textarea, select, summary, [tabindex="0"]')]
      .filter(element => !element.matches(':disabled') && element.tabIndex >= 0 && element.getClientRects().length);
    if ((!isActiveLayer || isActiveLayer()) && !panel.contains(document.activeElement)) {
      const elements = focusable();
      // На телефоне поиск не должен открывать клавиатуру поверх списка.
      const preferred = window.matchMedia?.("(pointer: fine)").matches
        ? elements.find(element => element.hasAttribute("data-initial-focus"))
        : panel.hasAttribute("tabindex") && panel;
      (preferred || elements[0] || panel).focus({ preventScroll: true });
    }
    const onKey = (event) => {
      if (event.key !== "Tab" || (isActiveLayer && !isActiveLayer())) return;
      const elements = focusable();
      const first = elements[0], last = elements[elements.length - 1];
      if (!first) { event.preventDefault(); return; }
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panel || !panel.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      queueMicrotask(() => {
        if ((panel.contains(document.activeElement) || document.activeElement === document.body) && previous?.isConnected && previous.getClientRects().length) {
          previous.focus({ preventScroll: true });
        }
      });
    };
  }, [rootRef, active, selector, isActiveLayer]);
}
