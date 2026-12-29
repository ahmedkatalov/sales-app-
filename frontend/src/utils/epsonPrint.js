import { monochromeBand, renderReceiptCanvases, renderTestReceiptCanvases } from "./receiptRaster.js";

const namespace = "http://www.epson-pos.com/schemas/2011/03/epos-print";
const badAddress = "Введите локальный IPv4-адрес принтера или его имя с окончанием .local.";
const unreachable = "Нет ответа Epson. Проверьте сеть, доступ к локальным устройствам, ePOS-Print и доверенный сертификат HTTPS.";

export function epsonHost(input) {
  const host = String(input ?? "").trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/$/, "");
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/.test(host)) return host;
  const octets = host.split(".");
  if (octets.length !== 4 || octets.some(n => !/^(?:0|[1-9]\d{0,2})$/.test(n) || Number(n) > 255)) {
    throw new Error(badAddress);
  }
  const [a, b] = octets.map(Number);
  if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)) return host;
  throw new Error(badAddress);
}

// Use raster data for Cyrillic, currency and fractional quantities, regardless of the printer code page.
export function epsonImage(canvas) {
  const { width, height } = canvas;
  const context = canvas.getContext("2d");
  let commands = "";
  for (let top = 0; top < height; top += 384) {
    const rows = Math.min(384, height - top);
    const mono = monochromeBand(context, top, width, rows);
    const base64 = btoa(String.fromCharCode(...mono));
    commands += `<image width="${width}" height="${rows}" mode="mono">${base64}</image>`;
  }
  return commands + '<cut type="feed"/>';
}

export function epsonCommands(receipt, format, test) {
  const options = { width: format === "58" ? 384 : 576 };
  const [canvas] = test ? renderTestReceiptCanvases(`${format} мм`, options, receipt) : renderReceiptCanvases(receipt, options);
  return epsonImage(canvas);
}

export function epsonStatus(success, code, status) {
  if (status & 0x20 || code === "EPTR_COVER_OPEN") throw new Error("Закройте крышку принтера.");
  if (status & 0x80000 || code === "EPTR_REC_EMPTY") throw new Error("Закончилась бумага. Замените ленту.");
  if (status & 0x800 || code === "EPTR_CUTTER") throw new Error("Проверьте механизм отрезки ленты.");
  if (status & 0x09) throw new Error("Принтер Epson не в сети.");
  if (success !== "true" && success !== "1") throw new Error("Epson не подтвердил операцию. Проверьте принтер.");
  return status & 0x20000 ? "Скоро закончится бумага." : "";
}

// The empty print document is the ePOS-Print XML status query. Never retry a document with data.
export async function requestEpson(host, commands = "") {
  const timeout = commands ? 15000 : 3500;
  const url = `https://${epsonHost(host)}/cgi-bin/epos/service.cgi?devid=local_printer&timeout=${timeout}`;
  const body = `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><epos-print xmlns="${namespace}">${commands}</epos-print></s:Body></s:Envelope>`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout + 2000);
  let xml;
  try {
    const response = await fetch(url, {
      method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: "" },
      body, signal: controller.signal,
    });
    if (!response.ok) throw new Error();
    xml = await response.text();
  } catch {
    throw new Error(unreachable);
  } finally {
    clearTimeout(timer);
  }
  const document = new DOMParser().parseFromString(xml, "application/xml");
  const result = document.getElementsByTagNameNS(namespace, "response")[0];
  if (!result || document.querySelector("parsererror")) throw new Error("По этому адресу нет ответа ePOS-Print.");
  return epsonStatus(result.getAttribute("success"), result.getAttribute("code"), Number(result.getAttribute("status")));
}
