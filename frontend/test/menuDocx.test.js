import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { parseMenuDocx, parseMenuDocxRows } from '../src/utils/menuDocx.js';

test('В Word заголовок раздела задаёт общий размер, способ приготовления не попадает в состав', () => {
  const { categories, warnings } = parseMenuDocxRows([[
    ['Напитки 420мл:'],
    ['Мятный', 'Вода 280мл\nМята 2,5 гр\nЛимон 1 слайс', 'Охладить 10 минут.'],
    ['Пряный 300 мл', 'Корица 2 палочки'],
  ]], { defaultType: 'Бар' });
  assert.equal(categories.length, 1);
  assert.equal(categories[0].name, 'Напитки');
  assert.equal(categories[0].type, 'Бар');
  assert.deepEqual(warnings, []);
  const [mint, spice] = categories[0].dishes;
  assert.equal(mint.name, 'Мятный 420 мл');
  assert.equal(mint.price, undefined);
  assert.deepEqual(mint.recipe, [
    { name: 'Вода', quantity: 280, unit: 'ml' },
    { name: 'Мята', quantity: 2.5, unit: 'g' },
    { name: 'Лимон (слайс)', quantity: 1, unit: 'pcs' },
  ]);
  assert.equal(spice.name, 'Пряный 300 мл');
  assert.deepEqual(spice.recipe, [{ name: 'Корица (палочка)', quantity: 2, unit: 'pcs' }]);
});

test('Каждому явно указанному объёму соответствует своя рецептура', () => {
  const result = parseMenuDocxRows([[
    ['Ингредиенты', 'Название', 'Примечание'],
    ['Основа один/два шота\nМолоко 80/130 мл', 'Кофе 100/170 мл', 'Подогреть'],
    ['Кофе 20гр (2 шота)', 'Двойной'],
  ]], { defaultCategory: 'Напитки' });
  const [small, large, single] = result.categories[0].dishes;
  assert.equal(result.categories[0].name, 'Напитки');
  assert.equal(small.name, 'Кофе 100 мл');
  assert.equal(large.output, '170 мл');
  assert.deepEqual(small.recipe.map(item => item.quantity), [1, 80]);
  assert.deepEqual(large.recipe.map(item => item.quantity), [2, 130]);
  assert.deepEqual(single.recipe, [{ name: 'Кофе', quantity: 20, unit: 'g' }]);
});

test('Неоднозначные единицы, размеры и дозировки не приводят к частичному списанию', () => {
  const result = parseMenuDocxRows([[
    ['Настои 300 мл/л'],
    ['Лесной', 'Вода 80 мл\nКлюква 10'],
    ['Кофейный', 'Кофе зерновой 20г\nЭспрессо шот 1'],
    ['Зелёный 700мл/1л', '1л/400мл\nЧай 7г/4г'],
    ['Тёмный 400/200 мл', 'Молоко 100/300 мл'],
    ['Светлый 200/400 мл', 'Молоко 150 мл'],
    ['Полевой', 'Сырьё 10го (1 шот)'],
  ]]);
  assert.equal(result.categories[0].name, 'Настои');
  assert.ok(result.warnings.length);
  const dishes = result.categories[0].dishes;
  assert.equal(dishes.length, 9);
  assert.equal(dishes[0].name, 'Лесной');
  for (const dish of dishes) {
    assert.deepEqual(dish.recipe, [], dish.name);
    assert.ok(dish.warnings?.length, dish.name);
  }
});

test('Отсутствие таблиц, посторонние ZIP, неподдерживаемые вложения и большие файлы обрабатываются до разбора Word', async () => {
  assert.throws(() => parseMenuDocxRows([]), /таблица/);
  const blob = (name, data) => new Blob([zipSync({ [name]: data })]);
  await assert.rejects(parseMenuDocx(blob('folder/file.txt', strToU8('text'))), /DOCX/);
  await assert.rejects(parseMenuDocx(blob('word/document.xml', strToU8('<!DOCTYPE doc><doc/>'))), /DOCX/);
  await assert.rejects(parseMenuDocx(blob('word/document.xml', new Uint8Array(6 * 1024 * 1024 + 1))), /DOCX/);
  await assert.rejects(parseMenuDocx({ size: 17 * 1024 * 1024 }), /15 МБ/);
});

test('Цены Word читаются только из подписанной колонки, порядок порций сохраняется', () => {
  const section = [['Чай'], ['Название', 'Объём, мл', 'Цена продажи, ₽']];
  const result = parseMenuDocxRows([[...section, ['Травяной', '250/500', '220/390']]]);
  assert.deepEqual(result.categories[0].dishes.map(d => [d.name, d.price]), [
    ['Травяной 250 мл', 220], ['Травяной 500 мл', 390],
  ]);
  assert.throws(() => parseMenuDocxRows([[...section, ['Чёрный', '250/500', '300']]]), /цен/);
  assert.throws(() => parseMenuDocxRows([[...section, ['Чёрный 300 мл', '250', '300']]]), /размер/);
});
