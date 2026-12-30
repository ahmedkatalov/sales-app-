import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Search, X } from "lucide-react";
import { useMediaQuery } from "../hooks/useMediaQuery";
import "./Select.css";

const compact = "(max-width: 760px), (pointer: coarse)";
const fold = text => text.trim().toLocaleLowerCase("ru").replaceAll("ё", "е");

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
// and change events. The touch trigger never opens the OS picker over the sheet.
export default function Select({ className = "", children, ...props }) {
  const mobile = useMediaQuery(compact) && typeof HTMLDialogElement !== "undefined" &&
    !!HTMLDialogElement.prototype.showModal && !props.multiple && !props.size;
  const source = useRef(null);
  const trigger = useRef(null);
  const [caption, setCaption] = useState("");
  const [title, setTitle] = useState("");
  const [choices, setChoices] = useState(null);
  const [invalid, setInvalid] = useState(false);
  const css = ("ui-select " + className).trim();
  const open = !!title && mobile && !props.disabled;
  const id = useId();
  useLayoutEffect(() => {
    if (!mobile || props.disabled) setTitle("");
    if (!open) setChoices(null);
    if (!mobile) return;
    const field = source.current;
    setCaption(field.selectedOptions[0]?.label || "Выберите вариант");
    if (field.validity.valid) setInvalid(false);
    if (open) {
      setChoices(Array.from(field.options, option => ({
        index: option.index, value: option.value, label: option.label,
        selected: option.selected, disabled: option.matches(":disabled"),
      })));
    }
  }, [mobile, props.disabled, props.value, children, open]);
  if (!mobile) return <select {...props} className={css}>{children}</select>;

  const show = () => {
    if (trigger.current?.getClientRects().length) setTitle(fieldName(trigger.current));
  };
  const choose = choice => {
    const field = source.current;
    const option = field.options[choice.index];
    if (!option || option.value !== choice.value || option.matches(":disabled") || field.matches(":disabled")) return;
    setTitle("");
    if (option.selected) return;
    field.selectedIndex = choice.index;
    field.dispatchEvent(new Event("change", { bubbles: true }));
  };

  return <>
    <button ref={trigger} className={css} style={props.style} type="button" id={props.id}
      title={props.title || caption} disabled={props.disabled} aria-haspopup="dialog" aria-expanded={open}
      aria-label={props["aria-label"]} aria-labelledby={props["aria-labelledby"]} aria-describedby={props["aria-describedby"]}
      aria-description={caption} aria-invalid={invalid || props["aria-invalid"]} aria-controls={open ? id : undefined}
      onClick={show} onKeyDown={e => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); show(); }
      }}>{caption}</button>
    <select {...props} ref={source} id={undefined} className="ui-select-source" hidden aria-hidden="true" tabIndex={-1}
      onInvalid={event => {
        event.preventDefault();
        setInvalid(true);
        const first = event.currentTarget.form?.querySelector("input:invalid, select:invalid, textarea:invalid");
        if ((!first || first === event.currentTarget) && !document.querySelector("dialog.ui-picker[open]")) show();
      }}>{children}</select>
    {open && choices && createPortal(<Picker id={id} title={title} choices={choices} onChoose={choose}
      onClose={() => setTitle("")} trigger={trigger} invalid={invalid} />, document.body)}
  </>;
}

function Picker({ id, title, choices, onChoose, onClose, trigger, invalid }) {
  const dialog = useRef(null);
  const list = useRef(null);
  const [query, setQuery] = useState("");
  const search = choices.length >= 8;
  const selectedIndex = choices.findIndex(option => option.selected);
  const term = search ? fold(query) : "";
  const visible = term ? choices.filter(option => fold(option.label).includes(term)) : choices;

  useLayoutEffect(() => {
    const el = dialog.current;
    const button = trigger.current;
    const viewport = window.visualViewport;
    const resize = () => {
      el.style.setProperty("--picker-height", (viewport?.height ?? window.innerHeight) + "px");
      el.style.setProperty("--picker-top", (viewport?.offsetTop ?? 0) + "px");
    };
    resize();
    el.showModal();
    el.querySelector("h2").focus({ preventScroll: true });
    viewport?.addEventListener("resize", resize);
    viewport?.addEventListener("scroll", resize);
    return () => {
      viewport?.removeEventListener("resize", resize);
      viewport?.removeEventListener("scroll", resize);
      el.close();
      if (button?.isConnected) button.focus({ preventScroll: true });
    };
  }, [trigger]);

  useLayoutEffect(() => {
    const selected = list.current.querySelector('[aria-pressed="true"]');
    list.current.scrollTop = !term && selected ? selected.offsetTop - (list.current.clientHeight - selected.offsetHeight) / 2 : 0;
  }, [term, choices.length, selectedIndex]);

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
    const items = [...list.current.querySelectorAll("button:enabled")];
    const index = items.indexOf(event.target);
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
          <span>{option.label}</span>{option.selected && <Check size={19} aria-hidden="true" />}
        </button>)}
        {!visible.length && <p role="status">{term ? "Ничего не найдено" : "Нет доступных вариантов"}</p>}
      </div>
    </div>
  </dialog>;
}
