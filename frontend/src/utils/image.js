// Лимит загрузки около 1 МБ. После base64 останется запас для JSON и подсказки.
const maxPhotoBytes = 670_000;

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Не удалось открыть изображение"));
    img.src = src;
  });
}

function drawImage(img, maxEdge) {
  const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Не удалось обработать фото");
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#fff"; // Текст на прозрачном PNG должен остаться видимым.
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function jpeg(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => blob?.size ? resolve(blob) : reject(new Error("Не удалось сжать фото")), "image/jpeg", quality);
  });
}

export async function compressImageToDataURL(file, { maxEdge = 1400, quality = 0.7 } = {}) {
  if (!file) throw new Error("Файл не выбран");
  if (!/^image\//.test(file.type)) throw new Error("Это не изображение");

  // Не создаём base64-копию исходного снимка с камеры и не передаём его EXIF.
  const src = URL.createObjectURL(file);
  try {
    const img = await loadImage(src);
    const canvas = drawImage(img, maxEdge);
    let blob = await jpeg(canvas, quality);
    // Сначала сохраняем разрешение мелкого текста. Только для тяжёлых
    // фотографий уменьшаем размер, всякий раз от исходника, без пересжатия.
    for (const q of [0.74, 0.62]) {
      if (blob.size <= maxPhotoBytes) break;
      if (q < quality) blob = await jpeg(canvas, q);
    }
    if (blob.size > maxPhotoBytes) {
      const edge = Math.max(canvas.width, canvas.height) * Math.sqrt(maxPhotoBytes / blob.size) * 0.94;
      blob = await jpeg(drawImage(img, edge), Math.min(quality, 0.62));
    }
    if (blob.size > maxPhotoBytes) throw new Error("Фото слишком большое. Снимите документ по частям.");
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Не удалось прочитать файл"));
      reader.readAsDataURL(blob);
    });
  } finally {
    URL.revokeObjectURL(src);
  }
}

// В историю чата сохраняем только маленькое превью.
export async function shrinkDataURL(dataUrl, { maxEdge = 480, quality = 0.6 } = {}) {
  if (!dataUrl || typeof dataUrl !== "string") throw new Error("Нет изображения");
  return drawImage(await loadImage(dataUrl), maxEdge).toDataURL("image/jpeg", quality);
}
