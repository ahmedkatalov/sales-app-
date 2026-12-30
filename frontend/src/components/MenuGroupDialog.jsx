import { useId, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { post } from "../api";
import Modal from "./Modal";
import Select from "./Select";
import "./ProductEditor.css";

// Creating a section inside the category dialog keeps the typed category name.
export default function MenuGroupDialog({ kind, types, initialTypeId, onGroupAdded, onComplete, onClose }) {
  const id = useId();
  const [typeId, setTypeId] = useState(String(initialTypeId || (types.length === 1 ? types[0].id : "")));
  const [name, setName] = useState("");
  const [sectionName, setSectionName] = useState("");
  const [addingSection, setAddingSection] = useState(!types.length);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const category = kind === "folder";
  const needsSection = category && addingSection;

  const create = async (group, data) => {
    const created = await post(group === "type" ? "/product-types" : "/product-categories", data);
    if (!created?.id) throw new Error("Не удалось получить созданную запись");
    onGroupAdded(group, created);
    return created;
  };

  const submit = async event => {
    event.preventDefault();
    if (saving.current) return;
    if (needsSection && !sectionName.trim()) return setError("Введите название раздела");
    if (category && !needsSection && !typeId) return setError("Выберите раздел");
    if (!name.trim()) return setError(category ? "Введите название категории" : "Введите название раздела");
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      let parent = Number(typeId);
      if (needsSection) {
        const created = await create("type", { name: sectionName.trim() });
        parent = created.id;
        setTypeId(String(parent));
        setSectionName("");
        setAddingSection(false);
      }
      const result = await create(kind, { name: name.trim(), ...(category && { typeId: parent }) });
      onComplete(result);
    } catch (e) {
      setError(e?.message || "Не удалось сохранить. Попробуйте ещё раз.");
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  return <Modal title={category ? "Новая категория" : "Новый раздел"} legacyLight={false} onClose={busy ? undefined : onClose}
    footer={<div className="product-actions">
      <button type="button" disabled={busy} onClick={onClose}>Отмена</button>
      <button type="submit" form={id} disabled={busy}>{busy ? "Сохраняю…" : "Создать"}</button>
    </div>}>
    <form id={id} className="menu-group-form" onSubmit={submit} onChange={() => setError("")}>
      <fieldset className="product-form" disabled={busy}>
        {category && <div>
          <div className="product-caption">
            <label htmlFor={id + "-section"}>{needsSection ? "Новый раздел" : "Раздел"}</label>
            {types.length > 0 && <button type="button" onClick={() => { setAddingSection(!addingSection); setError(""); }}>
              {needsSection ? "Выбрать из списка" : <><Plus size={15}/>Новый раздел</>}
            </button>}
          </div>
          {needsSection
            ? <input id={id + "-section"} className="product-input" value={sectionName} onChange={e => setSectionName(e.target.value)}
                placeholder="Например, Бар" data-initial-focus />
            : <Select id={id + "-section"} value={typeId} onChange={e => setTypeId(e.target.value)} className="product-input">
                <option value="">Выберите раздел</option>
                {types.map(type => <option key={type.id} value={type.id}>{type.name}</option>)}
              </Select>}
        </div>}
        <label className="product-field">
          {category ? "Название категории" : "Название раздела"}
          <input className="product-input" value={name} onChange={e => setName(e.target.value)}
            placeholder={category ? "Например, Горячий кофе" : "Например, Бар"} data-initial-focus />
        </label>
        {error && <p className="product-error" role="alert">{error}</p>}
      </fieldset>
    </form>
  </Modal>;
}
