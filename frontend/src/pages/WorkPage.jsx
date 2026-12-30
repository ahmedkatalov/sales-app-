import Select from "../components/Select";
import WorkspaceHeading from "../components/WorkspaceHeading";
import "./WorkPage.css";
import ProductEditor from "../components/ProductEditor";
import MenuGroupDialog from "../components/MenuGroupDialog";
import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowDown, ArrowUp, ChevronRight, LayoutGrid, List, Plus, RotateCcw, Boxes, Check, Copy, EyeOff, FileUp, MoreHorizontal, Package, PackageX, Pencil, Search, Settings, SlidersHorizontal, Trash2, TrendingDown, TrendingUp, Wallet, X } from "lucide-react";
import { del, get, post, put, getSession, getCurrentWorkspace } from "../api";
import Modal from "../components/Modal";
import MenuTransferModal from "../components/MenuTransferModal";
import { menuDuplicates } from "../utils/menuPreview";
import MenuImportModal from "../components/MenuImportModal";
import EmptyState from "../components/EmptyState";
import { TrendSparkline } from "../components/Metrics";
import { formatMoney, money, num, businessISO, prettyName } from "../utils/format";
import { catalogSales, catalogSalesPath } from "../utils/catalogSales";
import { csvCell, csvNum, downloadCsv } from "../utils/csv";

// ── P&L-пороги и тон прибыльности ─────────────────────────────────────
const MARGIN_GOOD = 55;
const MARGIN_LOW = 30;

const marginToneCls = (m) =>
  m < 0 ? "text-[color-mix(in_oklab,var(--color-rose-400)_70%,var(--text))]" : m >= MARGIN_GOOD ? "text-[color-mix(in_oklab,var(--color-emerald-400)_70%,var(--text))]" : m >= MARGIN_LOW ? "text-[color-mix(in_oklab,var(--color-amber-400)_70%,var(--text))]" : "text-(color:--text)";

// Current cost can be incomplete even when historical sales have recorded costs.
function ProductCard({ p, onEdit, onDuplicate, onDelete }) {
  const uncertainCost = p.incompleteCost || (p.noRecipe && money(p.cost) <= 0);
  const status = p.hidden ? "hidden"
    : uncertainCost ? "warning"
    : p.lossmaking ? "loss"
    : "ready";
  const statusLabel = p.hidden ? "Скрыт в кассе"
    : p.incompleteCost ? "Уточнить состав"
    : uncertainCost ? "Нет себестоимости"
    : p.lossmaking ? "Без прибыли"
    : "Готов к продаже";

  return (
    <article className="catalog-product">
      <div className="catalog-product-heading">
        <div className="catalog-product-title">
          <button type="button" onClick={() => onEdit(p)}>{p.name}</button>
          <p>
            {prettyName(p.typeName || p.type)}
            <span> · </span>
            {prettyName(p.category) || "Без категории"}
          </p>
        </div>
      </div>
      <div className={`catalog-product-status catalog-status-${status}`}>
        {p.hidden ? <EyeOff size={13} />
          : uncertainCost ? <AlertTriangle size={13} />
          : p.lossmaking ? <TrendingDown size={13} />
          : null}
        {status !== "ready" && statusLabel}
        {p.isExtra && <span className="catalog-extra">Дополнение</span>}
      </div>
      <div className="catalog-product-pricing">
        <div>
          <span>Цена продажи</span>
          <strong>{formatMoney(p.price)} <small>₽</small></strong>
        </div>
        <div>
          <span>Себестоимость</span>
          <strong className={uncertainCost ? "catalog-warning-text" : ""}>
            {p.noRecipe && money(p.cost) <= 0 ? "Не задана" : `${formatMoney(p.cost)}${p.incompleteCost ? " +" : ""}`}
          </strong>
        </div>
      </div>
      <div className="catalog-product-results">
        <div>
          <span>Продано</span>
          <strong>{num(p.quantity).toLocaleString("ru-RU")} <small>шт.</small></strong>
        </div>
        <div>
          <span>Прибыль</span>
          <strong className={p.cleanProfit < 0 ? "catalog-loss-text" : ""}>
            {p.notSelling ? "—" : formatMoney(p.cleanProfit)}
          </strong>
        </div>
        <div>
          <span className={p.marginIsPotential ? "is-potential" : undefined}>{p.marginIsPotential ? "Расч. маржа" : "Маржа"}</span>
          <strong className={!uncertainCost ? marginToneCls(p.marginPct) : "catalog-muted"}>
            {uncertainCost ? "—" : `${Math.round(num(p.marginPct))}%`}
          </strong>
        </div>
      </div>
      <div className="catalog-product-footer">
        <span>{p.noRecipe ? "Состав не задан" : `${p.recipe.length} ингр. в составе`}</span>
        <div className="catalog-product-actions">
          <button type="button" onClick={() => onDuplicate(p)} aria-label={`Дублировать ${p.name}`} title="Дублировать">
            <Copy size={15} />
          </button>
          <button type="button" onClick={() => onDelete(p.id)} aria-label={`Удалить ${p.name}`} title="Удалить" className="catalog-delete">
            <Trash2 size={15} />
          </button>
          <button type="button" onClick={() => onEdit(p)} aria-label={`Изменить ${p.name}`} className="catalog-edit" title="Изменить">
            <Pencil size={14} /><span>Изменить</span>
          </button>
        </div>
      </div>
    </article>
  );
}

export default function WorkPage() {
  const [types, setTypes] = useState([]);
  const [folders, setFolders] = useState([]);
  const [products, setProducts] = useState([]);
  const [sales, setSales] = useState([]);
  const [warehouseItems, setWarehouseItems] = useState([]);

  const [selectedTypeId, setSelectedTypeId] = useState("");
  const [selectedFolderId, setSelectedFolderId] = useState("");
  const [search, setSearch] = useState("");

  const [filterModal, setFilterModal] = useState(false);
  const [structureModal, setStructureModal] = useState(false);
  const [groupDialog, setGroupDialog] = useState(null);
  // Переименование типа/папки: { kind: "type"|"folder", id, name }.
  const [renaming, setRenaming] = useState(null);
  const [renameBusy, setRenameBusy] = useState(false);
  const [editor, setEditor] = useState(null);
  const [importModal, setImportModal] = useState(false);
  const [transferModal, setTransferModal] = useState(false);
  const isOwner = (getSession()?.role || "") === "owner";

  // Сортировка и быстрые фильтры-проблемы (P&L-редизайн списка).
  const [sortKey, setSortKey] = useState("profit"); // profit | margin | qty | revenue | name
  const [sortDir, setSortDir] = useState("desc");    // desc | asc
  const [problemFilter, setProblemFilter] = useState("all"); // all|top|noRecipe|incomplete|notSelling|loss|hidden
  const [catalogView, setCatalogView] = useState("list");
  const [initialLoading, setInitialLoading] = useState(true);
  const [moreOpen, setMoreOpen] = useState(false);   // меню «Ещё» (вторичные действия)

  const [error, setError] = useState("");

  const loadingRef = useRef(false); // идёт ли загрузка (чтобы не наслаивать тики)
  const loadSeqRef = useRef(0);     // защита от гонки: устаревший ответ не затирает свежий
  const modalOpenRef = useRef(false); // открыта ли модалка — тогда поллинг паузим (замыкание видит актуальное через ref)
  const sigRef = useRef({}); // подписи слайсов: setState только если данные реально изменились

  // Ставим состояние ТОЛЬКО когда данные реально поменялись. Иначе ссылка массива
  // остаётся прежней → React бейлит рендер, а цепочка useMemo (catalogSales →
  // productRows) не пересчитывается. Это убирает периодический фриз тика.
  const setIfChanged = (key, next, setter) => {
    const arr = Array.isArray(next) ? next : [];
    let sig;
    if (key === "sales") {
      const last = arr[0]; // /sales отсортирован по id DESC — хватает первого + длины
      sig = arr.length + "|" + (last ? `${last.id}:${last.total}` : "");
    } else {
      sig = arr.length + "|" + arr.map((x) => `${x.id}:${x.price ?? ""}:${x.cost ?? ""}:${x.hidden ? 1 : 0}:${x.name ?? ""}`).join(",");
    }
    if (sigRef.current[key] !== sig) {
      sigRef.current[key] = sig;
      setter(arr);
    }
  };

  const load = async () => {
    const seq = ++loadSeqRef.current;
    loadingRef.current = true;
    try {
      const [typeList, folderList, productList, salesList, warehouseList] =
        await Promise.all([
          get("/product-types"),
          get("/product-categories"),
          get("/menu-products"),
          get(catalogSalesPath()),
          get("/warehouse/items").catch(() => []),
        ]);

      if (seq !== loadSeqRef.current) return; // пришёл более свежий запрос

      setIfChanged("types", typeList, setTypes);
      setIfChanged("folders", folderList, setFolders);
      setIfChanged("products", productList, setProducts);
      setIfChanged("sales", salesList, setSales);
      setIfChanged("warehouse", warehouseList, setWarehouseItems);
      setError("");
    } finally {
      loadingRef.current = false;
      setInitialLoading(false);
    }
  };

  // Лёгкий тик поллинга: обновляем ТОЛЬКО продажи (единственное, что часто меняется).
  const loadSales = async () => {
    if (loadingRef.current) return;
    const seq = ++loadSeqRef.current;
    loadingRef.current = true;
    try {
      const salesList = await get(catalogSalesPath()).catch(() => null);
      if (salesList == null || seq !== loadSeqRef.current) return;
      setIfChanged("sales", salesList, setSales);
    } finally {
      loadingRef.current = false;
    }
  };

  useEffect(() => {
    load().catch((e) => setError(e.message));

    // Каждые 20с обновляем ТОЛЬКО продажи — меню/склад/категории меняются редко и
    // уже перезагружаются после правок (createType/save/delete → load()). Это вместо
    // прежнего 5-секундного перезапроса всех 5 эндпоинтов, который подвешивал планшет.
    const timer = setInterval(() => {
      if (document.hidden || modalOpenRef.current) return;
      loadSales().catch(() => {});
    }, 20000);

    // Возврат на вкладку — разово подтягиваем всё (вдруг меняли с другого устройства).
    const onVisible = () => {
      if (!document.hidden && !modalOpenRef.current) load().catch(() => {});
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Держим modalOpenRef в актуальном состоянии — замыкание интервала читает его через ref.
  useEffect(() => {
    modalOpenRef.current = !!editor || importModal;
  }, [editor, importModal]);

  const safeTypes = Array.isArray(types) ? types : [];
  const safeFolders = Array.isArray(folders) ? folders : [];
  const safeWarehouseItems = Array.isArray(warehouseItems) ? warehouseItems : [];

  const selectedType = safeTypes.find(
    (t) => String(t.id) === String(selectedTypeId)
  );

  const typeFolders = safeFolders.filter(
    (f) => String(f.typeId || "") === String(selectedTypeId)
  );

  const selectedFolder = safeFolders.find(
    (f) => String(f.id) === String(selectedFolderId)
  );

  useEffect(() => {
    if (!selectedTypeId) {
      setSelectedFolderId("");
      return;
    }

    const list = safeFolders.filter(
      (f) => String(f.typeId || "") === String(selectedTypeId)
    );

    if (
      selectedFolderId &&
      !list.some((f) => String(f.id) === String(selectedFolderId))
    ) {
      setSelectedFolderId("");
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTypeId, folders, selectedFolderId]);

  // Продажи считаем за ТЕКУЩИЙ рабочий месяц (карточки называются «/ мес») —
  // так «Выручка/Продано» на этой странице совпадают с «Аналитикой», а не берут
  // всю историю. Рабочий месяц (businessISO) — как во всех «сегодня/за месяц».
  const currentSalesMonth = businessISO().slice(0, 7);
  const { byId, byName, monthTotals, dailyProfit } = useMemo(
    () => catalogSales(sales, currentSalesMonth),
    [sales, currentSalesMonth]
  );

  const heroLoss = monthTotals.cleanProfit < 0;
  const heroTrendColor = heroLoss ? "var(--color-rose-400)" : "var(--ui-accent)";
  const monthMargin = monthTotals.revenue > 0 ? (monthTotals.cleanProfit / monthTotals.revenue) * 100 : null;

  const visibleProducts = useMemo(() => {
    const q = search.trim().toLowerCase();

    return (Array.isArray(products) ? products : []).filter((p) => {
      const sameType =
        !selectedTypeId || String(p.typeId || "") === String(selectedTypeId);

      const sameFolder =
        !selectedFolderId || String(p.categoryId) === String(selectedFolderId);

      const bySearch = !q || String(p.name || "").toLowerCase().includes(q);

      return sameType && sameFolder && bySearch;
    });
  }, [products, selectedFolderId, selectedTypeId, search]);

  const productRows = useMemo(() => {
    return visibleProducts.map((p) => {
      const stat = byId.get(Number(p.id)) ?? byName.get(String(p.name || "").trim().toLowerCase());
      const quantity = stat?.quantity ?? 0;
      const revenue = stat?.revenue ?? 0;
      const totalCost = stat?.cost ?? 0;
      const cleanProfit = revenue - totalCost;

      return {
        ...p,
        quantity,
        totalCost,
        revenue,
        cleanProfit,
      };
    });
  }, [visibleProducts, byId, byName]);

  // Маржа и состояние состава для каталога.
  const enriched = useMemo(() => {
    return productRows.map((p) => {
      const price = money(p.price);
      const cost = money(p.cost);
      const hasRecipe = Array.isArray(p.recipe) && p.recipe.length > 0;
      const incompleteCost = hasRecipe && p.recipe.some((r) => r.unlinked);
      const noRecipe = !hasRecipe;
      const notSelling = num(p.quantity) === 0;
      const lossmaking = (price > 0 && price <= cost) || num(p.cleanProfit) < 0;
      const marginPct = num(p.revenue) > 0
        ? (p.cleanProfit / p.revenue) * 100
        : (price > 0 ? ((price - cost) / price) * 100 : 0);
      const marginIsPotential = num(p.revenue) <= 0;
      return { ...p, hasRecipe, incompleteCost, noRecipe, notSelling, lossmaking, marginPct, marginIsPotential };
    });
  }, [productRows]);

  const menuHealth = useMemo(() => {
    const counts = { noRecipe: 0, incompleteCost: 0, notSelling: 0, lossmaking: 0, hidden: 0 };
    enriched.forEach((product) => {
      if (product.noRecipe) counts.noRecipe++;
      if (product.incompleteCost) counts.incompleteCost++;
      if (product.notSelling) counts.notSelling++;
      if (product.lossmaking) counts.lossmaking++;
      if (product.hidden) counts.hidden++;
    });
    return { counts };
  }, [enriched]);

  const displayRows = useMemo(() => {
    let rows = enriched;
    if (problemFilter === "top") rows = rows.filter((p) => num(p.cleanProfit) > 0);
    else if (problemFilter === "noRecipe") rows = rows.filter((p) => p.noRecipe);
    else if (problemFilter === "incomplete") rows = rows.filter((p) => p.incompleteCost);
    else if (problemFilter === "notSelling") rows = rows.filter((p) => p.notSelling);
    else if (problemFilter === "loss") rows = rows.filter((p) => p.lossmaking);
    else if (problemFilter === "hidden") rows = rows.filter((p) => p.hidden);
    const key = problemFilter === "top" ? "profit" : sortKey;
    const dir = sortDir === "asc" ? 1 : -1;
    const metric = (p) =>
      key === "margin" ? p.marginPct :
      key === "qty" ? num(p.quantity) :
      key === "revenue" ? num(p.revenue) :
      num(p.cleanProfit);
    return [...rows].sort((a, b) =>
      key === "name"
        ? dir * String(a.name || "").localeCompare(String(b.name || ""), "ru")
        : dir * (metric(a) - metric(b))
    );
  }, [enriched, problemFilter, sortKey, sortDir]);

  const displayTotals = useMemo(() =>
    displayRows.reduce((acc, p) => {
      acc.quantity += num(p.quantity);
      acc.cost += num(p.totalCost);
      acc.revenue += num(p.revenue);
      acc.cleanProfit += num(p.cleanProfit);
      return acc;
    }, { quantity: 0, cost: 0, revenue: 0, cleanProfit: 0 }),
  [displayRows]);

  const addGroup = (kind, created) => {
    const setItems = kind === "type" ? setTypes : setFolders;
    setItems(items => [...items, created]);
    delete sigRef.current[kind === "type" ? "types" : "folders"];
  };

  const closeStructure = () => {
    if (renameBusy) return;
    setRenaming(null);
    setStructureModal(false);
  };
  const returnToStructure = () => {
    setGroupDialog(null);
    setStructureModal(true);
  };

  // Переименовать раздел или папку (inline в «Разделы и категории»).
  const startRename = (kind, item) => setRenaming({ kind, id: item.id, name: item.name });
  const saveRename = async () => {
    if (!renaming || renameBusy) return;
    const name = String(renaming.name || "").trim();
    if (!name) { window.notify?.("Введите название", "error"); return; }
    setRenameBusy(true);
    try {
      const url = renaming.kind === "type" ? `/product-types/${renaming.id}` : `/product-categories/${renaming.id}`;
      await put(url, { name });
      setRenaming(null);
      delete sigRef.current.products;
      await load();
      window.notify?.(renaming.kind === "type" ? "Раздел переименован" : "Категория переименована", "success");
    } catch (e) {
      window.notify?.(e?.message || "Не удалось переименовать", "error");
    } finally {
      setRenameBusy(false);
    }
  };

  const openProductModal = () => setEditor({ mode: "create" });
  const duplicateProduct = product => setEditor({ mode: "duplicate", product });
  const openEditProduct = product => setEditor({ mode: "edit", product });
  const saveProduct = async payload => {
    const editing = editor.mode === "edit";
    if (editing) await put(`/menu-products/${editor.product.id}`, payload);
    else await post("/menu-products", payload);

    setEditor(null);
    window.notify?.(editing ? "Товар обновлён" : "Товар создан", "success");
    // A category, selling option or recipe can change without affecting the price.
    delete sigRef.current.products;
    if (!editing) {
      const folder = safeFolders.find(f => Number(f.id) === payload.categoryId);
      if (selectedTypeId) setSelectedTypeId(String(folder?.typeId || ""));
      if (selectedFolderId) setSelectedFolderId(String(folder?.id || ""));
    }
    await load().catch(() => setError("Товар сохранён. Обновите страницу для загрузки каталога."));
  };

  const deleting = useRef(false);
  const deleteProduct = async id => {
    if (deleting.current || !confirm("Удалить товар?")) return;
    deleting.current = true;
    try {
      await del(`/menu-products/${id}`);
      await load();
      window.notify?.("Товар удалён");
    } catch (e) {
      setError(e?.message || "Не удалось удалить товар. Попробуйте снова.");
    } finally {
      deleting.current = false;
    }
  };

  const exportExcel = () => {
    const rows = [
      ["Название", "Тип", "Папка", "Себестоимость", "Цена продажи", "Состав", "Кол-во", "Выручка", "Валовая прибыль"].map(csvCell),
      ...productRows.map((p) => [
        csvCell(p.name),
        csvCell(p.typeName || p.type || ""),
        csvCell(p.category || ""),
        csvNum(p.cost),
        csvNum(p.price),
        csvCell((p.recipe || []).map(item =>
          [item.ingredientName || item.itemName, item.quantity, item.quantityUnit || item.unit].join(" ")
        ).join(" | ")),
        csvNum(p.quantity),
        csvNum(p.revenue),
        csvNum(p.cleanProfit),
      ]),
    ];

    downloadCsv(`menu-products-${selectedType?.name || "all"}.csv`, rows);
  };

  const removeMenuDuplicates = async () => {
    const point = () => getCurrentWorkspace()?.dataAccountId || getSession()?.dataAccountId;
    const account = point();
    const ensurePoint = () => {
      if (point() !== account) throw new Error("Рабочая точка изменилась. Повторите проверку.");
    };
    let removed = 0;
    try {
      const [items, folders] = await Promise.all([get("/menu-products"), get("/product-categories")]);
      ensurePoint();
      const { toDelete, foldersToDelete } = menuDuplicates(items, folders);
      if (!toDelete.length && !foldersToDelete.length) {
        alert("Точных дублей нет.");
        return;
      }
      if (!window.confirm(`Удалить одинаковые товары (${toDelete.length}) и пустые папки-дубли (${foldersToDelete.length})?\\n\\nСохраним товары с разными ценами или составами. Отменить удаление нельзя.`)) return;

      for (const product of toDelete) {
        ensurePoint();
        await del(`/menu-products/${product.id}`);
        removed++;
      }
      for (const folder of foldersToDelete) {
        ensurePoint();
        await del(`/product-categories/${folder.id}?emptyOnly=1`);
        removed++;
      }
      alert(`Удалено товаров — ${toDelete.length}, пустых папок — ${foldersToDelete.length}.`);
    } catch (e) {
      if (removed) await load().catch(() => {});
      setError((removed ? `Уже удалено — ${removed}. ` : "") + (e.message || "Не удалось проверить дубли."));
      return;
    }
    await load().catch(e => setError(e.message || "Обновите каталог."));
  };

  const SORT_LABELS = { profit: "Прибыль", margin: "Маржа", qty: "Продажи", revenue: "Выручка", name: "Название" };
  const categoryCounts = new Map();
  const typeCounts = new Map();
  (Array.isArray(products) ? products : []).forEach((product) => {
    const categoryId = String(product.categoryId);
    const typeId = String(product.typeId || "");
    categoryCounts.set(categoryId, (categoryCounts.get(categoryId) || 0) + 1);
    typeCounts.set(typeId, (typeCounts.get(typeId) || 0) + 1);
  });
  const hasFilters = !!(search || selectedTypeId || selectedFolderId || problemFilter !== "all");
  const resetCatalogFilters = () => {
    setSearch("");
    setSelectedTypeId("");
    setSelectedFolderId("");
    setProblemFilter("all");
  };
  const healthFilters = [
    { key: "loss", label: "Без прибыли", count: menuHealth.counts.lossmaking, icon: TrendingDown, tone: "loss" },
    { key: "incomplete", label: "Уточнить состав", count: menuHealth.counts.incompleteCost, icon: AlertTriangle, tone: "warning" },
    { key: "noRecipe", label: "Без состава", count: menuHealth.counts.noRecipe, icon: PackageX, tone: "muted" },
    { key: "notSelling", label: "Без продаж", count: menuHealth.counts.notSelling, icon: Package, tone: "muted" },
    { key: "hidden", label: "Скрытые", count: menuHealth.counts.hidden, icon: EyeOff, tone: "muted" },
  ];
  const avgMarginShown = displayTotals.revenue > 0 ? (displayTotals.cleanProfit / displayTotals.revenue) * 100 : null;

  return (
    <div className="work-page pb-nav sm:pb-10">
      <div className="catalog-page-inner">
        <WorkspaceHeading icon={Boxes} title="Товары и меню"
        description={`Продажи за ${new Date(`${currentSalesMonth}-01T12:00:00`).toLocaleDateString("ru-RU", { month: "long", year: "numeric" })}`}
        actions={<>
            <div className="relative">
              <button type="button" className="catalog-button" aria-expanded={moreOpen} aria-label="Действия с меню" onClick={() => setMoreOpen((v) => !v)}>
                <MoreHorizontal size={18} /><span>Действия</span>
              </button>
              {moreOpen && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setMoreOpen(false)} />
                  <div className="catalog-more-menu" onKeyDown={(e) => { if (e.key === "Escape") setMoreOpen(false); }}>
                    {[
                      { icon: Settings, label: "Разделы и категории", action: () => setStructureModal(true) },
                      isOwner && { icon: Copy, label: "Перенос в другую точку", action: () => setTransferModal(true) },
                      getSession()?.role !== "worker" && { icon: FileUp, label: "Импорт товаров и меню", action: () => setImportModal(true) },
                      { icon: FileUp, label: "Экспорт CSV для Excel", action: exportExcel },
                    ].filter(Boolean).map(({ icon: Icon, label, action }) => (
                      <button type="button" key={label} onClick={() => { setMoreOpen(false); action(); }}><Icon size={16} />{label}</button>
                    ))}
                    {isOwner && <button type="button" onClick={() => { setMoreOpen(false); removeMenuDuplicates(); }}><Copy size={16} />Проверить дубли</button>}
                  </div>
                </>
              )}
            </div>
            <button type="button" onClick={openProductModal} className="catalog-button workspace-primary"><Plus size={18} />Добавить товар</button>
        </>}
      />

        <section className="catalog-overview" aria-label="Продажи за текущий месяц" aria-busy={initialLoading}>
          <div className="catalog-metrics workspace-metrics">
            <div className="catalog-metric">
              <div className="catalog-metric-label"><Wallet size={16} />Выручка</div>
              <strong>{initialLoading ? "—" : formatMoney(monthTotals.revenue)}<small>₽</small></strong>
              <span>После скидок</span>
            </div>
            <div className="catalog-metric">
              <div className="catalog-metric-label"><PackageX size={16} />Себестоимость</div>
              <strong>{initialLoading ? "—" : formatMoney(monthTotals.cost)}<small>₽</small></strong>
              <span>Зафиксирована в чеках</span>
            </div>
            <div data-emphasis className={`catalog-metric catalog-metric-profit ${heroLoss ? "is-loss" : ""}`}>
              <div className="catalog-metric-label">{heroLoss ? <TrendingDown size={16} /> : <TrendingUp size={16} />}Валовая прибыль</div>
              <strong>{initialLoading ? "—" : formatMoney(monthTotals.cleanProfit)}<small>₽</small></strong>
              <div className="catalog-profit-caption"><span>{monthMargin === null ? "Нет продаж за месяц" : `Маржа ${Math.round(monthMargin)}%`}</span><TrendSparkline values={dailyProfit.map((d) => d.profit)} color={heroTrendColor} className="h-6 w-24" /></div>
            </div>
            <div className="catalog-metric">
              <div className="catalog-metric-label"><Boxes size={16} />Продано товаров</div>
              <strong>{initialLoading ? "—" : num(monthTotals.quantity).toLocaleString("ru-RU")}<small>шт.</small></strong>
              <span>Позиций в меню · {products.length}</span>
            </div>
          </div>
        </section>

        {error && <div className="catalog-error" role="alert"><AlertTriangle size={18} /><p>{error}</p><button type="button" onClick={() => load().catch((e) => setError(e.message))}>Повторить</button></div>}

        <div className="catalog-workspace">
          <aside className="catalog-sidebar" aria-label="Разделы меню">
            <div className="catalog-sidebar-heading"><span>Каталог</span><button type="button" onClick={() => setStructureModal(true)} aria-label="Управление разделами и категориями" title="Разделы и категории"><Settings size={16} /></button></div>
            <nav className="catalog-category-nav" aria-label="Категории товаров">
              <button type="button" className={!selectedTypeId ? "is-selected" : ""} aria-pressed={!selectedTypeId} onClick={() => { setSelectedTypeId(""); setSelectedFolderId(""); }}><LayoutGrid size={16} /><span>Все товары</span><b>{products.length}</b></button>
              {safeTypes.map((type) => (
                <div key={type.id} className="catalog-type-group">
                  <button type="button" className={String(selectedTypeId) === String(type.id) && !selectedFolderId ? "is-selected" : ""} aria-pressed={String(selectedTypeId) === String(type.id) && !selectedFolderId} onClick={() => { setSelectedTypeId(String(type.id)); setSelectedFolderId(""); }}>
                    <ChevronRight size={15} className={String(selectedTypeId) === String(type.id) ? "is-expanded" : ""} /><span>{type.name}</span><b>{typeCounts.get(String(type.id)) || 0}</b>
                  </button>
                  {String(selectedTypeId) === String(type.id) && <div className="catalog-subcategories">{typeFolders.map((folder) => (
                    <button type="button" key={folder.id} className={String(selectedFolderId) === String(folder.id) ? "is-selected" : ""} aria-pressed={String(selectedFolderId) === String(folder.id)} onClick={() => setSelectedFolderId(String(folder.id))}><span>{folder.name}</span><b>{categoryCounts.get(String(folder.id)) || 0}</b></button>
                  ))}</div>}
                </div>
              ))}
            </nav>
            <button type="button" className="catalog-manage-link" onClick={() => setStructureModal(true)}><Plus size={15} />Разделы и категории</button>
          </aside>

          <section className="catalog-content" aria-label="Список товаров">
            <div className="catalog-toolbar">
              <label className="catalog-search">
                <Search size={18} />
                <input
                  aria-label="Найти товар"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Найти товар"
                />
                {search && (
                  <button type="button" onClick={() => setSearch("")} aria-label="Очистить поиск">
                    <X size={16} />
                  </button>
                )}
              </label>
              <button
                type="button"
                className={`catalog-button ${selectedFolderId ? "is-active" : ""}`}
                aria-label="Фильтры товаров"
                onClick={() => setFilterModal(true)}
              >
                <SlidersHorizontal size={17} /><span>Фильтры</span>
              </button>
              <div className="catalog-view-switch" role="group" aria-label="Вид каталога">
                <button type="button" aria-label="Карточки" aria-pressed={catalogView === "cards"} onClick={() => setCatalogView("cards")}>
                  <LayoutGrid size={17} />
                </button>
                <button type="button" aria-label="Список" aria-pressed={catalogView === "list"} onClick={() => setCatalogView("list")}>
                  <List size={18} />
                </button>
              </div>
            </div>
            <div className="catalog-mobile-categories">
              <label>
                Раздел
                <Select
                  aria-label="Раздел меню"
                  value={selectedTypeId}
                  onChange={(e) => { setSelectedTypeId(e.target.value); setSelectedFolderId(""); }}
                >
                  <option value="">Все товары</option>
                  {safeTypes.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
                </Select>
              </label>
              {selectedTypeId && (
                <label>
                  Категория
                  <Select aria-label="Категория меню" value={selectedFolderId} onChange={(e) => setSelectedFolderId(e.target.value)}>
                    <option value="">Все категории</option>
                    {typeFolders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
                  </Select>
                </label>
              )}
            </div>
            <div className="catalog-health-filters" role="group" aria-label="Быстрые фильтры товаров">
              <button type="button" aria-pressed={problemFilter === "all"} onClick={() => setProblemFilter("all")}>
                Все<span>{enriched.length}</span>
              </button>
              {healthFilters.map(({ key, label, count, icon: Icon, tone }) => (
                <button
                  type="button"
                  key={key}
                  className={`catalog-health-${tone}`}
                  aria-pressed={problemFilter === key}
                  onClick={() => setProblemFilter((value) => value === key ? "all" : key)}
                >
                  <Icon size={14} />{label}<span>{count}</span>
                </button>
              ))}
            </div>
            <div className="catalog-results-heading">
              <div>
                <h2>{selectedFolder?.name || selectedType?.name || "Все товары"}<span>{displayRows.length}</span></h2>
                {search && <p>Поиск по запросу «{search}»</p>}
              </div>
              <div className="catalog-sort">
                <label className="sr-only" htmlFor="catalog-sort">Сортировка товаров</label>
                <Select id="catalog-sort" value={sortKey} onChange={(e) => setSortKey(e.target.value)}>
                  {Object.entries(SORT_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                </Select>
                <button
                  type="button"
                  aria-label={sortDir === "asc" ? "По возрастанию. Изменить направление" : "По убыванию. Изменить направление"}
                  onClick={() => setSortDir((value) => value === "asc" ? "desc" : "asc")}
                >
                  {sortDir === "asc" ? <ArrowUp size={16} /> : <ArrowDown size={16} />}
                </button>
              </div>
            </div>
            {hasFilters && (
              <div className="catalog-active-filters">
                <span>Показано {displayRows.length} из {products.length}</span>
                <button type="button" onClick={resetCatalogFilters}><RotateCcw size={13} />Сбросить фильтры</button>
              </div>
            )}
            {initialLoading ? (
              <div className="catalog-products" role="status" aria-label="Загрузка товаров">
                {Array.from({ length: 6 }, (_, index) => <div key={index} className="catalog-skeleton animate-pulse bg-(--surface)" />)}
              </div>
            ) : displayRows.length ? (
              <div className={`catalog-products catalog-view-${catalogView}`}>
                {catalogView === "list" && (
                  <div className="catalog-columns" aria-hidden="true">
                    <span>Товар</span><span>Цена</span><span>Себест., ₽</span>
                    <span>Продано</span><span>Прибыль, ₽</span><span>Маржа</span><span>Действия</span>
                  </div>
                )}
                {displayRows.map((product) => (
                  <ProductCard key={product.id} p={product} onEdit={openEditProduct} onDuplicate={duplicateProduct} onDelete={deleteProduct} />
                ))}
              </div>
            ) : (
              <div className="catalog-empty bg-(--surface)">
                <EmptyState
                  title={hasFilters ? "Товары не найдены" : "Создайте ваше меню"}
                  text={hasFilters ? "Измените запрос или сбросьте фильтры, чтобы увидеть остальные товары." : "Добавьте первый товар, укажите цену и состав. Он появится в кассе."}
                  actionLabel={hasFilters ? "Сбросить фильтры" : "Добавить товар"}
                  onAction={hasFilters ? resetCatalogFilters : openProductModal}
                />
              </div>
            )}
            {!initialLoading && displayRows.length > 0 && (
              <footer className="catalog-totals bg-(--surface)">
                <p>Итоги выборки<span>Всего {displayRows.length}</span></p>
                <div>
                  <span>Продано</span>
                  <strong>{displayTotals.quantity.toLocaleString("ru-RU")} шт.</strong>
                </div>
                <div>
                  <span>Выручка</span>
                  <strong>{formatMoney(displayTotals.revenue)}</strong>
                </div>
                <div>
                  <span>Валовая прибыль</span>
                  <strong className={displayTotals.cleanProfit < 0 ? "catalog-loss-text" : ""}>{formatMoney(displayTotals.cleanProfit)}</strong>
                </div>
                {avgMarginShown !== null && <div><span>Маржа</span><strong>{Math.round(avgMarginShown)}%</strong></div>}
              </footer>
            )}
          </section>
        </div>

        {transferModal && <MenuTransferModal onClose={() => setTransferModal(false)} />}


      {filterModal && (
        <Modal title="Фильтр товаров" legacyLight={false} onClose={() => setFilterModal(false)}
          footer={<div className="catalog-group-actions">
            <button type="button" className="catalog-button" onClick={resetCatalogFilters}>Сбросить</button>
            <button type="button" className="catalog-button workspace-primary" onClick={() => setFilterModal(false)}>Показать</button>
          </div>}>
          <div className="catalog-filter-fields">
            <label className="product-field">Раздел меню
              <Select value={selectedTypeId} onChange={e => setSelectedTypeId(e.target.value)} className="catalog-filter-input">
                <option value="">Все разделы</option>
                {safeTypes.map(type => <option key={type.id} value={type.id}>{type.name}</option>)}
              </Select>
            </label>
            <label className="product-field">Категория
              <Select value={selectedFolderId} className="catalog-filter-input" onChange={e => {
                const folder = safeFolders.find(item => String(item.id) === e.target.value);
                if (folder) setSelectedTypeId(String(folder.typeId));
                setSelectedFolderId(e.target.value);
              }}>
                <option value="">Все категории</option>
                {(selectedTypeId ? typeFolders : safeFolders).map(folder => (
                  <option key={folder.id} value={folder.id}>
                    {selectedTypeId ? folder.name : [safeTypes.find(t => t.id === folder.typeId)?.name, folder.name].filter(Boolean).join(" · ")}
                  </option>
                ))}
              </Select>
            </label>
          </div>
        </Modal>
      )}

      {structureModal && (
        <Modal title="Разделы и категории" wide legacyLight={false} onClose={closeStructure}
          footer={<div className="catalog-group-actions">
            <button type="button" className="catalog-button" disabled={renameBusy} onClick={() => { closeStructure(); openProductModal(); }}><Plus size={16}/>Товар</button>
            <button type="button" className="catalog-button workspace-primary" disabled={renameBusy} onClick={closeStructure}>Готово</button>
          </div>}>
          <div className="catalog-groups">
            {["type", "folder"].map(kind => {
              const section = kind === "type";
              const list = section ? safeTypes : typeFolders;
              const selectedId = section ? selectedTypeId : selectedFolderId;
              const select = section ? setSelectedTypeId : setSelectedFolderId;
              const title = section ? "Разделы" : "Категории";
              const object = section ? "раздел" : "категорию";
              return (
                <section key={kind}>
                  <header>
                    <h3>{title}</h3>
                    <button type="button" disabled={renameBusy} aria-label={"Создать " + object}
                      onClick={() => { closeStructure(); setGroupDialog(kind); }}>
                      <Plus size={16}/>Создать
                    </button>
                  </header>
                  {!section && selectedType && <small>{selectedType.name}</small>}
                  {list.map(item => {
                    const active = selectedId === String(item.id);
                    const editing = renaming?.kind === kind && renaming.id === item.id;
                    return <div key={item.id} className="catalog-group" data-active={active}>
                      {editing ? <>
                        <input autoFocus aria-label="Новое название" disabled={renameBusy} value={renaming.name}
                          onChange={e => setRenaming(prev => ({ ...prev, name: e.target.value }))}
                          onKeyDown={e => {
                            if (e.key === "Enter") saveRename();
                            if (e.key === "Escape") { e.stopPropagation(); setRenaming(null); }
                          }}/>
                        <button type="button" onClick={saveRename} disabled={renameBusy || !renaming.name.trim()} aria-label="Сохранить"><Check size={18}/></button>
                        <button type="button" onClick={() => setRenaming(null)} disabled={renameBusy} aria-label="Отмена"><X size={18}/></button>
                      </> : <>
                        <button type="button" onClick={() => select(String(item.id))} aria-pressed={active} disabled={renameBusy}>
                          <span>{item.name}</span>{active && <Check size={16}/>}
                        </button>
                        <button type="button" onClick={() => startRename(kind, item)} disabled={renameBusy} aria-label={"Переименовать " + object + " «" + item.name + "»"}>
                          <Pencil size={16}/>
                        </button>
                      </>}
                    </div>;
                  })}
                  {!list.length && <p>{section ? "Создайте первый раздел меню." : selectedType ? "В этом разделе пока нет категорий." : "Выберите раздел, чтобы увидеть его категории."}</p>}
                </section>
              );
            })}
          </div>
        </Modal>
      )}

      {importModal && (
        <MenuImportModal
          selectedType={selectedType?.name}
          selectedFolder={selectedFolder?.name}
          onClose={() => setImportModal(false)}
          onImported={() => {
            // A recipe may change even if the price and calculated cost have not.
            delete sigRef.current.products;
            return load();
          }}
        />
      )}

      {groupDialog && (
        <MenuGroupDialog kind={groupDialog} types={safeTypes} initialTypeId={selectedTypeId}
          onGroupAdded={addGroup} onClose={returnToStructure}
          onComplete={item => {
            const folder = groupDialog === "folder";
            setSelectedTypeId(String(folder ? item.typeId : item.id));
            setSelectedFolderId(folder ? String(item.id) : "");
            returnToStructure();
          }}/>
      )}

      {editor && (
        <ProductEditor {...editor} types={safeTypes} folders={safeFolders} warehouseItems={safeWarehouseItems}
          initialTypeId={selectedTypeId} initialCategoryId={selectedFolderId} onGroupAdded={addGroup}
          onClose={() => setEditor(null)} onSave={saveProduct}/>
      )}
      </div>
    </div>
  );
}
