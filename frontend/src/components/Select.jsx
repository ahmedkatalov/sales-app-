import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, LockKeyhole, Search, X } from "lucide-react";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { selectPosition } from "../utils/selectPosition";
import "./Select.css";

const compact = "(max-width: 760px), (pointer: coarse), (max-height: 500px)";
const fold = text => text.trim().toLocaleLowerCase("ru").replaceAll("ё", "е");
const typing = event => !event.ctrlKey && !event.altKey && !event.metaKey && event.key.length === 1 && event.key !== " ";

function fieldName(button) {
  const name = button.getAttribute("aria-label");
  if (name) return name;
  const labelledBy = button.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy.split(/\s+/).map(key => document.getElementById(key)?.textContent).join(" ").trim();
    if (text) return text;
  }
  const label = button.labels?.[0]?.cloneNode(true);
  label?.querySelectorAll("button, select, svg, small, input").forEach(el => el.remove());
  return label?.textContent.trim() || "Выберите вариант";
}

// Keep the real control as the source of option labels, values, validation
// and change events. Only the picker layout depends on the device.
export default function Select({ className = "", children, renderValue, variant, ...props }) {
  const enhanced = typeof HTMLDialogElement !== "undefined" &&
    !!HTMLDialogElement.prototype.showModal && !props.multiple && !props.size;
  const source = useRef(null);
  const trigger = useRef(null);
  const [caption, setCaption] = useState("");
  const [picker, setPicker] = useState(null);
  const close = useCallback(() => setPicker(null), []);
  const [choices, setChoices] = useState(null);
  const [invalid, setInvalid] = useState(false);
  const css = ("ui-select " + className).trim();
  const open = !!picker && enhanced && !props.disabled;
  const id = useId();
  useLayoutEffect(() => {
    if (!enhanced || props.disabled) close();
    if (!open) setChoices(null);
    if (!enhanced) return;
    const field = source.current;
    setCaption(field.selectedOptions[0]?.label || "Выберите вариант");
    if (field.validity.valid) setInvalid(false);
    if (open) {
      setChoices(Array.from(field.options, option => ({
        index: option.index, value: option.value, label: option.label,
        selected: option.selected, disabled: option.matches(":disabled"), note: option.dataset.note,
        placeholder: option.hasAttribute("data-placeholder"),
      })));
    }
  }, [enhanced, props.disabled, props.value, children, open, close]);
  if (!enhanced) return <select {...props} className={css}>{children}</select>;

  const show = (initial = "", keyboard = true) => {
    if (trigger.current?.getClientRects().length) setPicker({ title: fieldName(trigger.current), initial, keyboard });
  };
  const choose = choice => {
    const field = source.current;
    const option = field.options[choice.index];
    if (!option || option.value !== choice.value || option.matches(":disabled") || field.matches(":disabled")) return;
    close();
    if (option.selected) return;
    field.selectedIndex = choice.index;
    field.dispatchEvent(new Event("change", { bubbles: true }));
  };

  return <>
    <button ref={trigger} className={css} style={props.style} type="button" id={props.id}
      title={props.title || caption} disabled={props.disabled} aria-haspopup="dialog" aria-expanded={open}
      aria-label={props["aria-label"]} aria-labelledby={props["aria-labelledby"]} aria-describedby={props["aria-describedby"]}
      aria-description={caption} aria-invalid={invalid || props["aria-invalid"]} aria-controls={open ? id : undefined}
      onClick={e => show("", e.detail === 0)} onKeyDown={e => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); show(); }
        if (typing(e) && !e.nativeEvent.isComposing) { e.preventDefault(); show(e.key); }
      }}>{renderValue ? renderValue(caption) : caption}</button>
    <select {...props} ref={source} id={undefined} className="ui-select-source" hidden aria-hidden="true" tabIndex={-1}
      onInvalid={event => {
        event.preventDefault();
        setInvalid(true);
        const first = event.currentTarget.form?.querySelector("input:invalid, select:invalid, textarea:invalid");
        if ((!first || first === event.currentTarget) && !document.querySelector("dialog.ui-picker[open]")) show();
      }}>{children}</select>
    {open && choices && createPortal(<Picker id={id} {...picker} choices={choices} onChoose={choose}
      onClose={close} trigger={trigger} variant={variant} invalid={invalid} />, document.body)}
  </>;
}

function Picker({ id, title, initial, keyboard, choices, onChoose, onClose, trigger, variant, invalid }) {
  const dialog = useRef(null);
  const list = useRef(null);
  const floating = !useMediaQuery(compact);
  const [query, setQuery] = useState(initial);
  const search = choices.length >= 8 || !!initial;
  const cashier = variant === "cashier";
  const selectedIndex = choices.findIndex(option => option.selected);
  const term = search ? fold(query) : "";
  const visible = term ? choices.filter(option => fold(option.label).includes(term)) : choices;

  useLayoutEffect(() => {
    const el = dialog.current;
    const button = trigger.current;
    const panel = el.querySelector(".ui-picker-panel");
    const viewport = window.visualViewport;
    let anchor;
    const resize = () => {
      el.style.setProperty("--picker-height", (viewport?.height ?? window.innerHeight) + "px");
      el.style.setProperty("--picker-top", (viewport?.offsetTop ?? 0) + "px");
      if (!button.getClientRects().length) { onClose(); return; }
      if (!floating) return;
      anchor = button.getBoundingClientRect();
      // Measuring at natural height can clamp the scroll position in WebKit.
      const scrollTop = list.current.scrollTop;
      panel.style.setProperty("--picker-width", anchor.width + "px");
      panel.style.removeProperty("--picker-limit");
      const pos = selectPosition(anchor, el.getBoundingClientRect(), panel.getBoundingClientRect());
      panel.style.setProperty("--picker-left", pos.left + "px");
      panel.style.setProperty("--picker-y", pos.top + "px");
      panel.style.setProperty("--picker-limit", pos.maxHeight + "px");
      list.current.scrollTop = scrollTop;
    };
    el.showModal();
    resize();
    const target = floating && (el.querySelector("input") || (keyboard &&
      (list.current.querySelector('[aria-pressed="true"]:enabled') || list.current.querySelector("button:enabled"))));
    (target || el.querySelector("h2")).focus({ preventScroll: true });
    const observer = new ResizeObserver(resize);
    observer.observe(button);
    if (floating) observer.observe(panel);
    const handleScroll = event => {
      // Programmatic scrolling into view may deliver its last event after the click.
      if (!anchor || el.contains(event.target)) return;
      const rect = button.getBoundingClientRect();
      if (Math.abs(rect.top - anchor.top) >= 1 || Math.abs(rect.left - anchor.left) >= 1) onClose();
    };
    if (floating) document.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", resize);
    viewport?.addEventListener("resize", resize);
    viewport?.addEventListener("scroll", resize);
    return () => {
      observer.disconnect();
      document.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", resize);
      viewport?.removeEventListener("resize", resize);
      viewport?.removeEventListener("scroll", resize);
      el.close();
      if (button?.isConnected) button.focus({ preventScroll: true });
    };
  }, [trigger, floating, keyboard, onClose]);

  useLayoutEffect(() => {
    const selected = list.current.querySelector('[aria-pressed="true"]');
    list.current.scrollTop = !term && selected ? selected.offsetTop - (list.current.clientHeight - selected.offsetHeight) / 2 : 0;
  }, [term, choices.length, selectedIndex, floating]);

  function handleKey(event) {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") { event.preventDefault(); onClose(); return; }
    if (event.key === "Tab") {
      const buttons = dialog.current.querySelectorAll("button:enabled,input");
      if (event.shiftKey && (event.target === buttons[0] || event.target.tagName === "H2")) { event.preventDefault(); buttons[buttons.length - 1].focus(); }
      else if (!event.shiftKey && event.target === buttons[buttons.length - 1]) { event.preventDefault(); buttons[0].focus(); }
      return;
    }
    if (event.target.tagName === "INPUT" && !["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
    const items = [...list.current.querySelectorAll("button:enabled")];
    const index = items.indexOf(event.target);
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      items.at(event.key === "Home" ? 0 : -1)?.focus();
    }
    if (typing(event)) {
      event.preventDefault();
      const input = dialog.current.querySelector("input");
      if (input) {
        input.focus();
        setQuery(query + event.key);
      } else {
        const order = [...items.slice(index + 1), ...items.slice(0, index + 1)];
        order.find(item => fold(item.textContent).startsWith(fold(event.key)))?.focus();
      }
    }
    if (event.key === "Enter" && event.target.tagName === "INPUT") {
      event.preventDefault();
      if (items.length === 1) items[0].click();
      else items[0]?.focus();
    }
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? Math.min(items.length - 1, index + 1) : index < 0 ? items.length - 1 : Math.max(0, index - 1);
      items[next]?.focus();
    }
  }
  return <dialog ref={dialog} id={id} className="ui-picker" aria-labelledby={id + "-title"}
    data-floating={floating || undefined} data-variant={variant}
    onCancel={onClose} onKeyDown={handleKey} onClick={event => {
      event.stopPropagation();
      if (event.target === event.currentTarget) onClose();
    }}>
    <div className="ui-picker-panel" data-searchable={search || undefined}>
      <header>
        <h2 id={id + "-title"} tabIndex={-1}>{title}</h2>
        <button type="button" className="ui-picker-close" aria-label="Закрыть список" onClick={onClose}><X size={20} /></button>
      </header>
      {search && <label className="ui-picker-search"><Search size={18} aria-hidden="true" />
        <input type="search" value={query} aria-label="Поиск по списку" placeholder="Поиск по списку"
          autoComplete="off" onChange={event => setQuery(event.target.value)} />
      </label>}
      {invalid && <p role="alert">Выберите значение</p>}
      <div className="ui-picker-options" ref={list}>
        {visible.map(option => <button key={option.index} type="button" aria-pressed={option.selected}
          disabled={option.disabled} onClick={() => onChoose(option)}>
          <span>{option.label}
            {cashier && option.selected && !option.disabled && !option.placeholder && <small>Сейчас за кассой</small>}
            {option.note && !option.selected && <small>{cashier && <LockKeyhole size={13} aria-hidden="true" />}{option.note}</small>}
          </span>
          {option.selected && <Check size={18} aria-hidden="true" />}
        </button>)}
        {!visible.length && <p role="status">{term ? "Ничего не найдено" : "Нет доступных вариантов"}</p>}
      </div>
    </div>
  </dialog>;
}
