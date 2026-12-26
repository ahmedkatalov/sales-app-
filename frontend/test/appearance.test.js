import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCss, DEFAULT_APPEARANCE, exportTheme, importTheme, PRESETS, randomAppearance, themePalette } from '../src/theme/engine.js';

function contrast(a, b) {
  const relative = hex => {
    const channels = hex.slice(1).match(/../g).map(value => {
      const c = parseInt(value, 16) / 255;
      return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
    });
    return .2126 * channels[0] + .7152 * channels[1] + .0722 * channels[2];
  };
  const x = relative(a), y = relative(b);
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}

test('Встроенные темы сохраняют контраст кнопок и графиков при смене режима', () => {
  for (const { id, appearance } of PRESETS) {
    for (const light of [true, false]) {
      const colors = themePalette(appearance, light);
      const ink = light ? '#ffffff' : '#081b17';
      assert.ok(contrast(colors.accent, ink) >= 4.5, id);
      assert.ok(contrast(colors.accent, colors.surface) >= 4.5, id);
      assert.ok(contrast(colors.accent2, colors.surface) >= 3, id);
    }
  }
});

test('Цвета предпросмотра совпадают с CSS, исходные настройки не меняются', () => {
  const custom = Object.freeze({ accent: '#fed', accent2: '#103060', bg: '#fff', surface: '#161822' });
  const css = buildCss(custom);
  const dark = themePalette(custom, false);
  const light = themePalette(custom, true);
  assert.match(dark.bg, /color-mix/);
  assert.equal(dark.surface, custom.surface);
  assert.equal(light.surface, '#ffffff');
  assert.equal(light.bg, themePalette(DEFAULT_APPEARANCE, true).bg);
  for (const colors of [light, dark]) {
    assert.ok(css.includes(`--ui-accent:${colors.accent};`));
    assert.ok(css.includes(`--ui-data-blue:${colors.accent2};`));
  }
  assert.equal(custom.accent, '#fed');
});

test('Невалидные цвета не попадают в стили и не мешают масштабу и плотности', () => {
  const css = buildCss({ accent: '#bad;--invalid:1', accent2: 'nope', surface: 222, fontScale: 1.2, density: 'compact' });
  assert.doesNotMatch(css, /invalid|nope|NaN|--appearance-surface:/);
  assert.match(css, /font-size:120.0%/);
  assert.match(css, /--spacing:0.2300rem/);
});

test('Старое оформление сохраняет палитру и размеры без декоративных эффектов', () => {
  const appearance = { accent: '#498cca', font: 'rounded', radius: .75, fontScale: 1.1, motion: false };
  const old = { ...appearance, glass: true, glow: true, blur: 1.4, shadow: 'strong' };
  const imported = importTheme(JSON.stringify({ appearance: old, mode: 'light', name: 'Моя тема' }));
  assert.deepEqual(imported.appearance, { ...DEFAULT_APPEARANCE, ...appearance });
  assert.equal(imported.mode, 'light');
  assert.deepEqual(JSON.parse(exportTheme(old)).appearance, appearance);
  assert.equal(buildCss(old), buildCss(appearance));
});

test('Готовые и случайные темы не включают тени, стекло и градиенты', () => {
  for (const appearance of [...PRESETS.map(p => p.appearance), randomAppearance()]) {
    for (const key of ['glass', 'glow', 'shadow', 'blur']) {
      assert.equal(Object.hasOwn(appearance, key), false, key);
    }
    assert.doesNotMatch(buildCss(appearance), /gradient|shadow|blur|backdrop-filter|glow/i);
  }
});
