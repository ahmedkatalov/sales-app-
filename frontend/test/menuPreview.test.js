import test from 'node:test';
import assert from 'node:assert/strict';
import { menuDraft, menuDuplicates, previewMenu } from '../src/utils/menuPreview.js';
import { parseMenuCsv } from '../src/utils/menuImport.js';

const draft = data => menuDraft(parseMenuCsv('Название;Тип;Папка;Себестоимость;Цена продажи;Состав\n'+data),'Кухня');
const saved = [{ name: 'ЛАТТЕ   250 мл', typeName:'Бар', category:'Кофе', price:300, recipe:[] }];

test('Очистка отличает рецепты, цены, стоп-лист, разделы и оставляет одну пустую папку', () => {
  const base = { ...saved[0], typeId: 1, categoryId: 10, recipe:[{warehouseItemId:3, quantity:100}] };
  const items = [
    { ...base, id:2, categoryId:11 }, { ...base, id:1 },
    { ...base, id:3, price:350 }, { ...base, id:4, hidden:true },
    { ...base, id:5, recipe:[{warehouseItemId:3, quantity:110}] },
    { ...base, id:6, recipe:[{warehouseItemId:4, quantity:100}] },
    { ...base, id:7, categoryId:12, typeId:2 },
  ];
  const folders = [10,11,12,13,14].map(id => ({id, name:id > 12 ? 'Чай' : 'Кофе', typeId:id === 12 ? 2 : 1}));
  const { toDelete, foldersToDelete } = menuDuplicates(items, folders);
  assert.deepEqual(toDelete.map(p => p.id), [2]);
  assert.deepEqual(foldersToDelete.map(p => p.id), [11,14]);
  assert.throws(() => menuDuplicates(null, folders), /каталог/);
  assert.throws(() => menuDuplicates(items, null), /каталог/);
});

test('Импорт различает разделы и объёмы, обновляет цены и состав только с подтверждением', () => {
  const rows = draft('Латте 250 мл;Бар;Кофе;0;320,55;Молоко 170 мл\nЛатте 350 мл;Бар;Кофе;;350;\nЛатте 250 мл;Зал;Кофе;;200;');
  const current = previewMenu(rows, saved, {});
  assert.equal(current.stats.added,2);
  assert.equal(current.stats.skipped,1);
  assert.equal(current.categories.length,2);
  assert.equal(current.categories[0].dishes[0].price,320.55);
  const updated = previewMenu(rows,saved,{updatePrices:true,fillRecipes:true});
  assert.equal(updated.stats.updated,1);
  assert.equal(updated.stats.recipes,1);
  const full = previewMenu(rows,[{...saved[0],recipe:[{}]}],{fillRecipes:true});
  assert.equal(full.stats.updated,0);
});

test('Можно снять лишнюю строку, исправить цену или сохранить скрытый товар', () => {
  const rows = draft('Латте;Бар;Кофе;;250;\nлатте;Бар;Кофе;;270;');
  assert.equal(previewMenu(rows, [], {}).stats.invalid,2);
  rows[0].selected=false;
  rows[1].priceText='-90';
  assert.equal(previewMenu(rows, [], {}).stats.invalid,1);
  rows[1].priceText='';
  const done=previewMenu(rows, [], {});
  assert.equal(done.stats.invalid,0);
  assert.equal(done.stats.hidden,1);
  assert.equal(done.categories[0].dishes.length,1);
  assert.equal(done.categories[0].dishes[0].price,0);
});
