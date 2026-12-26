import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { parseMenuCsv, parseMenuFile, parseMenuRecipe } from '../src/utils/menuImport.js';
import { parseMenuLines } from '../src/utils/menuPdf.js';

const defaults = { defaultType: 'Бар', defaultCategory: 'Напитки' };
const products = menu => menu.categories.flatMap(c => c.dishes);

test('CSV accepts BOM, quotation, multiline cells, decimal commas and reordered headings', () => {
  const csv = '\uFEFF"Тип";"Название";"Цена продажи, ₽";"Папка";"Состав";"Комментарий";"Себестоимость"\r\n' +
    'Бар;"Кофе ""Супер""; XL";"1\u00a0234,56 ₽";Горячие;"Зерно 18г\r\nМолоко 110,5 мл";"Без сахара";32,4567\r\n' +
    'БАР;Какао;250;горячие;;;\r\nКухня;Какао;250;горячие;;;';
  const parsed = parseMenuCsv(csv);
  assert.equal(parsed.categories.length, 2);
  assert.equal(parsed.categories[0].dishes.length, 2);
  assert.equal(parsed.categories[0].type, 'Бар');
  const [first] = products(parsed);
  assert.equal(first.name, 'Кофе "Супер"; XL');
  assert.equal(first.price, 1234.56);
  assert.equal(first.cost, 32.4567);
  assert.deepEqual(first.recipe, [{ name: 'Зерно', quantity: 18, unit: 'g' }, { name: 'Молоко', quantity: 110.5, unit: 'ml' }]);
  assert.deepEqual(first.warnings, ['Без сахара']);
});

test('Legacy CSV and the old exported sales columns cannot be mistaken for recipes', () => {
  const exportCsv = 'Название;Тип;Папка;Себестоимость;Цена продажи;Кол-во;Выручка;Валовая прибыль\nТорт;Кухня;Десерты;80;150;50;7500;3500';
  const [item] = products(parseMenuCsv(exportCsv));
  assert.deepEqual(item.recipe, []);
  assert.equal(item.price, 150);
  assert.equal(item.cost, 80);
  const [legacy] = products(parseMenuCsv('Булка,Кухня,Выпечка,"10,20",30,"Мука 0,1 кг | Дрожжи 4 г"'));
  assert.equal(legacy.cost, 10.2);
  assert.equal(legacy.recipe.length, 2);
  assert.equal(legacy.recipe[0].unit, 'kg');
});

test('TSV, sep directive, defaults and Windows-1251', async () => {
  const tsv = 'Название\tЦена\nВода\t150,20';
  const parsed = parseMenuCsv(tsv, defaults);
  assert.equal(parsed.categories[0].type, 'Бар');
  assert.equal(parsed.categories[0].name, 'Напитки');
  assert.equal(parsed.warnings.length, 2);
  assert.equal(products(parsed)[0].price, 150.2);
  assert.equal(products(parseMenuCsv('sep=;\nНазвание;Цена\nВода;125', defaults))[0].price, 125);
  assert.throws(() => parseMenuCsv(tsv), /тип/);
  assert.throws(() => parseMenuCsv(tsv, { defaultType: 'Бар' }), /папк/);
  const bytes = Buffer.concat([Buffer.from('name,price\n'), Buffer.from([0xc2, 0xee, 0xe4, 0xe0]), Buffer.from(',125')]);
  const [water] = products(await parseMenuFile(new File([bytes], 'file.CSV'), defaults));
  assert.equal(water.name, 'Вода');
});

test('Malformed money, extra fields and broken quotes do not produce free items', () => {
  const header = 'Название;Цена\n';
  for (const value of ['abc', '1,0001', '123.456', '-0.01', '1 23', '13р50', '=10+2', '1e300', '250;20', '100/200']) {
    assert.throws(() => parseMenuCsv(header + 'Товар;' + value, defaults), /Строка 2/);
  }
  assert.throws(() => parseMenuCsv(header + 'Товар;"100', defaults), /кавычки/i);
  assert.throws(() => parseMenuCsv('Название;Цена;Цена продажи\nКофе;200;100', defaults), /дважды/);
  assert.equal(products(parseMenuCsv(header + 'Товар;', defaults))[0].price, undefined);
  assert.equal(products(parseMenuCsv(header + 'Товар;0', defaults))[0].price, 0);
});

test('Multiple sizes align with individual prices, never duplicate one recipe', () => {
  const csv = 'Название;Объём, мл;Цена продажи\nЧай;250 / 400;90 / 130';
  const items = products(parseMenuCsv(csv, defaults));
  assert.deepEqual(items.map(item => [item.name, item.price]), [['Чай 250 мл', 90], ['Чай 400 мл', 130]]);
  assert.throws(() => parseMenuCsv(csv.replace('90 / 130', '90'), defaults), /размер/);
  assert.throws(() => parseMenuCsv('Название;Цена;Состав\nКофе 100/200 мл;90/130;Кофе 10 г', defaults), /размер/);
  const text = 'Бар\nМорс 300 / 500 ml 150 / 200 ₽\nЯблоко 200 ₽';
  assert.deepEqual(products(parseMenuCsv(text, defaults)).map(item => item.price), [150, 200, 200]);
});

test('Recipes need explicit quantities and units, otherwise the whole recipe is withheld', () => {
  const raw = 'Соус 0,025 л | Пюре 1 000 гр | Пакет 1 уп | Вода 1 бут | Сок 2 кор | Яйцо 1 шт.';
  const parsed = parseMenuRecipe(raw);
  assert.deepEqual(parsed.recipe.map(i => [i.unit, i.quantity]), [['l', 0.025], ['g', 1000], ['pack', 1], ['bottle', 1], ['box', 2], ['pcs', 1]]);
  for (const invalid of ['Мята горсть', 'Мука 5', '20 мл', 'Зерно -5 г', 'Корица 0 г', 'Сироп 25/50 мл', 'Мука 10г, стакан 1шт']) {
    const result = parseMenuRecipe('Сахар 10 г | ' + invalid);
    assert.deepEqual(result.recipe, [], invalid);
    assert.equal(result.warnings.length, 1);
  }
});

test('Legacy PDF metadata keeps recipe output variants, price and categories', () => {
  const parsed = parseMenuLines([
    'Меню — состав блюд', 'Завтраки', 'Каша', 'ТК № 1 · выход 150 г · цена 199,50 ₽', 'Хлопья 50 гр',
    'Каша', 'ТК № 2 · выход 300 г · 299 ₽', 'Хлопья 100 г', 'Десерты', 'Торт', 'Выход 80 г', 'Крем 20 г',
  ]);
  assert.equal(parsed.categories[1].name, 'Десерты');
  const [small, large, dessert] = products(parsed);
  assert.equal(small.name, 'Каша 150 г');
  assert.equal(small.recipe[0].quantity, 50);
  assert.equal(small.price, 199.5);
  assert.equal(large.price, 299);
  assert.equal(large.name, 'Каша 300 г');
  assert.equal(dessert.name, 'Торт');
  assert.equal(dessert.price, undefined);
  assert.equal(dessert.output, '80 г');
});

test('Real binary workbook selects the menu sheet and announces additional sheets', async () => {
  const XLSX = await import('xlsx');
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Справка']]), 'Описание');
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['Название', 'Тип', 'Категория', 'Цена продажи', 'Состав'],
    ['Торт', 'Кухня', 'Десерты', 155.75, 'Крем 20 г'],
  ]), 'Меню');
  const file = new File([XLSX.write(book, { type: 'array', bookType: 'xlsx' })], 'menu.xlsx');
  const parsed = await parseMenuFile(file);
  assert.equal(products(parsed)[0].price, 155.75);
  assert.equal(products(parsed)[0].recipe[0].name, 'Крем');
  assert.match(parsed.warnings[0], /Меню/);
});

// A real, minimal PDF with no text layer. Only the exact menu attachment is importable.
function pdfWithAttachment(filename) {
  const csv = 'Название;Тип;Папка;Цена;Состав\nКекс;Кухня;Выпечка;100;Мука 40 г';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(' + filename + ') 4 0 R] >> >> >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 500] >>',
    '<< /Type /Filespec /F (' + filename + ') /EF << /F 5 0 R >> >>',
    '<< /Type /EmbeddedFile /Length ' + Buffer.byteLength(csv) + ' >>\nstream\n' + csv + '\nendstream',
  ];
  let pdf = '%PDF-1.6\n';
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  objects.forEach((obj, index) => {
    xref += String(Buffer.byteLength(pdf)).padStart(10, '0') + ' 00000 n \n';
    pdf += (index + 1) + ' 0 obj\n' + obj + '\nendobj\n';
  });
  return new File([pdf + xref + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + Buffer.byteLength(pdf) + '\n%%EOF'], 'menu.pdf');
}

test('PDF prefers the embedded menu CSV and ignores unrelated files', async () => {
  const parsed = await parseMenuFile(pdfWithAttachment('okvion-menu.csv'));
  assert.equal(products(parsed)[0].price, 100);
  assert.equal(products(parsed)[0].recipe[0].quantity, 40);
  await assert.rejects(parseMenuFile(pdfWithAttachment('other.csv')), /Текст не найден/);
});
