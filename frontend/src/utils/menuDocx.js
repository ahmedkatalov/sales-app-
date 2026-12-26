import { unzipSync } from 'fflate';
import { menuVariants, parseMenuRecipe } from './menuPdf.js';

const MAX_FILE = 15 * 1024 * 1024;
const MAX_XML = 6 * 1024 * 1024;
const DOCUMENT = 'word/document.xml';
const clean = value => String(value ?? '').replace(/\s+/gu, ' ').trim();

async function documentText(file) {
  if (file.size > MAX_FILE) throw new Error('Файл Word больше 15 МБ. Удалите лишние изображения или разделите документ.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let entries = 0;
  let length = 0;
  try {
    // Decompress only the main document. Never load media, macros or external relationships.
    const files = unzipSync(bytes, {
      filter(entry) {
        if (++entries > 4096) throw new Error();
        if (entry.name !== DOCUMENT) return false;
        if (length || !entry.originalSize || entry.originalSize > MAX_XML || entry.size > MAX_XML) throw new Error();
        length = entry.originalSize;
        return true;
      },
    });
    if (!length || files[DOCUMENT]?.length !== length) throw new Error();
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(files[DOCUMENT]);
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error();
    return xml;
  } catch {
    throw new Error('Не удалось открыть DOCX. Нужен документ Word без пароля, с текстом до 6 МБ.');
  }
}

// Word often splits a single quantity across several styled runs. Keep real
// paragraph and line breaks but join adjacent text runs without adding spaces.
function readTables(text) {
  const xml = new DOMParser().parseFromString(text, 'application/xml');
  const root = xml.documentElement;
  if (root.localName !== 'document' || xml.getElementsByTagName('parsererror').length) {
    throw new Error('Неверная структура документа Word.');
  }
  const ns = root.namespaceURI;
  const children = (node, tag) => Array.from(node.children).filter(el => el.namespaceURI === ns && el.localName === tag);
  const cellText = cell => children(cell, 'p').map(p => {
    let line = '';
    for (const el of p.getElementsByTagNameNS(ns, '*')) {
      if (el.localName === 't') line += el.textContent;
      if (el.localName === 'tab') line += ' ';
      if (el.localName === 'br' || el.localName === 'cr') line += '\n';
    }
    return line;
  }).join('\n').trim();
  const body = children(root, 'body')[0];
  return body ? children(body, 'tbl').map(table =>
    children(table, 'tr').map(row => children(row, 'tc').map(cellText))
  ) : [];
}

const unitName = { мл: 'мл', ml: 'мл', л: 'л', l: 'л', г: 'г', гр: 'г', g: 'г', кг: 'кг', kg: 'кг' };
const sizeList = /^(.*?)(?:^|\s)\(?(\d+(?:[.,]\d+)?\s*[а-яa-z]*(?:\s*\/\s*\d*(?:[.,]\d+)?\s*[а-яa-z]+|\s*\/\s*\d+)*?)\)?(?:\s+объ[её]м)?$/iu;

function splitSizes(value) {
  const title = clean(value).replace(/:$/, '').trim();
  if (title.length > 512) throw new Error('В таблице Word слишком длинное название. Проверьте столбцы техкарты.');
  const match = title.match(sizeList);
  if (!match) return { name: title, sizes: [] };
  const parts = match[2].split('/').map(part => part.trim().match(/^(\d+(?:[.,]\d+)?)?\s*([а-яa-z]*)$/iu));
  const last = unitName[parts.at(-1)?.[2].toLowerCase()];
  if (!last) return { name: title, sizes: [] };
  const sizes = parts.map(part => {
    const quantity = Number(part?.[1]?.replace(',', '.'));
    const unit = part?.[2] ? unitName[part[2].toLowerCase()] : last;
    return quantity > 0 && unit ? String(quantity).replace('.', ',') + ' ' + unit : null;
  });
  const invalid = sizes.includes(null) || new Set(sizes).size !== sizes.length;
  return { name: match[1].trim(), sizes: invalid ? [] : sizes, invalid };
}

const measures = { шот: 'шот', шота: 'шот', шотов: 'шот', слайс: 'слайс', слайса: 'слайс', слайсов: 'слайс', палочка: 'палочка', палочки: 'палочка', палочек: 'палочка' };
const words = { один: 1, одна: 1, два: 2, две: 2, три: 3, четыре: 4 };

function ingredientLine(line) {
  // A second measure in parentheses describes the same portion, not a second ingredient.
  const text = line.replace(/(\d\s*(?:гр?|мл))\s*\(\d+\s*шот(?:а|ов)?\)$/iu, '$1')
    .replace(/\s+\((\d+\s*шот(?:а|ов)?)\)$/iu, ' $1')
    .replace(/\s+(шот|слайс|палочка)\s+(\d+)$/iu, ' $2 $1');
  const match = text.match(/^(.+?)\s+([а-яё\d]+(?:\s*\/\s*[а-яё\d]+)*)\s*(шот(?:а|ов)?|слайс(?:а|ов)?|палоч(?:ка|ки|ек))$/iu);
  if (!match || /\d[а-яa-z]*$/iu.test(match[1])) return text;
  const counts = match[2].toLowerCase().split(/\s*\/\s*/).map(n => words[n] || Number(n));
  if (!counts.every(n => Number.isSafeInteger(n) && n > 0)) return text;
  return match[1] + ' (' + measures[match[3].toLowerCase()] + ') ' + counts.join('/') + ' шт';
}

function variants(lines, sizes) {
  const normalized = lines.map(ingredientLine);
  if (sizes.length < 2) return [parseMenuRecipe(normalized.join('\n'))];
  const rows = sizes.map(() => []);
  const uncertain = () => rows.map(() => ({ recipe: [], warnings: ['Состав не загружен. Сверьте дозировки для каждого объёма.'] }));
  for (const line of normalized) {
    // Only split a complete set of quantities, never copy one recipe to multiple servings.
    const match = line.match(/^(.+?)\s+(\d[\d.,а-яa-z\s/]*\/\s*\d[\d.,а-яa-z\s/]*)$/iu);
    if (!match) return uncertain();
    const doses = match[2].split('/').map(dose => dose.trim().match(/^(\d+(?:[.,]\d+)?)\s*([а-яa-z]*)$/iu));
    if (doses.length !== sizes.length || doses.some(dose => !dose) || !doses.at(-1)[2]) return uncertain();
    const unit = doses.at(-1)[2];
    if (doses.some(dose => dose[2] && dose[2].toLowerCase() !== unit.toLowerCase())) return uncertain();
    // A decreasing size with increasing amounts is often a reversed column order.
    if (sizes.length === 2 && sizes[0].split(' ')[1] === sizes[1].split(' ')[1]) {
      const number = s => parseFloat(s.replace(',', '.'));
      if ((number(sizes[0]) - number(sizes[1])) * (number(doses[0][1]) - number(doses[1][1])) < 0) return uncertain();
    }
    doses.forEach(([, quantity], i) => rows[i].push(match[1] + ' ' + quantity + ' ' + unit));
  }
  return rows.map(row => parseMenuRecipe(row.join('\n')));
}

export function parseMenuDocxRows(tables, { defaultCategory = '', defaultType = '' } = {}) {
  const warnings = [];
  const categories = [];
  let products = 0, ingredients = 0;
  for (const table of tables) {
    let category, section;
    let nameCol = 0, recipeCol = 1, priceCol = -1, outputCol = -1, outputUnit = '';
    for (const cells of table) {
      const headers = cells.map(clean);
      if (!headers.some(Boolean)) continue;
      if (cells.length === 1 && headers[0]) {
        section = splitSizes(headers[0]);
        category = null;
        if (section.invalid) warnings.push('Уточните объёмы в разделе «' + headers[0] + '».');
        continue;
      }
      const titleIndex = headers.findIndex(label => /^(?:название|наименование|позиция|напиток|блюдо)(?:\s+.*)?$/iu.test(label));
      const recipeIndex = headers.findIndex(label => /^(?:состав|ингредиенты|рецептура|сырьё)(?:\s+.*)?$/iu.test(label));
      const priceIndex = headers.findIndex(label => /^цена(?: продажи)?(?:[ ,(]*(?:₽|руб\.?|р\.)\)?)?$/iu.test(label));
      if (titleIndex >= 0 && (recipeIndex >= 0 || priceIndex >= 0)) {
        nameCol = titleIndex;
        recipeCol = recipeIndex;
        priceCol = priceIndex;
        outputCol = headers.findIndex(label => /^(?:объ[её]м|выход|порция)(?:[ ,(]|$)/iu.test(label));
        outputUnit = headers[outputCol]?.match(/(?:^|[ ,(])(мл|г|гр|л|кг)\)?$/iu)?.[1] || '';
        continue;
      }
      const title = splitSizes(headers[nameCol]);
      if (!title.name || (!headers[recipeCol] && !headers[priceCol])) {
        warnings.push('Пропущена строка без названия или состава «' + headers.find(Boolean).slice(0, 80) + '».');
        continue;
      }
      if (!category) {
        const name = section?.name || clean(defaultCategory) || 'Без категории';
        if (!section?.name && !clean(defaultCategory)) warnings.push('Проверьте папку для строк без заголовка раздела.');
        category = { name, dishes: [] };
        if (clean(defaultType)) category.type = clean(defaultType);
        categories.push(category);
      }
      const lines = (cells[recipeCol] || '').split(/\r?\n|\|/).map(clean).filter(Boolean);
      if (lines.length > 500 || lines.some(line => line.length > 512)) {
        throw new Error('Разделите состав на строки по одному ингредиенту в каждой.');
      }
      const note = splitSizes(lines[0]);
      const hasNote = !note.name && note.sizes.length > 1;
      let sizes = title.sizes.length ? title.sizes : section?.sizes.length === 1 ? section.sizes : [];
      if (headers[outputCol]) {
        const value = headers[outputCol];
        const output = splitSizes(outputUnit && /\d$/.test(value) ? value + ' ' + outputUnit : value);
        if (!output.sizes.length || output.name || (title.sizes.length && title.sizes.join('/') !== output.sizes.join('/'))) {
          throw new Error('Проверьте размер порции «' + headers[nameCol] + '» в столбце выхода.');
        }
        sizes = output.sizes;
      }
      const prices = headers[priceCol] ? menuVariants(title.name, sizes.join('/'), headers[priceCol]) : [];
      let reason;
      if (title.invalid || (hasNote && note.sizes.join('/') !== sizes.join('/'))) {
        reason = 'Состав не загружен. Сверьте объёмы в названии и составе «' + lines[0] + '».';
      } else if (normalizedCoffeeConflict(lines)) {
        reason = 'Состав не загружен. Проверьте, не учтены ли зёрна и эспрессо дважды.';
      }
      const recipes = reason ? [] : variants(hasNote ? lines.slice(1) : lines, sizes);
      (sizes.length ? sizes : ['']).forEach((size, i) => {
        const dish = { name: [title.name, size].filter(Boolean).join(' '), recipe: recipes[i]?.recipe || [] };
        if (size) dish.output = size;
        if (prices[i]) dish.price = prices[i].price;
        if (reason) dish.warnings = [reason];
        else if (recipes[i]?.warnings?.length) dish.warnings = recipes[i].warnings;
        products++;
        ingredients += dish.recipe.length;
        if (products > 10000 || ingredients > 100000) throw new Error('Слишком много товаров или ингредиентов. Разделите техкарту на несколько файлов.');
        category.dishes.push(dish);
      });
    }
  }
  if (!categories.length) throw new Error('В Word не найдена таблица с названием и составом в отдельных столбцах.');
  return { categories, warnings };
}

function normalizedCoffeeConflict(lines) {
  return lines.some(line => /кофе.*з[её]р|з[её]р.*кофе/iu.test(line)) && lines.some(line => /эспрессо/iu.test(line));
}

export async function parseMenuDocx(file, options = {}) {
  return parseMenuDocxRows(readTables(await documentText(file)), options);
}
