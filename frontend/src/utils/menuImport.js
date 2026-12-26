import { menuVariants, parseMenuAmount, parseMenuLines, parseMenuRecipe, readMenuPdf } from './menuPdf.js';

export { parseMenuRecipe };

const FILE_LIMIT = 15 * 1024 * 1024;
const MAX_PRODUCTS = 10000;
const MAX_COLUMNS = 128;
const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const header = value => clean(value).toLowerCase().replaceAll('ё', 'е')
  .replace(/[,\s(]*(?:₽|руб\.?|rub)\)?$/i, '').trim();

const HEADERS = {
  name: ['название', 'наименование', 'товар', 'блюдо', 'название товара', 'наименование товара', 'название блюда', 'name'],
  type: ['тип', 'тип товара', 'раздел', 'type'],
  category: ['папка', 'категория', 'группа', 'category'],
  cost: ['себестоимость', 'с/с', 'cost'],
  price: ['цена продажи', 'цена', 'стоимость', 'розничная цена', 'price'],
  recipe: ['состав', 'рецепт', 'ингредиенты', 'recipe'],
  note: ['комментарий', 'примечание', 'note'],
  output: ['объем', 'объем, мл', 'объем (мл)', 'объем мл', 'выход', 'выход, г', 'выход (г)', 'порция', 'output'],
};
const LEGACY = ['name', 'type', 'category', 'cost', 'price', 'recipe', 'note'];

function columnLayout(row) {
  const keys = row.map(cell => Object.keys(HEADERS).find(key => HEADERS[key].includes(header(cell))));
  const indexes = {};
  if (!keys.includes('name')) {
    if (keys.includes('price') || keys.includes('recipe')) throw new Error('В таблице не найден столбец «Название».');
    if (row.length < 3 || row.length > LEGACY.length) throw new Error('Укажите заголовки таблицы, начиная с «Название».');
    return { start: 0, indexes: Object.fromEntries(LEGACY.map((key, index) => [key, index])) };
  }
  keys.forEach((key, index) => {
    if (!key) return;
    if (key in indexes) throw new Error(`Столбец «${row[index]}» встречается дважды.`);
    indexes[key] = index;
  });
  return { start: 1, indexes };
}

function checkMenu(menu) {
  const count = menu.categories.reduce((n, c) => n + c.dishes.length, 0);
  if (!count) throw new Error('В файле нет позиций меню.');
  if (count > MAX_PRODUCTS) throw new Error('Разделите меню на файлы по 10 000 товаров или меньше.');
  return menu;
}

export function parseMenuRows(rows, { defaultType, defaultCategory } = {}) {
  const first = rows.findIndex(row => row.some(cell => clean(cell)));
  if (first === -1) throw new Error('Таблица пуста.');
  const { start, indexes } = columnLayout(rows[first]);
  const warnings = new Set();
  const folders = new Map();
  const width = start ? rows[first].length : LEGACY.length;
  const label = header(rows[first][indexes.output]);
  const outputUnit = label.includes('мл') ? 'мл' : label.includes('г') ? 'г' : '';
  let ingredients = 0;
  for (let i = first + start; i < rows.length; i++) {
    const row = rows[i];
    if (!row.some(cell => clean(cell))) continue;
    try {
      if (row.length > width && row.slice(width).some(cell => clean(cell))) {
        throw new Error('Лишние столбцы. Проверьте разделители и кавычки.');
      }
      const cell = key => clean(row[indexes[key]]);
      const name = cell('name');
      if (!name) throw new Error('Не указано название товара.');
      const type = cell('type') || clean(defaultType);
      const category = cell('category') || clean(defaultCategory);
      if (!type) throw new Error('Укажите тип товара в файле или выберите раздел для импорта.');
      if (!category) throw new Error('Укажите папку товара в файле или выберите папку для импорта.');
      if (!cell('type')) warnings.add(`Для строк без типа выбран раздел «${type}».`);
      if (!cell('category')) warnings.add(`Для строк без папки выбрана «${category}».`);
      const key = JSON.stringify([type.toLowerCase(), category.toLowerCase()]);
      if (!folders.has(key)) folders.set(key, { name: category, type, dishes: [] });
      const folder = folders.get(key);
      const cost = parseMenuAmount(cell('cost'), 'Себестоимость');
      let output = cell('output');
      if (outputUnit && /\d$/.test(output)) output += ' ' + outputUnit;
      const variants = menuVariants(name, output, cell('price'));
      const parsed = parseMenuRecipe(row[indexes.recipe]);
      if (variants.length > 1 && (parsed.recipe.length || cost !== undefined)) {
        throw new Error('Разделите размеры по строкам, чтобы у каждой порции были свои состав и себестоимость.');
      }
      if (cell('note')) parsed.warnings.push(cell('note'));
      for (const product of variants) {
        const dish = { ...product, cost, recipe: parsed.recipe };
        if (parsed.warnings.length) dish.warnings = parsed.warnings;
        folder.dishes.push(dish);
      }
      ingredients += parsed.recipe.length;
      if (ingredients > 100000) throw new Error('В одном файле допускается до 100 000 строк состава.');
    } catch (error) {
      throw new Error(`Строка ${i + 1}. ${error.message}`, { cause: error });
    }
  }
  return checkMenu({ categories: [...folders.values()], warnings: [...warnings] });
}

// Разделитель определяется один раз для всего файла, вне кавычек.
// Строка состава может содержать перевод строки, запятую или точку с запятой.
function delimiterFor(text) {
  let quoted = false, comma = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    if (quoted) continue;
    if (char === ';' || char === '\t') return char;
    if (char === ',') comma = true;
    if (char === '\n') break;
  }
  return comma ? ',' : '';
}

function csvRows(text, delimiter) {
  const rows = [];
  let row = [], value = '', quoted = false, closed = false;
  for (let i = 0; i <= text.length; i++) {
    const char = text[i] ?? '\n';
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        value += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
        closed = true;
      } else value += char;
    } else if (char === delimiter || char === '\n') {
      row.push(value.trim());
      value = '';
      closed = false;
      if (row.length > MAX_COLUMNS) throw new Error('В таблице слишком много столбцов. Проверьте разделитель.');
      if (char === '\n') {
        if (row.some(Boolean)) rows.push(row);
        if (rows.length > MAX_PRODUCTS + 1) throw new Error('Разделите меню на файлы по 10 000 товаров или меньше.');
        row = [];
      }
    } else if (closed && !/\s/.test(char)) {
      throw new Error(`Строка ${rows.length + 1}. Проверьте кавычки и разделитель.`);
    } else if (char === '"' && !closed && !value.trim()) {
      quoted = true;
    } else value += char;
  }
  if (quoted) throw new Error('Незакрытые кавычки в таблице.');
  return rows;
}

function parseTextMenu(lines, options) {
  if (!lines.length) throw new Error('Текст не найден. Для скана понадобится таблица или PDF с текстовым слоем.');
  const result = checkMenu(parseMenuLines(lines, options));
  if (!options.defaultType) result.warnings.push('В текстовом меню нет типа товаров. Укажите раздел для импорта.');
  return result;
}

export function parseMenuCsv(text, options = {}) {
  const source = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/^(?:[ \t]*\n)+/, '');
  if (!source.trim()) throw new Error('Файл пуст.');
  const sep = source.match(/^sep=([;,\t])\n/i);
  const delimiter = sep?.[1] || delimiterFor(source);
  if (!delimiter || (!sep && delimiter === ',' && /^[^,\n]*\d,\d+\s*(?:₽|руб\.?|RUB)\s*(?:\n|$)/i.test(source))) {
    return parseTextMenu(source.split('\n'), options);
  }
  return parseMenuRows(csvRows(source.slice(sep?.[0].length || 0), delimiter), options);
}

function decodeText(data) {
  if (data.byteLength > FILE_LIMIT) throw new Error('Размер таблицы превышает 15 МБ.');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return new TextDecoder('windows-1251').decode(data);
  }
}

async function parseExcel(file, options) {
  const XLSX = await import('xlsx');
  const data = new Uint8Array(await file.arrayBuffer());
  const isZip = data[0] === 0x50 && data[1] === 0x4b;
  const isXls = data[0] === 0xd0 && data[1] === 0xcf;
  if (!isZip && !isXls) throw new Error('Не удалось прочитать книгу Excel. Проверьте формат файла.');
  let book;
  try {
    book = XLSX.read(data, { type: 'array', sheetRows: MAX_PRODUCTS + 2, cellHTML: false });
  } catch (error) {
    throw new Error('Не удалось открыть книгу Excel. Проверьте, что файл исправен и не защищён паролем.', { cause: error });
  }
  const sheets = book.SheetNames.filter((_, i) => !book.Workbook?.Sheets?.[i]?.Hidden);
  const selected = sheets.find(name => /^(?:меню|товары|menu|products)$/i.test(name.trim())) || sheets[0];
  const sheet = book.Sheets[selected];
  if (!sheet?.['!ref']) throw new Error('В книге Excel нет данных для импорта.');
  const range = XLSX.utils.decode_range(sheet['!fullref'] || sheet['!ref']);
  if (range.e.r - range.s.r > MAX_PRODUCTS || range.e.c - range.s.c >= MAX_COLUMNS) {
    throw new Error('На листе Excel допускается до 10 000 товаров и 128 столбцов.');
  }
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '', blankrows: false });
  const result = parseMenuRows(rows, options);
  if (sheets.length > 1) result.warnings.push(`В книге несколько листов. Загружен только лист «${selected}».`);
  return result;
}

export async function parseMenuFile(file, options = {}) {
  if (file.size > FILE_LIMIT) throw new Error('Выберите файл до 15 МБ.');
  const ext = file.name?.split('.').pop().toLowerCase();
  if (ext === 'pdf' || file.type === 'application/pdf') {
    const { csv, lines } = await readMenuPdf(file);
    return csv ? parseMenuCsv(decodeText(csv), options) : parseTextMenu(lines, options);
  }
  if (['xlsx', 'xls'].includes(ext)) return parseExcel(file, options);
  if (!['csv', 'tsv', 'txt'].includes(ext)) throw new Error('Выберите файл CSV, TSV, Excel, TXT или PDF.');
  return parseMenuCsv(decodeText(await file.arrayBuffer()), options);
}
