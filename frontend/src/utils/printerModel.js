// Use the same model boundaries during discovery and raster encoding. A Bluetooth
// name such as XLife_P83CD must select the CD job format as well as the P83 driver.
export function p83Model(name) {
  const variant = name?.match(/(?:^|[^a-z0-9])(P83(?:C[CD]?|[- ]D)?)(?=$|[^a-z0-9])/i)?.[1];
  return variant?.toUpperCase().replace(" ", "-");
}

export function paperDefaults(settings, model, name) {
  if (model === "p83") return { format: settings.format === "58" ? "a4" : settings.format };
  // The actual roll may be narrower. Leave the width editable after detection.
  const width = name?.match(/(?:^|[^a-z0-9])(?:XP|Xprinter|POS|RPP?|MTP|PT|ZJ|GP|HPRT|Thermal)[- _]?(58|80)(?!\d)|\b(58|80)\s*(?:mm|мм)/i);
  return { paperWidth: Number(width?.[1] || width?.[2]) || settings.paperWidth };
}
