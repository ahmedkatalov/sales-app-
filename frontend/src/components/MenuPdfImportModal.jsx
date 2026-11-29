import { useMemo, useState } from "react";
import { FileText, Upload, Check, AlertTriangle, Loader2, ChevronDown } from "lucide-react";
import Modal from "./Modal";
import { post } from "../api";
import { extractPdfLines, parseMenuLines } from "../utils/menuPdf";

// Импорт меню кухни из PDF: извлекаем текст (pdf.js) → парсим категории/блюда/состав
// → показываем превью → отправляем на /menu/import. Всё детерминированно, без ИИ.
export default function MenuPdfImportModal({ onClose, onImported }) {
  const [fileName, setFileName] = useState("");
  const [parsing, setParsing] = useState(false);
  const [parsed, setParsed] = useState(null);
  const [error, setError] = useState("");
  const [createWh, setCreateWh] = useState(false);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState(null);
  const [open, setOpen] = useState({});

  const stats = useMemo(() => {
    if (!parsed) return { cats: 0, dishes: 0, ings: 0 };
    let dishes = 0, ings = 0;
    for (const c of parsed.categories) {
      dishes += c.dishes.length;
      for (const d of c.dishes) ings += d.recipe.length;
    }
    return { cats: parsed.categories.length, dishes, ings };
  }, [parsed]);

  const onFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(""); setResult(null); setParsed(null); setFileName(file.name); setParsing(true);
    try {
      const lines = await extractPdfLines(file);
      const res = parseMenuLines(lines);
      if (!res.categories.length) {
        setError("Не удалось распознать меню в этом PDF. Нужен текстовый PDF (не скан-картинка) в формате «Меню — состав блюд».");
      } else {
        setParsed(res);
      }
    } catch (err) {
      setError(err?.message || "Не удалось прочитать PDF");
    } finally {
      setParsing(false);
    }
  };

  const doImport = async () => {
    if (!parsed || importing) return;
    setImporting(true); setError("");
    try {
      const r = await post("/menu/import", {
        defaultType: "Кухня",
        createWarehouseItems: createWh,
        categories: parsed.categories.map((c) => ({
          name: c.name,
          dishes: c.dishes.map((d) => ({ name: d.name, recipe: d.recipe })),
        })),
      });
      setResult(r);
      onImported?.();
    } catch (err) {
      setError(err?.message || "Не удалось импортировать");
    } finally {
      setImporting(false);
    }
  };

  return (
    <Modal title="Импорт меню из PDF" section="Меню" wide onClose={onClose} legacyLight={false}>
      <div className="space-y-4">
        {/* Результат импорта */}
        {result ? (
          <div className="space-y-4">
            <div className="flex items-center gap-3 rounded-[var(--ui-radius-lg)] border border-(--border) bg-(--ui-field) p-4">
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--ui-radius-lg)] bg-(--ui-field) text-[color-mix(in_oklab,var(--color-emerald-400)_70%,var(--text))]">
                <Check size={22} strokeWidth={2.6} />
              </span>
              <div>
                <p className="text-base font-semibold text-(color:--text)">Импорт завершён</p>
                <p className="text-sm font-bold text-(color:--text-muted)">Меню обновлено</p>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
              {[
                ["Категорий создано", result.createdCategories],
                ["Уже было категорий", result.existingCategories],
                ["Блюд добавлено", result.createdDishes],
                ["Пропущено (дубли)", result.skippedDishes],
                ["Строк состава", result.recipeRows],
                ["Сырья на склад", result.createdWarehouseItems],
              ].map(([label, val]) => (
                <div key={label} className="rounded-[var(--ui-radius-lg)] border border-(--border) bg-(--surface) p-3">
                  <p className="text-xl font-semibold text-(color:--text)">{val ?? 0}</p>
                  <p className="text-[11px] font-bold leading-tight text-(color:--text-muted)">{label}</p>
                </div>
              ))}
            </div>
            <button onClick={onClose} className="w-full rounded-[var(--ui-radius-lg)] bg-(--ui-primary-bg) px-5 py-3 font-semibold text-(color:--ui-primary-ink) transition">
              Готово
            </button>
          </div>
        ) : (
          <>
            {/* Загрузка файла */}
            <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-[var(--ui-radius-lg)] border-2 border-dashed border-(--border) bg-(--surface) px-4 py-8 text-center transition hover:border-(--ui-accent) hover:bg-(--surface-hover)">
              <span className="flex h-12 w-12 items-center justify-center rounded-[var(--ui-radius-lg)] bg-(--brand-soft) text-(color:--ui-accent)">
                {parsing ? <Loader2 size={24} className="animate-spin" /> : <Upload size={24} strokeWidth={2.2} />}
              </span>
              <span className="text-sm font-semibold text-(color:--text)">{parsing ? "Читаю PDF…" : fileName || "Выберите PDF с меню"}</span>
              <span className="max-w-md text-xs font-bold leading-5 text-(color:--text-muted)">
                Формат «Меню — состав блюд»: категории, блюда и состав в граммах. Всё распознаётся на устройстве, без интернета.
              </span>
              <input type="file" accept="application/pdf,.pdf" onChange={onFile} className="hidden" disabled={parsing} />
            </label>

            {error && (
              <div className="flex items-start gap-2 rounded-[var(--ui-radius-lg)] border border-(--border) bg-(--ui-field) p-3">
                <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[color-mix(in_oklab,var(--color-rose-400)_70%,var(--text))]" />
                <p className="text-sm font-bold text-[color-mix(in_oklab,var(--color-rose-400)_70%,var(--text))]">{error}</p>
              </div>
            )}

            {/* Превью распознанного */}
            {parsed && (
              <>
                <div className="flex flex-wrap gap-2">
                  {[["категорий", stats.cats], ["блюд", stats.dishes], ["ингредиентов", stats.ings]].map(([l, v]) => (
                    <span key={l} className="rounded-full border border-(--border) bg-(--surface) px-3 py-1.5 text-xs font-semibold text-(color:--text)">
                      {v} <span className="font-bold text-(color:--text-muted)">{l}</span>
                    </span>
                  ))}
                </div>

                <div className="max-h-[38vh] space-y-2 overflow-y-auto pr-1">
                  {parsed.categories.map((c) => (
                    <div key={c.name} className="overflow-hidden rounded-[var(--ui-radius-lg)] border border-(--border) bg-(--surface)">
                      <button
                        type="button"
                        onClick={() => setOpen((o) => ({ ...o, [c.name]: !o[c.name] }))}
                        className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left transition hover:bg-(--surface-hover)"
                      >
                        <span className="flex items-center gap-2 font-semibold text-(color:--text)">
                          <FileText size={15} className="text-(color:--ui-accent)" /> {c.name}
                        </span>
                        <span className="flex items-center gap-2">
                          <span className="text-xs font-bold text-(color:--text-muted)">{c.dishes.length} блюд</span>
                          <ChevronDown size={16} className={`text-(color:--text-muted) transition ${open[c.name] ? "rotate-180" : ""}`} />
                        </span>
                      </button>
                      {open[c.name] && (
                        <div className="space-y-1.5 px-4 pb-3">
                          {c.dishes.map((d) => (
                            <div key={d.name} className="rounded-[var(--ui-radius)] bg-(--surface) px-3 py-2">
                              <p className="text-sm font-semibold text-(color:--text)">{d.name}</p>
                              <p className="mt-0.5 text-[11px] font-bold leading-snug text-(color:--text-muted)">
                                {d.recipe.map((r) => `${r.name} ${r.quantity}${r.unit}`).join(" · ") || "состав пуст"}
                              </p>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                <label className="flex cursor-pointer items-start gap-3 rounded-[var(--ui-radius-lg)] border border-(--border) bg-(--surface) p-3.5">
                  <input type="checkbox" checked={createWh} onChange={(e) => setCreateWh(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-(--ui-accent)" />
                  <span>
                    <span className="block text-sm font-semibold text-(color:--text)">Завести недостающее сырьё на складе</span>
                    <span className="block text-xs font-bold leading-snug text-(color:--text-muted)">
                      Создаст ингредиенты на складе с количеством 0 (потом проставите остатки и цены). Без галочки состав всё равно импортируется и свяжется с уже существующим сырьём.
                    </span>
                  </span>
                </label>

                <p className="text-xs font-bold leading-snug text-(color:--text-muted)">
                  Существующие категории пополнятся, повторные блюда не создаются. Цены блюд проставите вручную в меню.
                </p>

                <div className="flex gap-2.5">
                  <button onClick={onClose} className="rounded-[var(--ui-radius-lg)] border border-(--border) bg-(--surface) px-5 py-3 font-semibold text-(color:--text) transition hover:bg-(--surface-hover)">
                    Отмена
                  </button>
                  <button
                    onClick={doImport}
                    disabled={importing}
                    className="flex flex-1 items-center justify-center gap-2 rounded-[var(--ui-radius-lg)] bg-(--ui-primary-bg) px-5 py-3 font-semibold text-(color:--ui-primary-ink) transition disabled:opacity-50"
                  >
                    {importing ? <><Loader2 size={16} className="animate-spin" /> Импортирую…</> : <>Импортировать {stats.dishes} блюд</>}
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
