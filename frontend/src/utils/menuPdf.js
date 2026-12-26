// Текстовые меню и техкарты. Те же правила для количества и цены используются
// в строках CSV и Excel. Никакие данные не отправляются за пределы устройства.
const UNITS = {
  г: 'g', гр: 'g', g: 'g', gr: 'g', кг: 'kg', kg: 'kg',
  мл: 'ml', ml: 'ml', л: 'l', l: 'l', шт: 'pcs', штук: 'pcs', pc: 'pcs', pcs: 'pcs',
  уп: 'pack', упак: 'pack', pack: 'pack', бут: 'bottle', bottle: 'bottle', кор: 'box', box: 'box',
};
const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const AMOUNT = /^(?:\d{1,3}(?: \d{3})+|\d+)(?:[.,]\d+)?$/;
const CURRENCY = /\s*(?:₽|руб\.?|р\.|RUB)$/i;

export function parseMenuAmount(value, label) {
  const text = clean(value);
  if (!text) return undefined;
  if (text.length > 64) throw new Error(`${label} указана неверно. Проверьте сумму в рублях.`);
  const raw = text.replace(CURRENCY, '');
  const amount = Number(raw.replaceAll(' ', '').replace(',', '.'));
  if (!AMOUNT.test(raw) || !Number.isFinite(amount) || amount > 45035996273704.95 ||
      (label === 'Цена' && /[.,]\d{2}.*[1-9]/.test(raw))) {
    throw new Error(`${label} «${text}» указана неверно. Проверьте сумму в рублях.`);
  }
  return amount;
}

const INGREDIENT = /^(.+?)(?:\s+|:\s*|(?<=\p{L}))((?:\d{1,3}(?: \d{3})+|\d+)(?:[.,]\d+)?)\s*([а-яa-z]+)\.?$/iu;
const EXTRA_AMOUNT = /\d\s*(?:мл|гр?|кг|шт|л|l|ml|kg|g|pcs)\.?(?=[\s,;/]|$)/i;
export function parseMenuRecipe(text) {
  const recipe = [], warnings = [];
  for (const part of String(text ?? '').split(/[|\r\n]/).map(clean).filter(Boolean)) {
    const m = part.length < 2000 ? part.match(INGREDIENT) : null;
    const name = m?.[1].replace(/\s*:\s*$/, '').trim();
    const quantity = Number(m?.[2].replaceAll(' ', '').replace(',', '.'));
    const unit = UNITS[m?.[3]?.toLowerCase()];
    if (!name || typeof unit !== 'string' || !Number.isFinite(quantity) || quantity <= 0 || quantity > 1e12 ||
        /[-+,/–—]$/.test(name) || EXTRA_AMOUNT.test(name)) {
      warnings.push(`Состав не загружен. Уточните количество и единицу в строке «${part.slice(0, 120)}».`);
    } else {
      recipe.push({ name, quantity, unit });
    }
  }
  // Неполный рецепт меняет и себестоимость, и списание сырья при каждой продаже.
  return { recipe: warnings.length ? [] : recipe, warnings };
}

const META = /^(?:тк\s*(?:№|N|#)|выход\s*[:–-]?\s*\d)/i;
const OUTPUT = /выход\s*[:–-]?\s*([\d.,]+\s*(?:гр|г|мл|кг|л|шт\.?|ml|kg|g|l|pcs))/i;
const PRICE = /(?:цена(?:\s+продажи)?\s*[:–-]?\s*)([^·|;]+)/i;
const PRICE_TAIL = /(?:^|\s)(\d+(?: \d{3})*(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?|RUB)$/i;
const NUMBER = /\d+(?: \d{3})*(?:[.,]\d+)?/.source;
const UNIT = /мл|ml|л|l|кг|kg|гр?|g|шт\.?|pcs/.source;
const SIZE = new RegExp(String.raw`^(${NUMBER})\s*(${UNIT})?$`, 'i');
const SIZE_TAIL = new RegExp(String.raw`(?:^|\s)((?:${NUMBER}\s*(?:${UNIT})?\s*/\s*)*${NUMBER}\s*(?:${UNIT}))$`, 'i');
const PRICE_LINE = new RegExp(String.raw`^(.+?)\s+(${NUMBER}(?:\s*/\s*${NUMBER})*)\s*(₽|руб\.?|RUB)?$`, 'i');
const SIZE_LABELS = { ml: 'мл', l: 'л', kg: 'кг', g: 'г', pcs: 'шт' };

function sizeParts(value) {
  const parts = value.split('/').map(s => s.trim().match(SIZE));
  const unit = parts.at(-1)?.[2];
  if (!unit || parts.some(p => !p || !(Number(p[1].replaceAll(' ', '').replace(',', '.')) > 0))) return [];
  return parts.map(([, qty, u]) => `${qty.replaceAll(' ', '').replace('.', ',')} ${SIZE_LABELS[UNITS[(u || unit).toLowerCase().replace('.', '')]]}`);
}

// "250 / 350 мл" и "200 / 250 ₽" связываются по порядку, без пересчёта цены.
export function menuVariants(name, output, price) {
  name = clean(name);
  if (name.length > 2000 || clean(output).length > 2000 || clean(price).length > 2000) {
    throw new Error('Проверьте длину названия, объёма и цены. Возможно, пропущен разделитель.');
  }
  const tail = name.match(SIZE_TAIL);
  const inName = tail ? sizeParts(tail[1]) : [];
  const sizes = output ? sizeParts(clean(output)) : inName;
  if (output && !sizes.length) throw new Error(`Укажите единицу и размер порции «${output}».`);
  const prices = clean(price).split('/').map(s => parseMenuAmount(s, 'Цена'));
  if (prices.length > 1 && (sizes.length !== prices.length || prices.includes(undefined))) {
    throw new Error('Для каждого размера укажите цену в том же порядке.');
  }
  if (inName.length && output && inName.join('/') !== sizes.join('/')) {
    throw new Error(`Размер в названии «${name}» отличается от выхода «${output}».`);
  }
  if (sizes.length > 1 && prices.length !== sizes.length) {
    throw new Error('Для нескольких размеров укажите цены через «/» или разделите товар на строки.');
  }
  if (!sizes.length || (inName.length === 1 && !output)) {
    return [{ name, price: prices[0], output: inName[0] }];
  }
  const base = (inName.length ? name.slice(0, tail.index) : name).trim().replace(/\s*[·–—-]$/, '');
  if (!base) throw new Error('Не указано название товара.');
  return sizes.map((size, i) => ({ name: `${base} ${size}`, output: size, price: prices[i] }));
}

function parsePriceLine(line) {
  const m = line.match(PRICE_LINE);
  if (!m || (!m[3] && !/[a-zа-я]$/i.test(m[1]))) return null;
  const name = m[1].replace(/\s*(?:\.{2,}|[–—]|\s-)$/, '').trim();
  if (!m[3] && !name.match(SIZE_TAIL)) return null;
  if (/(?:₽|руб\.?|RUB)\s+/i.test(name) || /[-+/]$/.test(name)) {
    throw new Error(`Проверьте цену и название в строке «${line}».`);
  }
  return menuVariants(name, '', m[2]);
}

function addOutputToRepeatedNames(dishes) {
  const sizes = new Map();
  for (const dish of dishes) {
    const key = dish.name.toLowerCase();
    if (!sizes.has(key)) sizes.set(key, new Set());
    sizes.get(key).add(dish.output);
  }
  for (const dish of dishes) {
    if (dish.output && sizes.get(dish.name.toLowerCase()).size > 1) dish.name += ' ' + dish.output;
  }
}

// Поддерживаем старые карты «Категория / Блюдо / ТК № … · выход … / состав»
// и обычные прайсы с валютой или с объёмом перед ценой.
export function parseMenuLines(rawLines, { defaultCategory, defaultType } = {}) {
  const lines = (rawLines || []).map(clean).filter(l => l && !/состав\s+блюд|^по\s+технологическ|^меню$|^(?:стр\.?\s*)?\d+(?:\s+из\s+\d+)?$/i.test(l));
  if (lines.some(l => l.length > 2000)) throw new Error('В меню есть слишком длинная строка. Проверьте разделители.');
  const cards = lines.some(line => META.test(line));
  const folders = new Map(), warnings = new Set();
  let category = '', dish = null, parts = [];
  function add(item) {
    if (!category) {
      category = clean(defaultCategory) || 'Без категории';
      warnings.add(`Для строк без папки выбрана «${category}».`);
    }
    const key = category.toLowerCase();
    if (!folders.has(key)) {
      const folder = { name: category, dishes: [] };
      if (defaultType) folder.type = defaultType;
      folders.set(key, folder);
    }
    folders.get(key).dishes.push(item);
  }
  function finish() {
    if (!dish) return;
    const parsed = parseMenuRecipe(parts.join('|'));
    dish.recipe = parsed.recipe;
    if (parsed.warnings.length) dish.warnings = parsed.warnings;
    add(dish);
    dish = null;
    parts = [];
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (cards && (META.test(line) || (dish && /^цена(?:\s|:)/i.test(line)))) {
      if (!dish) continue;
      const output = line.match(OUTPUT)?.[1];
      if (output) dish.output = output;
      const price = line.match(PRICE)?.[1] || line.match(PRICE_TAIL)?.[1];
      if (price) dish.price = parseMenuAmount(price, 'Цена');
    } else if (cards && META.test(lines[i + 1])) {
      finish();
      dish = { name: line };
    } else if (cards && dish && (!META.test(lines[i + 2]) || /\d/.test(line))) {
      // Количество без единицы перед очередной картой не должно становиться папкой.
      parts.push(line);
    } else {
      const products = cards ? null : parsePriceLine(line);
      if (products) {
        for (const product of products) add({ ...product, recipe: [] });
      } else {
        finish();
        if (!cards && /₽|руб\.?$/i.test(line)) throw new Error(`Не удалось прочитать цену в строке «${line}».`);
        category = line.replace(/:$/, '');
      }
    }
  }
  finish();
  const categories = [...folders.values()];
  if (cards) categories.forEach(c => addOutputToRepeatedNames(c.dishes));
  return { categories, warnings: [...warnings] };
}

async function pageLines(page) {
  const { items } = await page.getTextContent();
  const elements = items.filter(item => item.str?.trim()).map(item => ({
    x: item.transform[4], y: Math.round(item.transform[5]), str: item.str,
  })).sort((a, b) => b.y - a.y);
  const rows = [];
  for (const el of elements) {
    if (!rows.length || rows.at(-1).y - el.y > 3) rows.push({ y: el.y, items: [] });
    rows.at(-1).items.push(el);
  }
  return rows.map(row => clean(row.items.sort((a, b) => a.x - b.x).map(i => i.str).join(' ')));
}

export async function readMenuPdf(file, useAttachment = true) {
  // В этой сборке есть Promise.withResolvers для старых мобильных браузеров.
  const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  if (typeof window !== 'undefined') {
    pdfjsLib.GlobalWorkerOptions.workerSrc = (await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')).default;
  }
  const task = pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false });
  try {
    const pdf = await task.promise;
    if (useAttachment) {
      const attachments = await pdf.getAttachments();
      const entry = Object.values(attachments || {}).find(a => a.filename?.toLowerCase() === 'okvion-menu.csv');
      if (entry) return { csv: entry.content };
    }
    const lines = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      lines.push(...await pageLines(page));
      page.cleanup();
    }
    return { lines };
  } catch (error) {
    if (error.name === 'PasswordException') {
      throw new Error('PDF защищён паролем. Загрузите копию без пароля.', { cause: error });
    }
    throw new Error('Не удалось прочитать PDF. Проверьте файл или загрузите меню в виде таблицы.', { cause: error });
  } finally {
    await task.destroy();
  }
}

export async function extractPdfLines(file) {
  return (await readMenuPdf(file, false)).lines;
}
