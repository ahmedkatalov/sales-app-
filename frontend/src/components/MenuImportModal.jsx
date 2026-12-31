import Select from './Select';
import { useMemo, useRef, useState } from 'react';
import { Check, FileUp, FileText, Loader2, Search, Download, TriangleAlert } from 'lucide-react';
import { get, post, getCurrentWorkspace, getSession } from '../api';
import { csvCell, downloadCsv } from '../utils/csv';
import { unitLabel } from '../utils/menu';
import { compressImageToDataURL } from '../utils/image';
import { menuDraft, previewMenu } from '../utils/menuPreview';
import Modal from './Modal';
import './MenuImportModal.css';

const defaults = { createWarehouseItems: false, updatePrices: false, fillRecipes: false };
const columns = ['Название', 'Тип', 'Папка', 'Себестоимость', 'Цена продажи', 'Состав', 'Комментарий'];
const example = ['Латте 350 мл', 'Бар', 'Кофе', '', '270', 'Молоко 250 мл | Эспрессо (шот) 1 шт', ''];
const filters = [['all', 'Все'], ['added', 'Новые'], ['existing', 'Уже есть'], ['review', 'Проверить'], ['missing', 'Без цены'], ['issues', 'Ошибки']];
const pageSize = 40;
const pointId = () => getCurrentWorkspace()?.dataAccountId || getSession()?.dataAccountId;

function ImportResult({ result }) {
  return <div className="mi-result">
    <h3><Check size={18} />Импорт завершён</h3>
    <dl>{[
      ['Новые товары', result.createdDishes], ['Новые папки', result.createdCategories],
      ['Цены обновлены', result.updatedPrices], ['Составы дополнены', result.filledRecipes],
      ['Пропущено', result.skippedDishes], ['Строк состава', result.recipeRows],
      ['Скрыто без цены', result.hiddenDishes], ['Создано на складе', result.createdWarehouseItems],
    ].map(([label, count]) => <div key={label}><dt>{label}</dt><dd>{count}</dd></div>)}</dl>
    {result.hiddenDishes > 0 && <p>Позиции без цены скрыты. Задайте цену и включите их в карточках товаров.</p>}
    {result.pendingLinks > 0 && <p>Строк состава без привязки к складу — {result.pendingLinks}. Проверьте их в карточках товаров. До привязки списания и себестоимость будут неполными.</p>}
  </div>;
}

function Row({ row, patch }) {
  const title = row.name || 'Строка ' + (row.id + 1);
  let status = 'Новый товар';
  if (row.hidden) status = 'Скрыть до назначения цены';
  if (row.existing === null) status = 'В каталоге несколько совпадений, пропустим';
  else if (row.existing) {
    status = row.changePrice ? 'Цена с ' + row.existing.price + ' ₽' : row.fill ? '' : 'Уже есть · пропустим';
    if (row.fill) status += (status ? ' · ' : '') + 'Добавить состав';
    if (row.existing.hidden) status += ' · Скрыт';
  }
  return <li className="mi-row" data-selected={row.selected}>
    <div className="mi-item">
      <input type="checkbox" aria-label={'Включить ' + title} checked={row.selected} onChange={e => patch({selected:e.target.checked})} />
      <input aria-label={'Название товара ' + (row.id + 1)} value={row.name} onChange={e => patch({name:e.target.value})} />
      <label className="mi-price">
        <input aria-label={'Цена ' + title} inputMode="decimal" placeholder="Цена" value={row.priceText} onChange={e => patch({priceText:e.target.value})} />
        <span>₽</span>
      </label>
    </div>
    <div className="mi-meta">
      <details>
        <summary>{row.type} / {row.category} · {row.recipe.length ? 'Состав (' + row.recipe.length + ')' : 'Без состава'}</summary>
        <div className="mi-pair">
          <label>Раздел<input value={row.type} onChange={e => patch({type:e.target.value})} /></label>
          <label>Папка<input value={row.category} onChange={e => patch({category:e.target.value})} /></label>
        </div>
        {row.cost != null && <p>Себестоимость из файла · {row.cost} ₽</p>}
        {row.recipe.map((item, index) => <p key={index}>{item.name} · {item.quantity} {unitLabel(item.unit)}</p>)}
      </details>
      <span>{row.selected ? status : 'Не выбрано'}</span>
    </div>
    {row.selected && row.issue && <p className="mi-error">{row.issue}</p>}
    {row.warnings.map((w, index) => <p className="mi-warning" key={index}><TriangleAlert size={14} />{w}</p>)}
  </li>;
}

export default function MenuImportModal({ onClose, onImported, selectedType, selectedFolder }) {
  const [dataAccountId] = useState(pointId);
  const [kind, setKind] = useState(selectedType || 'Бар');
  const [fallback, setFallback] = useState(selectedFolder || 'Без категории');
  const [rows, setRows] = useState([]);
  const [products, setProducts] = useState([]);
  const [warnings, setWarnings] = useState([]);
  const [fileName, setFileName] = useState('');
  const [photo, setPhoto] = useState(null);
  const [freshScan, setFreshScan] = useState(false);
  const [busy, setBusy] = useState('');
  const lock = useRef(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [options, setOptions] = useState(defaults);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [limit, setLimit] = useState(pageSize);
  const picker = useRef(null);
  const preview = useMemo(() => previewMenu(rows, products, options), [rows, products, options]);
  const { stats } = preview;
  const search = query.trim().toLowerCase();
  const shown = preview.list.filter(r => {
    if (search && ![r.name,r.type,r.category].some(s => s.toLowerCase().includes(search))) return false;
    switch (filter) {
      case 'review': return r.review;
      case 'existing': return r.existing !== undefined;
      case 'missing': return !Number(r.priceText.replace(',', '.'));
      case 'issues': return r.issue;
      case 'added': return r.action === 'added';
      default: return true;
    }
  });
  const patch = (id, value) => setRows(prev => prev.map(row => row.id === id ? { ...row, ...value } : row));
  const selectShown = selected => {
    const ids = new Set(shown.map(row => row.id));
    setRows(prev => prev.map(row => ids.has(row.id) ? { ...row, selected } : row));
  };
  const reset = () => {
    setRows([]); setPhoto(null); setFreshScan(false); setFileName(''); setWarnings([]); setOptions(defaults);
    setFilter('all'); setQuery(''); setLimit(pageSize); setError('');
  };
  const run = async (label, task) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(label); setError('');
    try {
      if (pointId() !== dataAccountId) throw new Error('Рабочая точка изменилась. Откройте импорт заново.');
      await task();
    } catch (e) {
      setError(e.message || 'Не удалось обработать файл.');
    } finally {
      lock.current = false;
      setBusy('');
    }
  };
  const settings = { defaultType: kind.trim(), defaultCategory: fallback.trim() };
  const present = async parsed => {
    const draft = menuDraft(parsed, settings.defaultType);
    const fresh = await get('/menu-products', { dataAccountId });
    if (pointId() !== dataAccountId) throw new Error('Рабочая точка изменилась. Откройте импорт заново.');
    if (!Array.isArray(fresh)) throw new Error('Не удалось сверить файл с каталогом. Повторите загрузку.');
    setProducts(fresh); setRows(draft); setWarnings(parsed.warnings || []);
  };
  const readFile = file => run('Читаю файл…', async () => {
    if (file.size > 15 * 1024 * 1024) throw new Error('Максимальный размер файла — 15 МБ.');
    if (!settings.defaultType) throw new Error('Укажите раздел для товаров без типа.');
    setFileName(file.name);
    if (/\.(jpe?g|png|webp)$/i.test(file.name)) {
      setPhoto(await compressImageToDataURL(file, { maxEdge: 2000, quality: 0.84 }));
      return;
    }
    const parse = /\.docx$/i.test(file.name)
      ? (await import('../utils/menuDocx')).parseMenuDocx
      : (await import('../utils/menuImport')).parseMenuFile;
    await present(await parse(file, settings));
  });
  const recognize = () => run('Распознаю меню…', async () => {
    // A forced scan applies once. If catalog verification or delivery fails,
    // the next attempt may reuse the completed scan after the server checks access.
    setFreshScan(false);
    const parsed = await post('/ai/menu/parse-photo', { image: photo, ...settings, reuse: !freshScan }, { dataAccountId });
    await present(parsed);
    setPhoto(null);
  });
  const submit = () => run('Сохраняю…', async () => {
    if (!stats.selected || stats.invalid) return;
    const saved = await post('/menu/import', { ...options, defaultType: settings.defaultType, categories: preview.categories },
      { dataAccountId, timeoutMs: 90000 });
    if (!Number.isInteger(saved?.createdDishes) || !Number.isInteger(saved?.hiddenDishes)) {
      throw new Error('Сервер не подтвердил результат. Обновите товары перед повторной загрузкой.');
    }
    setResult(saved);
    try { await onImported(); }
    catch { setError('Импорт сохранён. Обновите страницу для загрузки новых товаров.'); }
  });
  const ready = rows.length > 0;
  const footer = <div className="mi-footer">
    {!!error && <p role="alert" className="mi-error">{error}</p>}
    {ready && !result && stats.invalid > 0 && <button className="mi-error" type="button" onClick={() => {setFilter('issues');setQuery('');}}>Исправить ошибки ({stats.invalid})</button>}
    {busy ? <span role="status"><Loader2 size={16} className="animate-spin" />{busy}</span> :
      <div className="mi-actions">
        <button type="button" className="mi-button" onClick={result || (!photo && !ready) ? onClose : reset}>{result ? 'Готово' : photo || ready ? 'Другой файл' : 'Закрыть'}</button>
        {!result && (photo
          ? <button className="mi-button mi-primary" type="button" onClick={recognize}>Распознать с ИИ</button>
          : ready && <button type="button" className="mi-button mi-primary" disabled={!stats.selected || !!stats.invalid} onClick={submit}>Импортировать ({stats.selected})</button>)}
      </div>}
  </div>;

  return <Modal title="Импорт товаров и меню" section={getCurrentWorkspace()?.name || 'Товары'} wide
    onClose={busy ? undefined : onClose} legacyLight={false} footer={footer}>
    <div className="mi-panel">
      {result ? <ImportResult result={result} /> : !ready && !photo ? <>
        <input hidden ref={picker} type="file" accept=".csv,.tsv,.txt,.xlsx,.xls,.pdf,.docx,.jpg,.jpeg,.png,.webp"
          onChange={event => {const file = event.target.files?.[0]; event.target.value = ''; if (file) readFile(file);}} />
        <button className="mi-picker" type="button" disabled={!!busy} onClick={() => picker.current.click()}
          onDragOver={event => event.preventDefault()} onDrop={event => {
            event.preventDefault();
            if (event.dataTransfer.files.length !== 1) setError('Загружайте по одному файлу.');
            else readFile(event.dataTransfer.files[0]);
          }}>
          <FileUp size={26} /><strong>Выберите или перетащите файл</strong>
          <span>Excel, CSV, PDF, Word или фотография · до 15 МБ</span>
        </button>
        <div className="mi-pair">
          <label>Раздел, если не указан<input value={kind} onChange={e => setKind(e.target.value)} disabled={!!busy} /></label>
          <label>Папка, если не указана<input value={fallback} onChange={e => setFallback(e.target.value)} disabled={!!busy} /></label>
        </div>
        <p>Таблицы, текстовые PDF и техкарты DOCX читаются на устройстве. Для фото нужна модель с поддержкой изображений. Перед сохранением вы сможете проверить каждую строку.</p>
        <button type="button" className="mi-button" onClick={() => downloadCsv('menu-template.csv', [columns.map(csvCell), example.map(csvCell)])}><Download size={15}/>Шаблон CSV для Excel</button>
      </> : photo ? <>
        <img className="mi-photo" src={photo} alt="Фото меню для распознавания" />
        <strong>{fileName}</strong>
        <p>До 10 минут используем готовый результат для этого фото. Если его нет, отправим снимок выбранному провайдеру ИИ. Запрос может быть платным. Перед импортом сверьте названия и цены.</p>
        <div className="mi-options"><label><input type="checkbox" checked={freshScan} disabled={!!busy} onChange={e => setFreshScan(e.target.checked)} />Распознать заново, даже если результат уже есть</label></div>
      </> : <>
        <div className="mi-summary"><strong><FileText size={17} />{fileName}</strong><span>Папок {preview.categories.length} · С составом {stats.recipes}</span></div>
        <dl>{[['Новые',stats.added],['Изменения',stats.updated],['Пропуск',stats.skipped],['Проверить',stats.review]].map(([label,count]) =>
          <div key={label}><dt>{label}</dt><dd>{count}</dd></div>)}</dl>
        {warnings.map((w,index) => <p className="mi-warning" key={index}><TriangleAlert size={15}/>{w}</p>)}
        {stats.hidden > 0 && <p className="mi-warning"><TriangleAlert size={15}/>Новые товары без положительной цены ({stats.hidden}) будут скрыты в кассе. Укажите цену в списке или добавьте её позже в карточке товара.</p>}
        <fieldset disabled={!!busy}>
          <div className="mi-options">
            {[['fillRecipes','Заполнить пустые составы'],['updatePrices','Обновить цены у совпадений'],['createWarehouseItems','Создать недостающее сырьё с нулевым остатком']].map(([key,title]) =>
              <label key={key}><input type="checkbox" checked={options[key]} onChange={e => setOptions({...options,[key]:e.target.checked})} />{title}</label>)}
          </div>
          <p>Совпадение по разделу, папке и названию. Существующий состав сохраняется. Сырьё связывается по названию и совместимым единицам.</p>
          <div className="mi-tools">
            <label><Search size={16} /><input type="search" aria-label="Найти в файле" placeholder="Товар или папка" value={query} onChange={e=>{setQuery(e.target.value);setLimit(pageSize);}} /></label>
            <Select aria-label="Фильтр строк импорта" value={filter} onChange={e=>{setFilter(e.target.value);setLimit(pageSize);}}>
              {filters.map(([id,label])=><option key={id} value={id}>{label}</option>)}
            </Select>
          </div>
          <div className="mi-select"><span>Найдено {shown.length} из {rows.length}</span>
            <button type="button" onClick={()=>selectShown(true)}>Выбрать</button>
            <button type="button" onClick={()=>selectShown(false)}>Снять</button>
          </div>
          <ul>{shown.slice(0,limit).map(row=><Row key={row.id} row={row} patch={values=>patch(row.id,values)} />)}</ul>
          {shown.length > limit && <button type="button" className="mi-button" onClick={()=>setLimit(limit+pageSize)}>Показать ещё {Math.min(shown.length-limit,pageSize)}</button>}
        </fieldset>
      </>}
    </div>
  </Modal>;
}
