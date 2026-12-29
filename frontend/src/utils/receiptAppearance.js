// Fixed, bundled faces keep the same Cyrillic headline in the browser and on thermal paper.
// Only these keys, never CSS from a setting or receipt, select the typeface.
export const shopFonts = [
  { value: "sans", label: "Современный", family: '"Manrope", Arial, sans-serif', weight: 800, style: "normal" },
  { value: "serif", label: "Классический", family: '"PT Serif", Georgia, serif', weight: 700, style: "normal" },
  { value: "italic", label: "Курсив", family: '"PT Serif", Georgia, serif', weight: 700, style: "italic" },
  { value: "mono", label: "Моноширинный", family: '"IBM Plex Mono", monospace', weight: 600, style: "normal" },
];
export const shopSizes = [
  { value: "small", label: "Малый", dots: 28 },
  { value: "medium", label: "Средний", dots: 35 },
  { value: "large", label: "Крупный", dots: 43 },
];
export const receiptBrand = "Okvion Sales";

function faceFor(key) {
  return shopFonts.find(font => font.value === key) || shopFonts[0];
}

function sizeFor(key) {
  return shopSizes.find(size => size.value === key) || shopSizes[1];
}

export function receiptAppearance(settings, fallback = "") {
  return {
    shopName: (typeof settings?.shopName === "string" && settings.shopName.trim()) || fallback,
    shopFont: faceFor(settings?.shopFont).value,
    shopSize: sizeFor(settings?.shopSize).value,
    showBrand: settings?.showBrand !== false,
  };
}

export function titleFont(receipt) {
  const { family, weight, style } = faceFor(receipt?.shopFont);
  const { dots } = sizeFor(receipt?.shopSize);
  return {
    css: `${style} ${weight} ${dots}px ${family}`,
    height: Math.ceil(dots * 1.24),
    // Use the same physical size for system printing as for the 8 dots/mm raster.
    html: { fontFamily: family, fontWeight: weight, fontStyle: style,
      "--title-size": `${dots / 24}rem`, "--print-title-size": `${dots / 8}mm` },
  };
}

// A station may print without ever showing a DOM receipt. Load just the glyph
// ranges needed by this title. A missing font must not stall a paid order.
export async function prepareTitleFont(receipt) {
  const fonts = globalThis.document?.fonts;
  if (!fonts?.load || !receipt?.shopName) return;
  const { css } = titleFont(receipt);
  let timer;
  try {
    if (fonts.check?.(css, receipt.shopName)) return;
    await Promise.race([
      fonts.load(css, receipt.shopName),
      new Promise(resolve => { timer = setTimeout(resolve, 1500); }),
    ]);
  } catch {
    // All four styles include a local fallback.
  } finally { clearTimeout(timer); }
}
