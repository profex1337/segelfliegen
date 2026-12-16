// Gutschein-PDF serverseitig erzeugen (automatischer Versand an Jörg bzw. an den Kunden).
// Gezeichnet wird mit derselben Funktion wie in intern.html und in der Vorschau auf mitfliegen.html:
// gutschein-render.js aus dem Website-Stamm. Vor jedem Deploy kopiert copy-gutschein-assets.js diese Datei
// und die Bilder nach functions/gutschein-assets/ (nicht im Repo, siehe .gitignore).
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const {jsPDF} = require("jspdf");

const ASSET_DIR = path.join(__dirname, "gutschein-assets");
// Verkleinertes Wasserzeichen (intern.html verkleinert spn_flieger.png im Browser auf dieselbe Größe)
const WASSERZEICHEN = "images/spn_flieger_wasserzeichen.jpg";
const LOGO = "images/logo.png";

let gutschein = null;
const dataUrlCache = {};

// gutschein-render.js ist ein Browser-Script (setzt window.Gutschein) → in einer eigenen Umgebung ausführen
function renderer() {
  if (!gutschein) {
    const code = fs.readFileSync(path.join(ASSET_DIR, "gutschein-render.js"), "utf8");
    const sandbox = {window: {}};
    vm.runInNewContext(code, sandbox, {filename: "gutschein-render.js"});
    gutschein = sandbox.window.Gutschein;
    if (!gutschein || typeof gutschein.draw !== "function") {
      throw new Error("gutschein-render.js liefert kein Gutschein.draw");
    }
  }
  return gutschein;
}

function assetExists(rel) {
  return fs.existsSync(path.join(ASSET_DIR, rel));
}

// Bild als Daten-URL, wie es intern.html per FileReader lädt (gleiche Bytes)
function dataUrl(rel) {
  if (!dataUrlCache[rel]) {
    const buf = fs.readFileSync(path.join(ASSET_DIR, rel));
    const mime = /\.png$/i.test(rel) ? "image/png" : "image/jpeg";
    dataUrlCache[rel] = "data:" + mime + ";base64," + buf.toString("base64");
  }
  return dataUrlCache[rel];
}

// Bildmaße in Pixeln direkt aus der Datei (JPEG: SOF-Segment, PNG: IHDR). jsPDF.getImageProperties
// erkennt JPEGs mit Farbprofil-Kopf (APP2) ohne Formatangabe nicht.
const groessenCache = {};
function imageSize(rel) {
  if (groessenCache[rel]) return groessenCache[rel];
  const b = fs.readFileSync(path.join(ASSET_DIR, rel));
  let size = null;
  if (b[0] === 0x89 && b[1] === 0x50) {
    size = {w: b.readUInt32BE(16), h: b.readUInt32BE(20)};
  } else if (b[0] === 0xFF && b[1] === 0xD8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xFF) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
        size = {w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5)};
        break;
      }
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  if (!size) throw new Error("Bildmaße unbekannt: " + rel);
  groessenCache[rel] = size;
  return size;
}

// Zeichnet einen Gutschein auf die aktuelle Seite von doc.
// v: { recipient, flightType, greeting, number, value, validUntil, showValue, flugdauer }
function drawVoucher(doc, v) {
  const G = renderer();
  const wunsch = G.imageFor(v.flightType);
  const bgSrc = assetExists(wunsch) ? wunsch : G.IMAGE_MAP._default;
  const bgUrl = dataUrl(bgSrc);
  const bgSize = imageSize(bgSrc);
  const freisteller = {};
  (G.FREISTELLER[bgSrc] || []).forEach((p) => {
    if (assetExists(p.src)) freisteller[p.src] = {data: dataUrl(p.src)};
  });
  const wmUrl = dataUrl(WASSERZEICHEN);
  const wmSize = imageSize(WASSERZEICHEN);
  return G.draw(doc, {
    recipient: G.replaceEmoji(String(v.recipient || "").trim()),
    flightType: v.flightType,
    greeting: String(v.greeting || "").trim(),
    voucherNr: v.number,
    voucherValue: v.value,
    validUntil: v.validUntil,
    showValue: v.showValue !== false,
    flugdauer: v.flugdauer,
  }, {
    bg: {data: bgUrl, w: bgSize.w, h: bgSize.h},
    bgSrc: bgSrc,
    freisteller: freisteller,
    logo: {data: dataUrl(LOGO)},
    watermark: {data: wmUrl, w: wmSize.w, h: wmSize.h},
    verlauf: {data: G.VERLAUF},
  });
}

// Ein PDF (eine Seite) je Gutschein. Ergebnis: Buffer; Fehler, wenn der Grußtext nicht passt.
function buildVoucherPdf(v) {
  const doc = new jsPDF({orientation: "landscape", unit: "mm", format: "a4"});
  const ergebnis = drawVoucher(doc, v);
  if (!ergebnis || !ergebnis.ok) {
    const err = new Error("Grußtext zu lang für den Gutschein");
    err.code = "zu-lang";
    throw err;
  }
  return Buffer.from(doc.output("arraybuffer"));
}

// Dateiname wie in intern.html ("Gutschein_GS-2026-1216-0930.pdf")
function voucherPdfFilename(number) {
  return ("Gutschein_" + (number || "")).replace(/[^A-Za-z0-9._-]/g, "_") + ".pdf";
}

module.exports = {buildVoucherPdf, imageSize, voucherPdfFilename, renderer, ASSET_DIR, WASSERZEICHEN, LOGO};
