// Coordinates are relative to the visible area of the full-screen dialog.
export function selectPosition(anchor, viewport, menu) {
  const gap = 8;
  const edge = 12;
  const x = anchor.left - viewport.left;
  const y = anchor.top - viewport.top;
  const width = Math.min(menu.width, viewport.width - 2 * edge);
  // Keep the right edges aligned for controls at the end of a toolbar.
  const start = x + width <= viewport.width - edge ? x : x + anchor.width - width;
  const left = Math.max(edge, Math.min(start, viewport.width - edge - width));
  const below = viewport.height - (y + anchor.height) - gap - edge;
  const above = y - gap - edge;
  const up = below < menu.height && above > below;
  const room = Math.max(0, up ? above : below);
  return {
    left,
    top: up ? y - gap - Math.min(room, menu.height) : y + anchor.height + gap,
    maxHeight: room,
  };
}
