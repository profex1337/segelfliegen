// Vor dem Deploy (firebase.json predeploy): gutschein-render.js und alle Bilder, die der Gutschein braucht,
// aus dem Website-Stamm nach functions/gutschein-assets/ kopieren. So zeichnet der Server mit genau
// derselben Datei wie intern.html und die Vorschau. Bricht ab, wenn eine Datei fehlt.
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const ZIEL = path.join(__dirname, "gutschein-assets");

const code = fs.readFileSync(path.join(ROOT, "gutschein-render.js"), "utf8");
const sandbox = {window: {}};
vm.runInNewContext(code, sandbox);
const G = sandbox.window.Gutschein;

const dateien = new Set(["gutschein-render.js", "images/logo.png", "images/spn_flieger_wasserzeichen.jpg"]);
Object.values(G.IMAGE_MAP).forEach((src) => dateien.add(src));
Object.values(G.FREISTELLER).forEach((liste) => liste.forEach((p) => dateien.add(p.src)));

fs.rmSync(ZIEL, {recursive: true, force: true});
dateien.forEach((rel) => {
  const quelle = path.join(ROOT, rel);
  if (!fs.existsSync(quelle)) {
    console.error("Fehlt: " + rel);
    process.exit(1);
  }
  const ziel = path.join(ZIEL, rel);
  fs.mkdirSync(path.dirname(ziel), {recursive: true});
  fs.copyFileSync(quelle, ziel);
});
console.log("Gutschein-Assets kopiert: " + dateien.size + " Dateien");
