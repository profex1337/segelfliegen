const {onCall, onRequest, HttpsError} = require("firebase-functions/v2/https");
const {setGlobalOptions} = require("firebase-functions/v2");
const nodemailer = require("nodemailer");
const widerrufMail = require("./widerruf-mail");

setGlobalOptions({maxInstances: 5, region: "europe-west1"});

// Lazy-Init für Firestore
let _db = null;
function getFirestore() {
  if (!_db) {
    const {initializeApp, getApps} = require("firebase-admin/app");
    const {getFirestore: gfs} = require("firebase-admin/firestore");
    // Gezielt nach der Default-App fragen: Bei onCall legt firebase-functions für die
    // Token-Prüfung vorher eine eigene benannte App an, getApps() ist dann nicht leer
    if (!getApps().some((a) => a.name === "[DEFAULT]")) initializeApp();
    _db = gfs();
  }
  return _db;
}

// ========== SMTP-Transporter (Strato) ==========

function createTransporter() {
  return nodemailer.createTransport({
    host: "smtp.strato.de",
    port: 465,
    secure: true,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

// ========== Hilfsfunktionen ==========

const VEREINS_EMAIL = "info@segelfliegen-altdorf.de";
const LOGO_URL = "https://raw.githubusercontent.com/profex1337/segelfliegen/main/images/LOGO%20SPN.png";

function escapeHtml(str) {
  if (!str) return "";
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}

// Aktions-Button für interne Benachrichtigungs-Mails (nur an Vereins-Adressen)
function buildAdminLinkHtml(url, label, hint) {
  return '<div style="text-align:center; margin-bottom:5px;">'
      + '<a href="' + url + '" '
      + 'style="display:inline-block; background:#0ea5e9; color:#ffffff; text-decoration:none; font-weight:bold; font-size:15px; padding:14px 28px; border-radius:8px;">'
      + escapeHtml(label) + "</a>"
      + '<div style="font-size:12px; color:#888; margin-top:8px;">' + escapeHtml(hint) + "</div>"
      + "</div>";
}

// Direkt-Link ins Admin-Panel (Tab "Gutscheine") — nach Zahlungseingang
const VOUCHER_ADMIN_LINK_HTML = buildAdminLinkHtml(
    "https://www.segelfliegenaltdorf.de/intern.html#gutscheine",
    "Gutschein jetzt erstellen",
    "Öffnet den internen Bereich direkt im Tab „Gutscheine“",
);

// Direkt-Link auf die Bestellungen-Seite — für den Kassier bei neuer Bestellung
const ORDER_ADMIN_LINK_HTML = buildAdminLinkHtml(
    "https://www.segelfliegenaltdorf.de/bestellungen/",
    "Bestellung als bezahlt markieren",
    "Öffnet die Bestellungen-Seite (Anmeldung erforderlich)",
);

// E-Mail-Adresse validieren (RFC 5322 vereinfacht)
// Testbestellung: Name im Formular beginnt mit "TEST" (z. B. "TEST Anna"). Dann geht nichts an Jörg, den Kassier
// oder Dan, alles nur an info@. Ungefährlich, weil eine solche Bestellung dadurch nur weniger Empfänger hat.
function isTestOrderName(name) {
  return /^\s*TEST\b/.test(String(name || ""));
}

// Jörg bzw. bei Testbestellungen info@
function joergOrTest(order) {
  return isTestOrderName(order && order.name) ? VEREINS_EMAIL : JOERG_EMAIL;
}

function isValidEmail(email) {
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email);
}

// Header-Injection verhindern: Zeilenumbrüche entfernen
function sanitizeHeader(str) {
  if (!str) return "";
  return str.replace(/[\r\n]/g, "").substring(0, 500);
}

// Eingabelänge begrenzen
function limitLength(str, max) {
  if (!str) return "";
  return str.substring(0, max);
}

// Einfaches Rate-Limiting pro IP für den öffentlichen sendPublicEmail-Endpunkt.
// FAIL-OPEN: Bei jedem internen Fehler (Firestore langsam/nicht erreichbar) wird die
// Anfrage ZUGELASSEN — ein legitimer Nutzer wird niemals durch Infrastrukturfehler blockiert.
// Begrenzt Massen-Missbrauch (z. B. Gutschein-Auto-Reply an beliebige Fremdadressen).
async function checkRateLimit(req) {
  try {
    const fwd = (req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const rawIp = fwd || req.ip || "unknown";
    const key = String(rawIp).replace(/[^a-zA-Z0-9_.:-]/g, "_").substring(0, 200) || "unknown";
    const WINDOW_MS = 10 * 60 * 1000; // 10 Minuten
    // Großzügig gewählt: eine einzelne echte Bestellung ist 1 Anfrage; selbst mehrere
    // Gutschein-Bestellungen aus einem Haushalt/IP bleiben weit darunter. Stoppt nur Massen-Missbrauch.
    const MAX = 15; // max. 15 Formular-Sendungen pro IP und Zeitfenster
    const now = Date.now();
    const ref = getFirestore().collection("rateLimits").doc(key);
    return await getFirestore().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const d = snap.exists ? snap.data() : null;
      if (!d || (now - (d.windowStart || 0)) > WINDOW_MS) {
        tx.set(ref, {windowStart: now, count: 1});
        return true;
      }
      if ((d.count || 0) >= MAX) return false;
      tx.update(ref, {count: (d.count || 0) + 1});
      return true;
    });
  } catch (e) {
    console.error("Rate-Limit-Prüfung fehlgeschlagen (fail-open, Anfrage zugelassen):", e);
    return true;
  }
}

function getFlugdauer(flugart, zusatzMin) {
  const basis = {"Segelflug (Windenstart)": 20, "Segelflug (F-Schlepp)": 20, "Motorsegler": 15};
  let base = basis[flugart];
  if (!base) {
    const key = Object.keys(basis).find((k) => flugart.startsWith(k));
    if (key) base = basis[key];
  }
  if (!base) return "pauschal";
  let text = "bis zu " + base + " Min.";
  if (zusatzMin > 0) text += " + " + zusatzMin + " Min. zusätzlich";
  return text;
}

function buildEpcQrUrl(name, wert) {
  const betrag = (wert || "").replace(",", ".");
  const epcData = "BCD\n002\n1\nSCT\nGENODEF1HSB\nSegelflieger im Post SV Nürnberg\nDE20760614820004555554\nEUR" + betrag + "\n\n\nGutschein " + (name || "");
  return "https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=" + encodeURIComponent(epcData);
}

function buildPaymentInfoHtml(name, wert, zustellung, qrUrl) {
  const z = zustellung || "";
  const istFlugplatz = z.indexOf("Flugplatz") !== -1;
  const istAbholung = z.indexOf("Abholung") !== -1;
  if (istFlugplatz) {
    return '<div style="background: #f3e5f5; border: 1px solid #ce93d8; border-radius: 8px; padding: 20px; margin-bottom: 25px;">'
        + '<div style="font-weight: bold; color: #6a1b9a; font-size: 15px; margin-bottom: 10px;">Abholung am Flugplatz &amp; Barzahlung</div>'
        + '<div style="font-size: 14px; line-height: 1.6; color: #555;">'
        + "Hole deinen Gutschein am Segelflugplatz Altdorf-Hagenhausen ab:<br>"
        + "<strong>92348 Stöckelsberg</strong> (bitte der Beschilderung folgen)<br>"
        + "<strong>Nur am Wochenende oder an Feiertagen.</strong><br><br>"
        + 'Bitte melde dich vorher unter <a href="tel:+499189310" style="color: #6a1b9a; font-weight: bold;">09189 310</a>, damit wir deinen Gutschein ausdrucken und für dich bereitlegen.'
        + (wert ? "<br><br><strong>Betrag:</strong> " + wert + " € (Barzahlung vor Ort)" : "")
        + "</div></div>";
  }
  if (istAbholung) {
    return '<div style="background: #f3e5f5; border: 1px solid #ce93d8; border-radius: 8px; padding: 20px; margin-bottom: 25px;">'
        + '<div style="font-weight: bold; color: #6a1b9a; font-size: 15px; margin-bottom: 10px;">Abholung &amp; Barzahlung</div>'
        + '<div style="font-size: 14px; line-height: 1.6; color: #555;">'
        + "Bitte hole deinen Gutschein ab bei:<br>"
        + "<strong>Jörg Sperber, Schulstraße 18, 90518 Altdorf</strong><br>"
        + '<a href="https://maps.app.goo.gl/p4YEwmERAwFkmy479" style="color: #6a1b9a;">In Google Maps öffnen</a><br>'
        + 'Bitte vorher anrufen:<br><a href="tel:+4915117250329" style="color: #6a1b9a; font-weight: bold;">+49 1511 7250329</a>'
        + (wert ? "<br><br><strong>Betrag:</strong> " + wert + " € (Barzahlung vor Ort)" : "")
        + "</div></div>";
  }
  return '<div style="background: #fff8e1; border: 1px solid #ffd54f; border-radius: 8px; padding: 20px; margin-bottom: 25px;">'
      + '<div style="font-weight: bold; color: #f57f17; font-size: 15px; margin-bottom: 15px;">Bitte überweise den Betrag auf folgendes Konto:</div>'
      + '<div style="margin-bottom: 10px;"><div style="font-size: 12px; color: #666; text-transform: uppercase; letter-spacing: 0.5px;">Kontoinhaber</div>'
      + '<div style="font-weight: bold; font-size: 15px; margin-top: 2px;">Segelflieger im Post SV Nürnberg</div></div>'
      + '<div style="margin-bottom: 10px;"><div style="font-size: 12px; color: #666; text-transform: uppercase; letter-spacing: 0.5px;">IBAN</div>'
      + '<div style="font-weight: bold; font-family: monospace; font-size: 16px; margin-top: 2px;">DE20 7606 1482 0004 5555 54</div></div>'
      + '<div style="margin-bottom: 10px;"><div style="font-size: 12px; color: #666; text-transform: uppercase; letter-spacing: 0.5px;">BIC</div>'
      + '<div style="font-weight: bold; font-size: 15px; margin-top: 2px;">GENODEF1HSB</div></div>'
      + '<div style="margin-bottom: 10px;"><div style="font-size: 12px; color: #666; text-transform: uppercase; letter-spacing: 0.5px;">Bank</div>'
      + '<div style="font-size: 15px; margin-top: 2px;">Raiffeisenbank im Nürnberger Land</div></div>'
      + '<div><div style="font-size: 12px; color: #666; text-transform: uppercase; letter-spacing: 0.5px;">Verwendungszweck</div>'
      + '<div style="font-weight: bold; color: #0ea5e9; font-size: 15px; margin-top: 2px;">Gutschein ' + escapeHtml(name) + "</div></div></div>"
      + '<div style="text-align: center; margin-bottom: 25px;">'
      + '<img src="' + (qrUrl || "") + '" alt="QR-Code für Überweisung" width="200" height="200" style="border-radius: 8px;">'
      + '<div style="font-size: 12px; color: #888; margin-top: 8px;">QR-Code für deine Banking-App scannen</div></div>'
      + '<div style="font-size: 14px; line-height: 1.7; color: #555; margin-bottom: 25px;">Nach Zahlungseingang erstellen wir deinen personalisierten Gutschein und senden ihn dir per E-Mail zu.</div>';
}

// Benachrichtigungs-E-Mail an den Verein (ersetzt EmailJS Template 1)
function buildNotificationHtml(subject, name, email, telefon, message, detailsHtml, extraHtml) {
  return '<div style="font-family:system-ui,sans-serif,Arial; font-size:14px; color:#333; max-width:600px; margin:0 auto;">'
      + '<div style="background:linear-gradient(135deg,#0f3460,#1a4a8a); padding:25px; border-radius:12px 12px 0 0; text-align:center;">'
      + '<img src="' + LOGO_URL + '" alt="Logo" width="50" height="50" style="width:50px; max-width:50px; border-radius:50%; margin:0 auto 10px; display:block;">'
      + '<div style="font-size:20px; color:#fff; font-weight:bold;">' + escapeHtml(subject) + "</div>"
      + '<div style="font-size:13px; color:#a8c8f0; margin-top:5px;">Segelflugplatz Altdorf-Hagenhausen</div>'
      + "</div>"
      + '<div style="background:#fff; padding:25px; border:1px solid #e0e0e0; border-top:none;">'
      + '<div style="margin-bottom:20px;">'
      + '<div style="font-size:15px; font-weight:bold; color:#0f3460; margin-bottom:5px;">' + escapeHtml(name) + "</div>"
      + '<div style="font-size:13px; color:#666;">' + escapeHtml(email) + (telefon ? " · " + escapeHtml(telefon) : "") + "</div>"
      + "</div>"
      + (detailsHtml ? '<table role="presentation" style="width:100%; border-collapse:collapse; margin-bottom:20px;">' + detailsHtml + "</table>" : "")
      + (message ? '<div style="background:#f4f6f8; border-radius:8px; padding:16px; margin-bottom:20px; white-space:pre-wrap; line-height:1.6;">' + escapeHtml(message) + "</div>" : "")
      + (extraHtml || "")
      + "</div>"
      + '<div style="background:#0f3460; padding:12px; border-radius:0 0 12px 12px; text-align:center;">'
      + '<div style="color:#a8c8f0; font-size:11px;">Segelflieger im Post-SV Nürnberg e.V. · www.segelfliegenaltdorf.de</div>'
      + "</div></div>";
}

// Kunden-E-Mail (Auto-Reply / Reminder) (ersetzt EmailJS Template 2)
function buildCustomerReplyHtml(title, subtitle, intro, flugart, empfaenger, wert, flugdauer, zustellung, paymentInfoHtml, extraHtml) {
  let detailRows = "";
  // Sammelbestellung: flugart ist dann die Liste der Gutscheine, wert die Gesamtsumme
  if (Array.isArray(flugart)) {
    flugart.forEach((g, i) => {
      detailRows += '<tr><td style="padding:8px 12px; color:#666; width:130px; vertical-align:top;">Gutschein ' + (i + 1) + ':</td><td style="padding:8px 12px;"><strong>' + escapeHtml(g.flugart) + "</strong><br>für " + escapeHtml(g.empfaenger) + (g.wert ? " · " + escapeHtml(g.wert) + " €" : "") + "</td></tr>";
    });
    flugart = "";
    empfaenger = "";
    flugdauer = "";
    if (wert) {
      detailRows += '<tr><td style="padding:8px 12px; color:#666;">Gesamt:</td><td style="padding:8px 12px; font-weight:bold; color:#0ea5e9;">' + escapeHtml(wert) + " €</td></tr>";
      wert = "";
    }
  }
  if (flugart) {
    detailRows += '<tr><td style="padding:8px 12px; color:#666; width:130px;">Flugart:</td><td style="padding:8px 12px; font-weight:bold;">' + escapeHtml(flugart) + "</td></tr>";
  }
  if (empfaenger) {
    detailRows += '<tr><td style="padding:8px 12px; color:#666;">Empfänger:</td><td style="padding:8px 12px; font-weight:bold;">' + escapeHtml(empfaenger) + "</td></tr>";
  }
  if (wert) {
    detailRows += '<tr><td style="padding:8px 12px; color:#666;">Gutscheinwert:</td><td style="padding:8px 12px; font-weight:bold; color:#0ea5e9;">' + escapeHtml(wert) + " €</td></tr>";
  }
  if (flugdauer && flugdauer !== "pauschal") {
    detailRows += '<tr><td style="padding:8px 12px; color:#666;">Flugdauer:</td><td style="padding:8px 12px; font-weight:bold;">' + escapeHtml(flugdauer) + "</td></tr>";
  }
  if (zustellung) {
    detailRows += '<tr><td style="padding:8px 12px; color:#666;">Zustellung:</td><td style="padding:8px 12px; font-weight:bold; color:#6a1b9a;">' + escapeHtml(zustellung) + "</td></tr>";
  }

  return '<div style="font-family:system-ui,sans-serif,Arial; font-size:14px; color:#333; max-width:600px; margin:0 auto;">'
      + '<div style="background:linear-gradient(135deg,#0f3460,#1a4a8a); padding:25px; border-radius:12px 12px 0 0; text-align:center;">'
      + '<img src="' + LOGO_URL + '" alt="Logo" width="50" height="50" style="width:50px; max-width:50px; border-radius:50%; margin:0 auto 10px; display:block;">'
      + '<div style="font-size:22px; color:#fff; font-weight:bold;">' + escapeHtml(title) + "</div>"
      + '<div style="font-size:13px; color:#a8c8f0; margin-top:5px;">' + escapeHtml(subtitle) + "</div>"
      + "</div>"
      + '<div style="background:#fff; padding:25px; border:1px solid #e0e0e0; border-top:none;">'
      + '<div style="font-size:15px; line-height:1.7; margin-bottom:20px;">' + intro + "</div>"
      + (detailRows ? '<div style="background:#f4f6f8; border-radius:8px; padding:16px; margin-bottom:20px;"><div style="font-weight:bold; color:#0f3460; font-size:14px; margin-bottom:10px;">Deine Bestellung</div><table role="presentation" style="width:100%; border-collapse:collapse;">' + detailRows + "</table></div>" : "")
      + (paymentInfoHtml || "")
      + (extraHtml || "")
      + '<hr style="border:none; border-top:1px solid #eee; margin:20px 0;">'
      + '<div style="font-size:13px; color:#888; line-height:1.6;">'
      + "Viele Grüße<br><br>"
      + '<strong style="color:#333;">Segelflieger im Post-SV Nürnberg e.V.</strong><br>'
      + "Segelflugplatz Altdorf-Hagenhausen<br>"
      + 'Tel: <a href="tel:+499189310" style="color:#0f3460;">09189/310</a> <span style="font-size:12px;">(Wochenende)</span><br>'
      + 'E-Mail: <a href="mailto:info@segelfliegen-altdorf.de" style="color:#0f3460;">info@segelfliegen-altdorf.de</a><br>'
      + 'Web: <a href="https://www.segelfliegenaltdorf.de" style="color:#0f3460;">www.segelfliegenaltdorf.de</a>'
      + "</div></div>"
      + '<div style="background:#0f3460; padding:12px; border-radius:0 0 12px 12px; text-align:center;">'
      + '<div style="color:#fff; font-size:12px; font-weight:bold;">Segelflieger im Post-SV Nürnberg e.V.</div>'
      + '<div style="color:#a8c8f0; font-size:11px; margin-top:4px;">Segelflugplatz Altdorf-Hagenhausen · www.segelfliegenaltdorf.de</div>'
      + "</div></div>";
}

// Detail-Tabellenzeile für Benachrichtigungs-E-Mails
function buildDetailRow(label, value, index, style) {
  const bg = index % 2 === 0 ? "" : " background: #f4f6f8;";
  const valStyle = style ? " " + style : "";
  return "<tr>"
      + '<td style="padding: 10px 12px;' + bg + " border-bottom: 1px solid #e8e8e8; width: 130px; font-weight: bold; color: #0f3460;\">" + escapeHtml(label) + "</td>"
      + '<td style="padding: 10px 12px;' + bg + " border-bottom: 1px solid #e8e8e8;" + valStyle + '">' + escapeHtml(value) + "</td>"
      + "</tr>";
}

// ========== sendPublicEmail (onRequest — kein Auth nötig, für öffentliche Formulare) ==========

const ALLOWED_ORIGINS = [
  "https://www.segelfliegenaltdorf.de",
  "https://segelfliegenaltdorf.de",
];

// Gibt true zurück wenn Origin erlaubt, sonst false
function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGINS.includes(origin)) {
    return false;
  }
  res.set("Access-Control-Allow-Origin", origin);
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  res.set("Access-Control-Max-Age", "86400");
  return true;
}

exports.sendPublicEmail = onRequest(
    {
      secrets: ["SMTP_USER", "SMTP_PASS"],
      invoker: "public",
      cors: false, // CORS manuell
    },
    async (req, res) => {
      // CORS prüfen
      if (!setCorsHeaders(req, res)) {
        // Preflight ohne gültige Origin trotzdem beantworten (Browser braucht 204)
        if (req.method === "OPTIONS") {
          res.status(204).send("");
          return;
        }
        res.status(403).json({error: "Origin nicht erlaubt"});
        return;
      }

      // Preflight
      if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
      }

      if (req.method !== "POST") {
        res.status(405).json({error: "Nur POST erlaubt"});
        return;
      }

      const data = req.body;

      // Honeypot-Spam-Schutz
      if (data.website_url) {
        res.status(200).json({success: true});
        return;
      }

      // Rate-Limiting (fail-open): begrenzt Massen-Versand über den öffentlichen Endpunkt
      if (!(await checkRateLimit(req))) {
        res.status(429).json({error: "Zu viele Anfragen. Bitte versuche es in ein paar Minuten erneut."});
        return;
      }

      const formType = sanitizeHeader(data.formType);
      const name = limitLength(sanitizeHeader(data.name), 200);
      const email = sanitizeHeader(data.email);
      const telefon = limitLength(sanitizeHeader(data.telefon), 50);
      const message = limitLength(data.message, 5000);

      if (!formType || !name || !email) {
        res.status(400).json({error: "formType, name und email sind Pflichtfelder."});
        return;
      }

      if (!isValidEmail(email)) {
        res.status(400).json({error: "Ungültige E-Mail-Adresse."});
        return;
      }

      // ===== Widerruf (§ 356a BGB) — eigener Ablauf, eigene Empfänger =====
      if (formType === "widerruf") {
        // KEIN sanitizeHeader: diese Freitextfelder landen nur im HTML-Body (via nl2br,
        // das HTML escaped) und im Firestore-Protokoll — nie in einem Mail-Header.
        // sanitizeHeader würde die Zeilenumbrüche der Textareas zerstören.
        const bestelldetails = limitLength(data.bestelldetails, 1000);
        const grund = limitLength(data.grund, 2000);
        if (!bestelldetails) {
          res.status(400).json({error: "Bitte geben Sie Angaben zur Identifizierung Ihrer Bestellung an."});
          return;
        }
        const now = new Date();
        const eingangLabel = widerrufMail.formatBerlinTimestamp(now);
        const wTransporter = createTransporter();
        const wFrom = `"Segelflugplatz Altdorf" <${process.env.SMTP_USER}>`;
        const payload = {name, email, bestelldetails, grund, eingangLabel};
        try {
          // 1) Eingangsbestätigung an den Kunden (dauerhafter Datenträger)
          await wTransporter.sendMail({
            from: wFrom,
            to: email,
            subject: "Eingangsbestätigung Ihres Widerrufs — Segelflugplatz Altdorf",
            html: widerrufMail.buildWiderrufCustomerHtml(payload),
          });
          // 2) Meldung an den Verein (CC: Vorstand + Kassier wegen Rückzahlung)
          await wTransporter.sendMail({
            from: wFrom,
            to: VEREINS_EMAIL,
            cc: "dan@segelfliegen-altdorf.de,r.dachauer-kassier@web.de",
            replyTo: email,
            subject: "Widerruf eingegangen: " + name,
            html: widerrufMail.buildWiderrufVereinsHtml(payload),
          });
          // 3) Protokoll in Firestore (Nachweis) — Fehler nicht blockierend
          try {
            await getFirestore().collection("widerrufe").add({
              name, email, bestelldetails, grund,
              receivedAt: now.getTime(),
              receivedAtLabel: eingangLabel,
            });
          } catch (logErr) {
            console.error("Widerruf-Protokoll Fehler:", logErr);
          }
          res.status(200).json({success: true});
        } catch (error) {
          console.error("Widerruf-Mail Fehler:", error);
          res.status(500).json({error: "Mail konnte nicht gesendet werden."});
        }
        return;
      }

      const transporter = createTransporter();
      const from = `"Segelflugplatz Altdorf" <${process.env.SMTP_USER}>`;
      let subject = "";
      let detailsHtml = "";
      const ccList = ["dan@segelfliegen-altdorf.de"];
      let rowIndex = 0;

      // Sammelbestellung (2 bis 10 Gutscheine in einer Bestellung); sonst null = Einzelbestellung wie bisher
      let gutscheine = null;
      let gutscheinSumme = "";
      if (formType === "gutschein" && Array.isArray(data.gutscheine) && data.gutscheine.length > 1) {
        if (data.gutscheine.length > 10) {
          res.status(400).json({error: "Maximal 10 Gutscheine pro Bestellung."});
          return;
        }
        gutscheine = data.gutscheine.map((g) => ({
          flugart: limitLength(sanitizeHeader((g && g.flugart) || ""), 100),
          zusatzzeit: limitLength(sanitizeHeader((g && g.zusatzzeit) || "0"), 10),
          wert: limitLength(sanitizeHeader((g && g.wert) || ""), 20),
          wertAnzeigen: !!(g && g.wertAnzeigen),
          empfaenger: limitLength(sanitizeHeader((g && g.empfaenger) || ""), 200),
          grusstext: limitLength((g && g.grusstext) || "", 2000),
          flugdauer: limitLength(sanitizeHeader((g && g.flugdauer) || ""), 200),
        }));
        if (gutscheine.some((g) => !g.flugart || !g.empfaenger)) {
          res.status(400).json({error: "Bitte bei jedem Gutschein Flugart und Beschenkten angeben."});
          return;
        }
        const summe = gutscheine.reduce((s, g) => s + (parseEuroValue(g.wert) || 0), 0);
        gutscheinSumme = summe.toFixed(2).replace(".", ",");
      }

      try {
        if (formType === "kontakt") {
          const betreff = data.betreff || "Allgemein";
          subject = "Kontaktanfrage: " + betreff;
          detailsHtml = buildDetailRow("Betreff", betreff, rowIndex++);
          if (betreff === "Ausbildung") {
            ccList.push("Jeremy.Wolfsteiner@gmail.com");
          }
        } else if (formType === "gutschein" && gutscheine) {
          // Sammelbestellung: mehrere Gutscheine, eine Zahlung
          subject = "Neue Gutschein-Bestellung (" + gutscheine.length + " Gutscheine)";
          gutscheine.forEach((g, i) => {
            detailsHtml += buildDetailRow("Gutschein " + (i + 1),
                g.flugart + (g.zusatzzeit && g.zusatzzeit !== "0" ? " + " + g.zusatzzeit + " Min." : "")
                + " · " + g.wert + " € · für " + g.empfaenger + (g.wertAnzeigen ? "" : " · Wert ausgeblendet"),
                rowIndex++);
          });
          detailsHtml += buildDetailRow("Gesamt", gutscheinSumme + " €", rowIndex++, "font-weight: bold; color: #0ea5e9;");
          if (data.zustellung) detailsHtml += buildDetailRow("Zustellung", data.zustellung, rowIndex++, "font-weight: bold; color: #6a1b9a;");
          if ((data.zustellung || "").indexOf("Flugplatz") === -1) {
            if ((data.zustellung || "").indexOf("Abholung") !== -1) {
              ccList.push("joergsperber@arcor.de");
            }
            ccList.push("r.dachauer-kassier@web.de");
          }
        } else if (formType === "gutschein") {
          subject = "Neue Gutschein-Bestellung";
          if (data.flugart) detailsHtml += buildDetailRow("Flugart", data.flugart, rowIndex++);
          detailsHtml += buildDetailRow("Zusatzzeit", (data.zusatzzeit || "0") + " Min.", rowIndex++);
          detailsHtml += buildDetailRow("Gutscheinwert", (data.wert || "") + " €", rowIndex++, "font-weight: bold; color: #0ea5e9;");
          const wertAnzeigen = data.wertAnzeigen ? "Ja" : "Nein";
          detailsHtml += buildDetailRow("Wert im Gutschein", wertAnzeigen, rowIndex++);
          if (data.empfaenger) detailsHtml += buildDetailRow("Empfänger", data.empfaenger, rowIndex++);
          if (data.anlass) detailsHtml += buildDetailRow("Anlass", data.anlass, rowIndex++);
          if (data.zustellung) detailsHtml += buildDetailRow("Zustellung", data.zustellung, rowIndex++, "font-weight: bold; color: #6a1b9a;");
          // Abholung am Flugplatz: nur info@ + Dan (kein Jörg, kein Kassier).
          if ((data.zustellung || "").indexOf("Flugplatz") === -1) {
            if ((data.zustellung || "").indexOf("Abholung") !== -1) {
              ccList.push("joergsperber@arcor.de");
            }
            ccList.push("r.dachauer-kassier@web.de");
          }
        } else if (formType === "gastflug") {
          subject = "Neue Gastflug-Anfrage";
          if (data.interest) detailsHtml += buildDetailRow("Interesse an", data.interest, rowIndex++);
        } else {
          res.status(400).json({error: "Unbekannter Formulartyp."});
          return;
        }

        const notificationMsg = gutscheine
          ? gutscheine.map((g, i) => "Gutschein " + (i + 1) + " für " + g.empfaenger + ":\n" + (g.grusstext || "(kein Grußtext)")).join("\n\n")
          : (formType === "gutschein" ? (data.grusstext || "(kein Grußtext)") : (message || ""));
        // Bei Gutschein-Bestellungen: Direkt-Link auf die Bestellungen-Seite (Kassier)
        const actionHtml = formType === "gutschein" ? ORDER_ADMIN_LINK_HTML : "";
        const html = buildNotificationHtml(subject, name, email, telefon, notificationMsg, detailsHtml, actionHtml);

        // Benachrichtigung an Verein (Testbestellung: nur info@)
        const testBestellung = formType === "gutschein" && isTestOrderName(name);
        await transporter.sendMail({
          from,
          to: VEREINS_EMAIL,
          cc: testBestellung ? undefined : ccList.join(","),
          replyTo: email,
          subject,
          html,
        });

        // Bei Gutschein: Auto-Reply an Kunden
        if (formType === "gutschein" && gutscheine) {
          const qrUrl = buildEpcQrUrl(name, gutscheinSumme);
          const paymentHtml = buildPaymentInfoHtml(name, gutscheinSumme, data.zustellung || "", qrUrl);
          const replyHtml = buildCustomerReplyHtml(
              "Vielen Dank!",
              "Deine Gutschein-Bestellung ist bei uns eingegangen",
              "Hallo <strong>" + escapeHtml(name) + "</strong>,<br><br>vielen Dank für deine Bestellung von " + gutscheine.length + " Flug-Gutscheinen beim Segelflugplatz Altdorf-Hagenhausen! Jeder Gutschein wird einzeln für die beschenkte Person ausgestellt.",
              gutscheine, null, gutscheinSumme, null, data.zustellung, paymentHtml,
              widerrufMail.buildWiderrufsbelehrungHtml(),
          );
          await transporter.sendMail({
            from,
            to: email,
            subject: "Deine Gutschein-Bestellung beim Segelflugplatz Altdorf",
            html: replyHtml,
          });
        } else if (formType === "gutschein") {
          const flugdauer = data.flugdauer || getFlugdauer(data.flugart || "", parseInt(data.zusatzzeit || "0", 10));
          const qrUrl = buildEpcQrUrl(name, data.wert);
          const paymentHtml = buildPaymentInfoHtml(name, data.wert || "", data.zustellung || "", qrUrl);

          const replyHtml = buildCustomerReplyHtml(
              "Vielen Dank!",
              "Deine Gutschein-Bestellung ist bei uns eingegangen",
              "Hallo <strong>" + escapeHtml(name) + "</strong>,<br><br>vielen Dank für deine Bestellung eines Flug-Gutscheins beim Segelflugplatz Altdorf-Hagenhausen!",
              data.flugart, data.empfaenger, data.wert, flugdauer, data.zustellung, paymentHtml,
              widerrufMail.buildWiderrufsbelehrungHtml(),
          );

          await transporter.sendMail({
            from,
            to: email,
            subject: "Deine Gutschein-Bestellung beim Segelflugplatz Altdorf",
            html: replyHtml,
          });
        }

        res.status(200).json({success: true});
      } catch (error) {
        console.error("sendPublicEmail Fehler:", error);
        res.status(500).json({error: "Mail konnte nicht gesendet werden."});
      }
    },
);

// ========== sendAdminEmail (onCall — Auth erforderlich, für Admin-Aktionen) ==========

exports.sendAdminEmail = onCall(
    {
      secrets: ["SMTP_USER", "SMTP_PASS"],
      cors: [
        "https://www.segelfliegenaltdorf.de",
        "https://segelfliegenaltdorf.de",
      ],
    },
    async (request) => {
      // Auth-Check: Admin oder bestellung@ User
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Nicht eingeloggt.");
      }
      const userEmail = request.auth.token.email;
      if (userEmail !== VEREINS_EMAIL && userEmail !== "bestellung@segelfliegen-altdorf.de") {
        throw new HttpsError("permission-denied", "Keine Berechtigung.");
      }

      const {action, order} = request.data;
      if (!action || !order || typeof order !== "object") {
        throw new HttpsError("invalid-argument", "action und order sind Pflichtfelder.");
      }

      // Order-Felder sanitizen
      const safeOrder = {
        name: limitLength(sanitizeHeader(order.name), 200),
        email: sanitizeHeader(order.email),
        telefon: limitLength(sanitizeHeader(order.telefon), 50),
        flugart: limitLength(sanitizeHeader(order.flugart), 100),
        wert: limitLength(sanitizeHeader(order.wert), 20),
        empfaenger: limitLength(sanitizeHeader(order.empfaenger), 200),
        zustellung: limitLength(sanitizeHeader(order.zustellung), 200),
        zusatzzeit: limitLength(sanitizeHeader(order.zusatzzeit), 10),
        grusstext: limitLength(sanitizeHeader(order.grusstext), 2000),
        flugdauer: limitLength(sanitizeHeader(order.flugdauer), 200),
      };

      const transporter = createTransporter();
      const from = `"Segelflugplatz Altdorf" <${process.env.SMTP_USER}>`;

      try {
        if (action === "paymentReminder") {
          // Zahlungserinnerung an Kunden
          if (!safeOrder.email || !isValidEmail(safeOrder.email)) {
            throw new HttpsError("invalid-argument", "Ungültige Kunden-E-Mail.");
          }

          const flugdauer = safeOrder.flugdauer || getFlugdauer(safeOrder.flugart || "", parseInt(safeOrder.zusatzzeit || "0", 10));
          const qrUrl = buildEpcQrUrl(safeOrder.name, safeOrder.wert);
          const paymentHtml = buildPaymentInfoHtml(safeOrder.name || "", safeOrder.wert || "", safeOrder.zustellung || "", qrUrl);
          const istAbholung = (safeOrder.zustellung || "").indexOf("Abholung") !== -1;

          const replyHtml = buildCustomerReplyHtml(
              "Erinnerung",
              istAbholung ? "Dein Gutschein wartet auf Abholung" : "Deine Zahlung steht noch aus",
              istAbholung
                ? "Hallo <strong>" + escapeHtml(safeOrder.name) + "</strong>,<br><br>wir möchten dich freundlich daran erinnern, dass dein Flug-Gutschein beim Segelflugplatz Altdorf-Hagenhausen noch auf Abholung wartet."
                : "Hallo <strong>" + escapeHtml(safeOrder.name) + "</strong>,<br><br>wir möchten dich freundlich daran erinnern, dass die Zahlung für deinen Flug-Gutschein beim Segelflugplatz Altdorf-Hagenhausen noch aussteht.",
              safeOrder.flugart, safeOrder.empfaenger, safeOrder.wert, flugdauer, safeOrder.zustellung, paymentHtml,
          );

          const reminderSubject = istAbholung ? "Erinnerung — Gutschein-Abholung" : "Zahlungserinnerung — Gutschein-Bestellung";

          const info = await transporter.sendMail({
            from,
            to: safeOrder.email,
            subject: reminderSubject,
            html: replyHtml,
          });
          return {success: true, messageId: info.messageId};
        } else if (action === "paidNotification") {
          // Bezahlt-Benachrichtigung an Verein
          const flugdauer = safeOrder.flugdauer || getFlugdauer(safeOrder.flugart || "", parseInt(safeOrder.zusatzzeit || "0", 10));
          let detailsHtml = "";
          const rows = [
            {label: "Name", value: safeOrder.name || ""},
            {label: "E-Mail", value: safeOrder.email || ""},
            {label: "Telefon", value: safeOrder.telefon || ""},
            {label: "Flugart", value: safeOrder.flugart || ""},
            {label: "Gutscheinwert", value: (safeOrder.wert || "") + " €", style: "font-weight: bold; color: #0ea5e9;"},
            {label: "Empfänger", value: safeOrder.empfaenger || ""},
            {label: "Zustellung", value: safeOrder.zustellung || ""},
            {label: "Flugdauer", value: flugdauer},
            {label: "Status", value: "BEZAHLT", style: "font-weight: bold; color: #2e7d32;"},
          ];
          rows.forEach((row, i) => {
            if (!row.value) return;
            detailsHtml += buildDetailRow(row.label, row.value, i, row.style);
          });

          const subject = "Gutschein-Bestellung bezahlt: " + (safeOrder.name || "");
          const html = buildNotificationHtml(subject, safeOrder.name || "", safeOrder.email || "", safeOrder.telefon || "", safeOrder.grusstext || "(kein Grußtext)", detailsHtml, VOUCHER_ADMIN_LINK_HTML);

          const info = await transporter.sendMail({
            from,
            to: VEREINS_EMAIL,
            cc: isTestOrderName(safeOrder.name) ? undefined
              : "dan@segelfliegen-altdorf.de" + (((safeOrder.zustellung || "").indexOf("Abholung") !== -1 && (safeOrder.zustellung || "").indexOf("Flugplatz") === -1) ? ",joergsperber@arcor.de" : ""),
            subject,
            html,
          });
          return {success: true, messageId: info.messageId};
        } else {
          throw new HttpsError("invalid-argument", "Unbekannte Aktion.");
        }
      } catch (error) {
        if (error instanceof HttpsError) throw error;
        console.error("sendAdminEmail Fehler:", error);
        throw new HttpsError("internal", "Mail konnte nicht gesendet werden.");
      }
    },
);

// ========== sendVoucherEmail (bestehend — Gutschein-PDF per E-Mail) ==========

exports.sendVoucherEmail = onCall(
    {
      secrets: ["SMTP_USER", "SMTP_PASS"],
      cors: [
        "https://www.segelfliegenaltdorf.de",
        "https://segelfliegenaltdorf.de",
      ],
    },
    async (request) => {
      // Nur authentifizierte Admin-User
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Nicht eingeloggt.");
      }
      if (request.auth.token.email !== "info@segelfliegen-altdorf.de") {
        throw new HttpsError("permission-denied", "Nur Admin darf Mails senden.");
      }

      const {to, subject, html, pdfBase64, pdfFilename} = request.data;

      // Validierung
      if (!to || !subject || !html) {
        throw new HttpsError(
            "invalid-argument",
            "to, subject und html sind Pflichtfelder.",
        );
      }

      const mailOptions = {
        from: `"Segelflugplatz Altdorf" <${process.env.SMTP_USER}>`,
        to,
        subject,
        html,
      };

      // PDF-Anhang falls vorhanden
      if (pdfBase64 && pdfFilename) {
        mailOptions.attachments = [
          {
            filename: pdfFilename,
            content: Buffer.from(pdfBase64, "base64"),
            contentType: "application/pdf",
          },
        ];
      }

      const transporter = createTransporter();

      try {
        const info = await transporter.sendMail(mailOptions);
        return {success: true, messageId: info.messageId};
      } catch (error) {
        console.error("SMTP Fehler:", error);
        throw new HttpsError("internal", "Mail konnte nicht gesendet werden.");
      }
    },
);

// ========== Abholung: Übergabe & Barzahlung (Ein-Klick-Link für Jörg) ==========
// Ablauf Abholung Altdorf: Admin erstellt Gutschein (Status "Zahlung offen") → "An Jörg senden"
// (PDF + Einmal-Link) → Jörg übergibt, kassiert, klickt → Bestellung bezahlt + abgeschlossen,
// Gutschein freigeschaltet. Abholung Flugplatz: dasselbe über den "Bezahlt"-Button (ohne Link).

const crypto = require("crypto");
const JOERG_EMAIL = "joergsperber@arcor.de";
const CONFIRM_PICKUP_URL = "https://europe-west1-segelfliegen.cloudfunctions.net/confirmPickup";

function isPickupOrder(zustellung) {
  return (zustellung || "").indexOf("Abholung") !== -1;
}

function isAltdorfPickup(zustellung) {
  return isPickupOrder(zustellung) && (zustellung || "").indexOf("Flugplatz") === -1;
}

// Nur der Hash des Links wird gespeichert — wer Firestore lesen kann, kann den Link nicht nachbauen
function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function tokenMatches(token, storedHash) {
  if (!token || !storedHash || typeof token !== "string" || typeof storedHash !== "string") return false;
  const a = Buffer.from(hashToken(token), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isValidDocId(id) {
  return typeof id === "string" && /^[A-Za-z0-9]{1,64}$/.test(id);
}

// Abholungs-Bestellung als bezahlt verbuchen (Transaktion):
// - Bestellung: paid = true; ist ein Gutschein verknüpft, zusätzlich abgeschlossen
// - verknüpfte Gutscheine: Zahlungsvorbehalt aufheben (paymentPending = false)
// Ohne verknüpften Gutschein bleibt die Bestellung offen, damit er noch erstellt werden kann.
async function settlePickupOrder(orderId, via) {
  const db = getFirestore();
  const orderRef = db.collection("voucherOrders").doc(orderId);
  const voucherQuery = db.collection("vouchers").where("orderId", "==", orderId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(orderRef);
    if (!snap.exists) return {status: "missing"};
    const order = snap.data();
    if (!isPickupOrder(order.zustellung)) return {status: "notPickup", order};
    const vSnap = await tx.get(voucherQuery);
    // Wurde ein Gutschein an Jörg geschickt, gilt genau dieser (ältere Fassungen bleiben gesperrt)
    const vouchers = vSnap.docs.filter((d) => !order.handoverVoucherNumber || d.data().number === order.handoverVoucherNumber);
    const voucherNumbers = vouchers.map((d) => d.data().number || "").filter(Boolean);
    const completed = vouchers.length > 0;
    if (order.paid === true && (order.status === "abgeschlossen" || !completed)) {
      // Nichts Neues zu verbuchen (verhindert doppelte Info-Mails bei wiederholtem Klick)
      return {status: "already", order, completed: order.status === "abgeschlossen", voucherNumbers};
    }
    const now = Date.now();
    const update = {paid: true, paidAt: order.paidAt || now, paidVia: order.paidVia || via};
    if (completed) {
      update.status = "abgeschlossen";
      update.completedAt = now;
    }
    tx.update(orderRef, update);
    vouchers.forEach((d) => {
      if (d.data().paymentPending) tx.update(d.ref, {paymentPending: false});
    });
    return {status: "ok", order, completed, voucherNumbers};
  });
}

// Info-Mail an den Verein, nachdem eine Abholung bezahlt wurde
async function sendPickupSettledMail(order, result, viaLabel, fromHandoverLink) {
  const completed = result.completed;
  const flugdauer = order.flugdauer || getFlugdauer(order.flugart || "", parseInt(order.zusatzzeit || "0", 10));
  const rows = [
    {label: "Flugart", value: order.flugart || ""},
    {label: "Gutscheinwert", value: (order.wert || "") + " €", style: "font-weight: bold; color: #0ea5e9;"},
    {label: "Empfänger", value: order.empfaenger || ""},
    {label: "Zustellung", value: order.zustellung || ""},
    {label: "Flugdauer", value: flugdauer === "pauschal" ? "" : flugdauer},
    {label: "Gutschein-Nr.", value: (result.voucherNumbers || []).join(", ")},
    {label: "Bestätigt über", value: viaLabel},
    {label: "Status", value: completed ? "BEZAHLT & ABGESCHLOSSEN" : "BEZAHLT — Gutschein noch erstellen",
      style: "font-weight: bold; color: #2e7d32;"},
  ];
  let detailsHtml = "";
  let i = 0;
  rows.forEach((row) => {
    if (!row.value) return;
    detailsHtml += buildDetailRow(row.label, row.value, i++, row.style);
  });
  const subject = (completed ? "Gutschein übergeben & bezahlt: " : "Gutschein-Abholung bezahlt: ")
      + sanitizeHeader(order.name || "");
  const html = buildNotificationHtml(subject, order.name || "", order.email || "", order.telefon || "",
      completed ? "Der Gutschein wurde übergeben und bar bezahlt. Bestellung ist abgeschlossen, der Gutschein ist freigeschaltet — nichts mehr zu tun."
                : "Bezahlt, aber es ist noch kein Gutschein mit dieser Bestellung verknüpft. Bitte Gutschein erstellen und die Bestellung danach abschließen.",
      detailsHtml, completed ? "" : VOUCHER_ADMIN_LINK_HTML);
  await createTransporter().sendMail({
    from: `"Segelflugplatz Altdorf" <${process.env.SMTP_USER}>`,
    to: VEREINS_EMAIL,
    // Jörg bei Altdorf-Abholungen informieren — außer er hat selbst über seinen Link bestätigt
    cc: isTestOrderName(order.name) ? undefined : "dan@segelfliegen-altdorf.de"
        + (isAltdorfPickup(order.zustellung) && !fromHandoverLink ? "," + JOERG_EMAIL : ""),
    subject,
    html,
  });
}

// "Bezahlt" bei Abholungs-Bestellungen (intern.html + /bestellungen/) — bezahlt + abschließen + freischalten
exports.markPickupPaid = onCall(
    {
      secrets: ["SMTP_USER", "SMTP_PASS"],
      cors: [
        "https://www.segelfliegenaltdorf.de",
        "https://segelfliegenaltdorf.de",
      ],
    },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Nicht eingeloggt.");
      }
      const userEmail = request.auth.token.email;
      if (userEmail !== VEREINS_EMAIL && userEmail !== "bestellung@segelfliegen-altdorf.de") {
        throw new HttpsError("permission-denied", "Keine Berechtigung.");
      }
      const {orderId, notify} = request.data || {};
      if (!isValidDocId(orderId)) {
        throw new HttpsError("invalid-argument", "Ungültige Bestell-ID.");
      }
      const viaLabel = userEmail === VEREINS_EMAIL ? "Admin (intern)" : "Bestellungen-Seite";
      const via = userEmail === VEREINS_EMAIL ? "admin" : "bestellungen";
      const result = await settlePickupOrder(orderId, via);
      if (result.status === "missing") throw new HttpsError("not-found", "Bestellung nicht gefunden.");
      if (result.status === "notPickup") throw new HttpsError("failed-precondition", "Keine Abholungs-Bestellung.");

      // Sammelbestellung: die ganze Gruppe wurde zusammen bar bezahlt → alle Gutscheine der Gruppe verbuchen
      const gruppeId = result.order && result.order.gruppeId;
      if (typeof gruppeId === "string" && gruppeId) {
        const geschwister = await getFirestore().collection("voucherOrders").where("gruppeId", "==", gruppeId).get();
        for (const d of geschwister.docs) {
          if (d.id === orderId) continue;
          const r = await settlePickupOrder(d.id, via);
          if (r.status === "ok") result.status = "ok";
          if (r.status === "ok" || r.status === "already") {
            result.completed = result.completed && !!r.completed;
            result.voucherNumbers = (result.voucherNumbers || []).concat(r.voucherNumbers || []);
          }
        }
        result.order = {
          ...result.order,
          flugart: geschwister.size + " Gutscheine (Sammelbestellung)",
          empfaenger: geschwister.docs.map((d) => d.data().empfaenger || "").filter(Boolean).join(", "),
          wert: result.order.gruppeSumme || result.order.wert,
          flugdauer: "pauschal",
        };
      }

      let mailSent = false;
      if (result.status === "ok" && notify) {
        try {
          await sendPickupSettledMail(result.order, result, viaLabel);
          mailSent = true;
        } catch (e) {
          // Buchung ist bereits gespeichert — Mailfehler nicht als Gesamtfehler melden
          console.error("markPickupPaid: Info-Mail fehlgeschlagen:", e);
        }
      }
      return {status: result.status, completed: !!result.completed, mailSent};
    },
);

// ========== Gutschein-Übersicht (offener Wert + CSV-Export) ==========

// Euro-Betrag aus Freitext ("80,00", "48", "1.000,00") → Zahl; leer/ungültig → null
function parseEuroValue(v) {
  let s = String(v || "").replace(/[€\s]/g, "");
  if (!s) return null;
  if (s.indexOf(",") !== -1) s = s.replace(/\./g, "").replace(",", ".");
  const n = parseFloat(s);
  return isFinite(n) ? n : null;
}

// Heutiges Datum in deutscher Zeit als "JJJJ-MM-TT"
function berlinIsoDate(ms) {
  return new Date(ms || Date.now()).toLocaleDateString("sv-SE", {timeZone: "Europe/Berlin"});
}

function berlinDisplayDate(ms) {
  if (!ms) return "";
  return new Date(ms).toLocaleDateString("de-DE", {
    timeZone: "Europe/Berlin", day: "2-digit", month: "2-digit", year: "numeric",
  });
}

// "Gültig bis" (TT.MM.JJJJ) liegt vor heute?
function isVoucherExpiredBerlin(validUntil) {
  const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(String(validUntil || "").trim());
  if (!m) return false;
  const iso = `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return iso < berlinIsoDate();
}

// CSV-Zelle für Excel (Semikolon); Formel-Injection verhindern, da Namen aus Kundeneingaben stammen
function csvCell(v) {
  let s = String(v === undefined || v === null ? "" : v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, "\"\"")}"` : s;
}

// Offener Wert = verkaufte Gutscheine: nicht eingelöst, nicht ersetzt, nicht gesponsert,
// nicht unter Zahlungsvorbehalt (abgelaufene zählen mit). Gesponserte werden getrennt summiert.
function buildVoucherReport(vouchers) {
  let openCount = 0;
  let pendingCount = 0;
  let openValue = 0;
  let sponsoredCount = 0;
  let sponsoredValue = 0;
  const rows = vouchers.slice()
      .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
      .map((v) => {
        const value = parseEuroValue(v.value);
        let status;
        if (v.redeemed) {
          status = "eingelöst";
        } else if (v.supersededBy) {
          status = "ersetzt";
        } else if (v.sponsored) {
          sponsoredCount++;
          sponsoredValue += value || 0;
          status = isVoucherExpiredBerlin(v.validUntil) ? "abgelaufen" : "offen";
        } else {
          openCount++;
          if (v.paymentPending) {
            pendingCount++;
            status = "Zahlung offen";
          } else {
            openValue += value || 0;
            status = isVoucherExpiredBerlin(v.validUntil) ? "abgelaufen" : "offen";
          }
        }
        return [
          v.number, v.recipient, v.ordererName, v.flightType,
          value === null ? "" : value.toFixed(2).replace(".", ","),
          v.sponsored ? "gesponsert" : "verkauft",
          berlinDisplayDate(v.timestamp), v.validUntil, status,
          v.redeemed ? berlinDisplayDate(v.redeemedAt) : "",
        ];
      });
  const header = ["Nummer", "Empfänger", "Besteller", "Flugart", "Wert (€)", "Art",
    "Erstellt", "Gültig bis", "Status", "Eingelöst am"];
  const csv = [header].concat(rows).map((r) => r.map(csvCell).join(";")).join("\r\n");
  return {
    openCount, pendingCount, openValue: Math.round(openValue * 100) / 100,
    sponsoredCount, sponsoredValue: Math.round(sponsoredValue * 100) / 100,
    csv, date: berlinIsoDate(),
  };
}

// Kassier (/bestellungen/) + Admin: offener Gutscheinwert und Gutscheinliste als CSV.
// Der Bestellungs-User darf vouchers per Rules nicht lesen — daher serverseitig.
exports.getVoucherReport = onCall(
    {
      cors: [
        "https://www.segelfliegenaltdorf.de",
        "https://segelfliegenaltdorf.de",
      ],
    },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Nicht eingeloggt.");
      }
      const userEmail = request.auth.token.email;
      if (userEmail !== VEREINS_EMAIL && userEmail !== "bestellung@segelfliegen-altdorf.de") {
        throw new HttpsError("permission-denied", "Keine Berechtigung.");
      }
      const snap = await getFirestore().collection("vouchers").get();
      return buildVoucherReport(snap.docs.map((d) => d.data()));
    },
);

// Mail an Jörg: Gutschein(e) zur Abholung + Bestätigungs-Button (manuell "An Jörg senden" und automatisch)
// posten: [{number, empfaenger, flugart, flugdauer, wert}] — mehrere bei einer Sammelbestellung
function buildPickupHandoverMail(order, posten, isPaid, confirmUrl) {
  const mehrere = posten.length > 1;
  const wert = mehrere ? summeEuro(posten.map((p) => p.wert)) : (posten[0].wert || "");
  const rows = [];
  if (mehrere) {
    posten.forEach((p, k) => rows.push({
      label: "Gutschein " + (k + 1),
      value: p.number + "\n" + (p.empfaenger || "") + " · " + (p.flugart || ""),
      style: "white-space: pre-line;",
    }));
  } else {
    const p = posten[0];
    rows.push(
        {label: "Gutschein-Nr.", value: p.number},
        {label: "Empfänger", value: p.empfaenger || ""},
        {label: "Flugart", value: p.flugart || ""},
        {label: "Flugdauer", value: p.flugdauer === "pauschal" ? "" : (p.flugdauer || "")},
    );
  }
  rows.push(isPaid
    ? {label: "Zahlung", value: "Bereits bezahlt, NICHTS kassieren", style: "font-weight: bold; color: #2e7d32; font-size: 16px;"}
    : {label: "Bar kassieren", value: wert ? wert + " €" : "", style: "font-weight: bold; color: #c62828; font-size: 16px;"});
  let detailsHtml = "";
  let i = 0;
  rows.forEach((row) => {
    if (!row.value) return;
    detailsHtml += buildDetailRow(row.label, row.value, i++, row.style);
  });
  const buttonHtml = buildAdminLinkHtml(
      confirmUrl,
      isPaid ? (mehrere ? "Gutscheine übergeben" : "Gutschein übergeben") : "Übergeben & " + (wert ? wert + " € " : "Geld ") + "erhalten",
      "Erst klicken, wenn " + (mehrere ? "die Gutscheine übergeben" : "der Gutschein übergeben") + (isPaid ? "" : " und bezahlt")
        + " " + (mehrere ? "sind" : "ist") + ". Danach folgt noch eine Bestätigungsseite.",
  );
  const subject = mehrere
    ? posten.length + " Gutscheine zur Abholung: " + sanitizeHeader(order.name || "")
    : "Gutschein zur Abholung: " + sanitizeHeader(posten[0].empfaenger || order.name || "");
  const text = mehrere
    ? "Hallo Jörg,\n\ndie " + posten.length + " Gutscheine für diese Bestellung liegen als PDF im Anhang. "
      + (isPaid ? "Der Besteller holt sie bei dir ab. Sie sind bereits bezahlt, bitte nichts kassieren.\n\n"
                : "Der Besteller holt sie bei dir ab und zahlt bar, zusammen " + wert + " €.\n\n")
      + "Sobald die Gutscheine übergeben" + (isPaid ? "" : " und bezahlt") + " sind, klick bitte einfach auf den Button unten. "
      + "Damit ist die Bestellung erledigt und die Gutscheine sind freigeschaltet."
    : "Hallo Jörg,\n\nder Gutschein für diese Bestellung liegt als PDF im Anhang. "
      + (isPaid ? "Der Besteller holt ihn bei dir ab. Er ist bereits bezahlt, bitte nichts kassieren.\n\n"
                : "Der Besteller holt ihn bei dir ab und zahlt bar.\n\n")
      + "Sobald der Gutschein übergeben" + (isPaid ? "" : " und bezahlt") + " ist, klick bitte einfach auf den Button unten. "
      + "Damit ist die Bestellung erledigt und der Gutschein freigeschaltet.";
  const html = buildNotificationHtml(subject, order.name || "", order.email || "", order.telefon || "", text, detailsHtml, buttonHtml);
  return {subject, html};
}

// "An Jörg senden": Gutschein-PDF + Einmal-Link zur Übergabe-Bestätigung an Jörg (Abholung Altdorf)
exports.sendPickupHandover = onCall(
    {
      secrets: ["SMTP_USER", "SMTP_PASS"],
      cors: [
        "https://www.segelfliegenaltdorf.de",
        "https://segelfliegenaltdorf.de",
      ],
    },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Nicht eingeloggt.");
      }
      if (request.auth.token.email !== VEREINS_EMAIL) {
        throw new HttpsError("permission-denied", "Nur Admin.");
      }
      const {orderId, voucherNumber, pdfBase64, pdfFilename} = request.data || {};
      if (!isValidDocId(orderId)) {
        throw new HttpsError("invalid-argument", "Ungültige Bestell-ID.");
      }
      if (typeof voucherNumber !== "string" || !voucherNumber.trim() || voucherNumber.length > 60) {
        throw new HttpsError("invalid-argument", "Gutschein-Nummer fehlt.");
      }
      if (typeof pdfBase64 !== "string" || !pdfBase64 || pdfBase64.length > 8 * 1024 * 1024) {
        throw new HttpsError("invalid-argument", "PDF fehlt oder ist zu groß.");
      }
      const safeFilename = /^[A-Za-z0-9._-]{1,100}\.pdf$/.test(pdfFilename || "") ? pdfFilename : "Gutschein.pdf";

      const db = getFirestore();
      const orderRef = db.collection("voucherOrders").doc(orderId);
      const orderSnap = await orderRef.get();
      if (!orderSnap.exists) throw new HttpsError("not-found", "Bestellung nicht gefunden.");
      const order = orderSnap.data();
      if (!isAltdorfPickup(order.zustellung)) {
        throw new HttpsError("failed-precondition", "Nur für Abholung in Altdorf.");
      }
      if (order.status === "abgeschlossen") {
        throw new HttpsError("failed-precondition", "Bestellung ist bereits abgeschlossen.");
      }

      // Gutschein verknüpfen + neuer Einmal-Link — in einer Transaktion:
      // - nur ein Gutschein ohne fremde Bestellung und nicht eingelöst
      // - ältere, für diese Bestellung angelegte Fassungen werden entkoppelt (bleiben gesperrt)
      // - ein erneutes Senden macht den alten Link ungültig
      const number = voucherNumber.trim();
      const token = crypto.randomBytes(24).toString("hex");
      const isPaid = order.paid === true;
      await db.runTransaction(async (tx) => {
        const vSnap = await tx.get(db.collection("vouchers").where("number", "==", number).limit(1));
        if (vSnap.empty) {
          throw new HttpsError("failed-precondition", "Gutschein ist noch nicht gespeichert — bitte erneut versuchen.");
        }
        const v = vSnap.docs[0].data();
        if (v.orderId && v.orderId !== orderId) {
          throw new HttpsError("failed-precondition", "Diese Gutschein-Nr. gehört zu einer anderen Bestellung.");
        }
        if (v.redeemed) {
          throw new HttpsError("failed-precondition", "Dieser Gutschein ist bereits eingelöst.");
        }
        const others = await tx.get(db.collection("vouchers").where("orderId", "==", orderId));
        others.forEach((d) => {
          if (d.id !== vSnap.docs[0].id && !d.data().redeemed) {
            tx.update(d.ref, {orderId: null, supersededBy: number, paymentPending: true});
          }
        });
        tx.update(vSnap.docs[0].ref, {orderId, paymentPending: !isPaid});
        tx.update(orderRef, {
          handoverTokenHash: hashToken(token),
          handoverSentAt: Date.now(),
          handoverVoucherNumber: number,
        });
      });
      const confirmUrl = CONFIRM_PICKUP_URL + "?o=" + encodeURIComponent(orderId) + "&t=" + token;

      const mail = buildPickupHandoverMail(order, [{
        number,
        empfaenger: order.empfaenger || "",
        flugart: order.flugart || "",
        flugdauer: order.flugdauer || getFlugdauer(order.flugart || "", parseInt(order.zusatzzeit || "0", 10)),
        wert: order.wert || "",
      }], isPaid, confirmUrl);

      try {
        const info = await createTransporter().sendMail({
          from: `"Segelflugplatz Altdorf" <${process.env.SMTP_USER}>`,
          to: joergOrTest(order),
          cc: isTestOrderName(order.name) ? undefined : VEREINS_EMAIL,
          subject: mail.subject,
          html: mail.html,
          attachments: [{
            filename: safeFilename,
            content: Buffer.from(pdfBase64, "base64"),
            contentType: "application/pdf",
          }],
        });
        return {success: true, messageId: info.messageId};
      } catch (error) {
        console.error("sendPickupHandover SMTP Fehler:", error);
        throw new HttpsError("internal", "Mail konnte nicht gesendet werden.");
      }
    },
);

// Einfache, eigenständige HTML-Seite für den Übergabe-Link (kein Login, keine externen Skripte)
function buildPickupPage(title, bodyHtml, tone) {
  const color = tone === "ok" ? "#2e7d32" : (tone === "warn" ? "#c62828" : "#0f3460");
  return "<!DOCTYPE html><html lang=\"de\"><head><meta charset=\"utf-8\">"
      + "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">"
      + "<meta name=\"robots\" content=\"noindex, nofollow\">"
      + "<title>" + escapeHtml(title) + " — Segelflugplatz Altdorf</title>"
      + "<style>body{margin:0;padding:0 16px;background:#f4f6f8;font-family:system-ui,sans-serif,Arial;color:#333;}"
      + ".card{max-width:480px;margin:24px auto;background:#fff;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.08);overflow:hidden;}"
      + ".head{background:linear-gradient(135deg,#0f3460,#1a4a8a);color:#fff;padding:20px;text-align:center;}"
      + ".head img{width:48px;height:48px;border-radius:50%;display:block;margin:0 auto 8px;}"
      + ".body{padding:22px;font-size:16px;line-height:1.6;}"
      + "h1{font-size:20px;color:" + color + ";margin:0 0 12px;}"
      + "table{width:100%;border-collapse:collapse;margin:14px 0;font-size:15px;}"
      + "td{padding:8px 6px;border-bottom:1px solid #eee;}td:first-child{color:#666;width:42%;}"
      + "button{width:100%;padding:16px;font-size:17px;font-weight:bold;color:#fff;background:#2e7d32;border:0;border-radius:10px;cursor:pointer;}"
      + ".hint{font-size:13px;color:#888;margin-top:10px;text-align:center;}"
      + "</style></head><body><div class=\"card\"><div class=\"head\">"
      + "<img src=\"" + LOGO_URL + "\" alt=\"\"><div style=\"font-size:13px;color:#a8c8f0;\">Segelflugplatz Altdorf-Hagenhausen</div></div>"
      + "<div class=\"body\"><h1>" + escapeHtml(title) + "</h1>" + bodyHtml + "</div></div></body></html>";
}

function sendPickupPage(res, statusCode, title, bodyHtml, tone) {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.set("Cache-Control", "no-store");
  res.set("X-Frame-Options", "DENY");
  res.set("Referrer-Policy", "no-referrer");
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.set("Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; img-src https://raw.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'");
  res.status(statusCode).send(buildPickupPage(title, bodyHtml, tone));
}

// Übergabe-Link: GET zeigt nur die Bestätigungsseite (Mail-Virenscanner, die Links vorab
// aufrufen, lösen so nichts aus); erst der POST über den Button verbucht die Zahlung.
exports.confirmPickup = onRequest(
    {
      secrets: ["SMTP_USER", "SMTP_PASS"],
      invoker: "public",
      cors: false,
    },
    async (req, res) => {
      if (req.method !== "GET" && req.method !== "POST") {
        res.status(405).send("Nur GET/POST erlaubt");
        return;
      }
      const params = req.method === "POST" ? Object.assign({}, req.query, req.body || {}) : req.query;
      const orderId = typeof params.o === "string" ? params.o : "";
      const token = typeof params.t === "string" ? params.t : "";
      const invalidHtml = "<p>Dieser Link ist ungültig oder wurde durch einen neueren Link ersetzt.</p>"
          + "<p>Bitte melde dich kurz bei Stefan bzw. unter info@segelfliegen-altdorf.de.</p>";

      try {
        if (!isValidDocId(orderId) || !/^[a-f0-9]{48}$/.test(token)) {
          sendPickupPage(res, 404, "Link ungültig", invalidHtml, "warn");
          return;
        }
        const snap = await getFirestore().collection("voucherOrders").doc(orderId).get();
        const order = snap.exists ? snap.data() : null;
        if (!order || !tokenMatches(token, order.handoverTokenHash)) {
          sendPickupPage(res, 404, "Link ungültig", invalidHtml, "warn");
          return;
        }

        // Sammelbestellung: alle Bestellungen der Gruppe, die mit demselben Link verschickt wurden
        let gruppe = [{id: orderId, data: order}];
        if (typeof order.gruppeId === "string" && order.gruppeId) {
          gruppe = (await ordersOfGroup(orderId, order))
              .filter((o) => o.id === orderId || tokenMatches(token, o.data.handoverTokenHash));
        }
        const mehrere = gruppe.length > 1;
        const betrag = mehrere ? summeEuro(gruppe.map((o) => o.data.wert)) : (order.wert || "");
        const alreadyPaid = gruppe.every((o) => o.data.paid === true);
        const summary = "<table>"
            + (mehrere
              ? gruppe.map((o, k) => "<tr><td>Gutschein " + (k + 1) + "</td><td><strong>" + escapeHtml(o.data.handoverVoucherNumber || "—")
                  + "</strong><br>" + escapeHtml(o.data.empfaenger || "—") + " · " + escapeHtml(o.data.flugart || "—") + "</td></tr>").join("")
                + "<tr><td>Besteller</td><td>" + escapeHtml(order.name || "—") + "</td></tr>"
              : "<tr><td>Gutschein-Nr.</td><td><strong>" + escapeHtml(order.handoverVoucherNumber || "—") + "</strong></td></tr>"
                + "<tr><td>Besteller</td><td>" + escapeHtml(order.name || "—") + "</td></tr>"
                + "<tr><td>Empfänger</td><td>" + escapeHtml(order.empfaenger || "—") + "</td></tr>"
                + "<tr><td>Flugart</td><td>" + escapeHtml(order.flugart || "—") + "</td></tr>")
            + (alreadyPaid
              ? "<tr><td>Zahlung</td><td><strong style=\"color:#2e7d32;\">bereits bezahlt, nichts kassieren</strong></td></tr>"
              : "<tr><td>Betrag (bar)</td><td><strong>" + escapeHtml(betrag ? betrag + " €" : "—") + "</strong></td></tr>")
            + "</table>";

        if (gruppe.every((o) => o.data.paid === true && o.data.status === "abgeschlossen")) {
          sendPickupPage(res, 200, "Bereits erledigt", summary
              + "<p>Diese Übergabe ist schon bestätigt — es ist nichts mehr zu tun. Danke!</p>", "ok");
          return;
        }

        if (req.method === "GET") {
          sendPickupPage(res, 200, "Gutschein übergeben?", summary
              + (alreadyPaid
                ? "<p>Bitte erst bestätigen, wenn du den Gutschein <strong>übergeben</strong> hast.</p>"
                : "<p>Bitte erst bestätigen, wenn du den Gutschein <strong>übergeben</strong> und das Geld <strong>erhalten</strong> hast.</p>")
              // o/t zusätzlich in der URL — funktioniert auch, falls der Formular-Body nicht geparst wird
              + "<form method=\"post\" action=\"" + CONFIRM_PICKUP_URL + "?o=" + encodeURIComponent(orderId) + "&amp;t=" + encodeURIComponent(token) + "\">"
              + "<input type=\"hidden\" name=\"o\" value=\"" + escapeHtml(orderId) + "\">"
              + "<input type=\"hidden\" name=\"t\" value=\"" + escapeHtml(token) + "\">"
              + "<button type=\"submit\">✔ " + (alreadyPaid ? (mehrere ? "Gutscheine übergeben" : "Gutschein übergeben")
                : "Übergeben &amp; " + escapeHtml(betrag ? betrag + " € " : "Geld ") + "erhalten") + "</button>"
              + "</form><div class=\"hint\">Danach ist die Bestellung abgeschlossen und " + (mehrere ? "die Gutscheine sind" : "der Gutschein ist") + " freigeschaltet.</div>", "info");
          return;
        }

        // POST: verbuchen (bei einer Sammelbestellung alle Gutscheine dieses Links)
        const result = await settlePickupOrder(orderId, "uebergabe-link");
        if (result.status === "missing" || result.status === "notPickup") {
          sendPickupPage(res, 404, "Link ungültig", invalidHtml, "warn");
          return;
        }
        if (mehrere) {
          for (const o of gruppe) {
            if (o.id === orderId) continue;
            const r = await settlePickupOrder(o.id, "uebergabe-link");
            if (r.status === "ok") result.status = "ok";
            if (r.status === "ok" || r.status === "already") {
              result.completed = result.completed && !!r.completed;
              result.voucherNumbers = (result.voucherNumbers || []).concat(r.voucherNumbers || []);
            } else {
              result.completed = false;
            }
          }
          result.order = Object.assign({}, result.order, {
            flugart: gruppe.length + " Gutscheine (Sammelbestellung)",
            empfaenger: gruppe.map((o) => o.data.empfaenger || "").filter(Boolean).join(", "),
            wert: betrag,
            flugdauer: "pauschal",
          });
        }
        let mailOk = result.status !== "ok";
        if (result.status === "ok") {
          try {
            await sendPickupSettledMail(result.order, result, "Jörg (Übergabe-Link)", true);
            mailOk = true;
          } catch (e) {
            console.error("confirmPickup: Info-Mail fehlgeschlagen:", e);
          }
        }
        if (!result.completed) {
          // Kein (gültiger) Gutschein mehr verknüpft — Zahlung ist verbucht, Rest muss der Verein klären
          sendPickupPage(res, 200, "Zahlung verbucht", summary
              + "<p>Die Zahlung ist verbucht. " + (mehrere ? "Mindestens ein Gutschein ist" : "Der Gutschein ist") + " im System aber nicht mehr mit dieser Bestellung verknüpft. "
              + "bitte kurz bei Stefan bzw. unter info@segelfliegen-altdorf.de melden.</p>", "warn");
          return;
        }
        sendPickupPage(res, 200, "Danke — erledigt!", summary
            + "<p>Die Bestellung ist als <strong>bezahlt und abgeschlossen</strong> verbucht, " + (mehrere ? "die Gutscheine sind" : "der Gutschein ist") + " freigeschaltet."
            + (mailOk ? " Der Verein wurde automatisch informiert." : "") + "</p>", "ok");
      } catch (e) {
        console.error("confirmPickup Fehler:", e);
        sendPickupPage(res, 500, "Technischer Fehler",
            "<p>Das hat leider nicht geklappt. Bitte versuch es gleich nochmal oder melde dich bei info@segelfliegen-altdorf.de.</p>", "warn");
      }
    },
);

// ========== Automatischer Gutschein-Versand ==========
// Abholung Altdorf: Bestellung geht ein → Gutschein(e) mit Zahlungsvorbehalt anlegen, PDF + Übergabe-Link an Jörg
// (wie "An Jörg senden"). Jörg klickt nach Übergabe + Barzahlung → alles abgeschlossen (confirmPickup).
// Überweisung: "Bezahlt" (intern + /bestellungen/) → Gutschein(e) anlegen, PDF an den Kunden, Bestellung abschließen.
// Jede Mail geht in Kopie an info@. Flugart, Betrag und Flugdauer kommen aus dem öffentlichen Formular und werden
// deshalb gegen die Preisliste geprüft; passt etwas nicht, bleibt es beim manuellen Weg (Info an info@).
// Gezeichnet wird mit gutschein-render.js (gutschein-pdf.js), also genau wie in intern.html.

const {onDocumentCreated} = require("firebase-functions/v2/firestore");
const gutscheinPdf = require("./gutschein-pdf");

// Schutz vor Mail-Fluten an Jörg (Bestellungen lassen sich auch direkt in Firestore anlegen)
const AUTO_HANDOVER_MAX_PRO_STUNDE = 10;
const MAX_GRUPPE = 10;

// "48,00 €" → 48 (wie parsePrice in news-db.js)
function parsePriceLabel(str) {
  if (!str) return 0;
  return parseFloat(String(str).replace(/[^\d,]/g, "").replace(",", ".")) || 0;
}

// Minutenpreis zur Flugart (wie findPerMinPrice in news-db.js)
function findPerMinPrice(items, baseLabel) {
  const lower = String(baseLabel || "").toLowerCase();
  const perMinItems = items.filter((i) => !!i.perMinute && i.label);
  for (const item of perMinItems) {
    const keywords = String(item.label).toLowerCase().replace(/verl.ngerung\s*/i, "").trim();
    if (keywords && lower.indexOf(keywords) !== -1) return parsePriceLabel(item.price);
  }
  return 0;
}

async function loadPriceItems() {
  const snap = await getFirestore().collection("prices").get();
  return snap.docs.map((d) => d.data());
}

// Bestellung gegen die Preisliste prüfen. Ergebnis: {ok, wert, flugdauer} oder {ok: false, grund}
function checkOrderAgainstPrices(order, items) {
  const flugart = String(order.flugart || "").trim();
  const item = items.find((i) => !!i.gutschein && i.label && String(i.label).trim() === flugart);
  if (!item) return {ok: false, grund: "Flugart „" + flugart + "“ steht nicht (mehr) in der Preisliste"};
  const zRoh = String(order.zusatzzeit === undefined || order.zusatzzeit === null ? "0" : order.zusatzzeit).trim() || "0";
  if (!/^\d{1,3}$/.test(zRoh)) return {ok: false, grund: "Zusatzzeit ungültig"};
  const zusatz = parseInt(zRoh, 10);
  const perMin = findPerMinPrice(items, item.label);
  if (zusatz > 120 || (perMin === 0 && zusatz > 0)) return {ok: false, grund: "Zusatzzeit bei dieser Flugart nicht möglich"};
  const summe = Math.round((parsePriceLabel(item.price) + zusatz * perMin) * 100) / 100;
  const bestellt = parseEuroValue(order.wert);
  const wert = summe.toFixed(2).replace(".", ",");
  if (bestellt === null || Math.abs(bestellt - summe) > 0.005) {
    return {ok: false, grund: "Betrag " + (order.wert || "—") + " € passt nicht zur Preisliste (" + wert + " €)"};
  }
  const desc = String(item.description || "").trim();
  const flugdauer = desc ? (zusatz > 0 ? desc + " + " + zusatz + " Min. zusätzlich" : desc) : getFlugdauer(flugart, zusatz);
  return {ok: true, wert, flugdauer, zusatz};
}

// Datum/Uhrzeit in deutscher Zeit, zerlegt
function berlinParts(ms) {
  const teile = new Intl.DateTimeFormat("de-DE", {
    timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const t = (typ) => (teile.find((p) => p.type === typ) || {}).value || "";
  return {y: t("year"), mo: t("month"), d: t("day"), h: t("hour"), mi: t("minute")};
}

// Gültig bis = heute + 3 Jahre (wie intern.html; 29.02. wird wie dort zum 01.03.)
function validUntilBerlin(ms) {
  const p = berlinParts(ms);
  const jahr = parseInt(p.y, 10) + 3;
  if (p.mo === "02" && p.d === "29" && !(jahr % 4 === 0 && (jahr % 100 !== 0 || jahr % 400 === 0))) return "01.03." + jahr;
  return p.d + "." + p.mo + "." + jahr;
}

// Gutschein zur Bestellung anlegen (Transaktion). Gibt es schon einen gültigen, wird dieser genommen.
// Nummer wie in intern.html: GS-JJJJ-MMTT-HHMM, bei Kollision -2, -3, …
async function ensureVoucherForOrder(orderId, check, paymentPending) {
  const db = getFirestore();
  const orderRef = db.collection("voucherOrders").doc(orderId);
  return db.runTransaction(async (tx) => {
    const oSnap = await tx.get(orderRef);
    if (!oSnap.exists) throw new Error("Bestellung " + orderId + " fehlt");
    const order = oSnap.data();
    const vSnap = await tx.get(db.collection("vouchers").where("orderId", "==", orderId));
    const vorhanden = vSnap.docs.find((d) => {
      const v = d.data();
      return !v.redeemed && !v.supersededBy && (!order.handoverVoucherNumber || v.number === order.handoverVoucherNumber);
    });
    if (vorhanden) {
      const v = vorhanden.data();
      if (!paymentPending && v.paymentPending) tx.update(vorhanden.ref, {paymentPending: false});
      return Object.assign({}, v, {id: vorhanden.id, paymentPending: !!(paymentPending && v.paymentPending), neu: false});
    }
    const now = Date.now();
    const p = berlinParts(now);
    const basis = "GS-" + p.y + "-" + p.mo + p.d + "-" + p.h + p.mi;
    let nummer = null;
    for (let n = 1; n <= 30 && !nummer; n++) {
      const kandidat = n === 1 ? basis : basis + "-" + n;
      const q = await tx.get(db.collection("vouchers").where("number", "==", kandidat).limit(1));
      if (q.empty) nummer = kandidat;
    }
    if (!nummer) throw new Error("Keine freie Gutschein-Nr. gefunden");
    const data = {
      recipient: String(order.empfaenger || "").trim(),
      flightType: String(order.flugart || "").trim(),
      greeting: String(order.grusstext || "").trim(),
      number: nummer,
      value: check.wert,
      validUntil: validUntilBerlin(now),
      zusatzzeit: String(check.zusatz || 0),
      showValue: order.wertAnzeigen !== false,
      flugdauer: check.flugdauer,
      redeemed: false,
      orderId: orderId,
      paymentPending: !!paymentPending,
      timestamp: now,
    };
    const besteller = String(order.name || "").trim();
    if (besteller) data.ordererName = besteller;
    const ref = db.collection("vouchers").doc();
    tx.create(ref, data);
    return Object.assign({}, data, {id: ref.id, neu: true});
  });
}

// Alle Bestellungen einer Sammelbestellung (sortiert), sonst nur diese
async function ordersOfGroup(orderId, order) {
  const gruppeId = order && order.gruppeId;
  if (typeof gruppeId !== "string" || !gruppeId) return [{id: orderId, data: order}];
  const snap = await getFirestore().collection("voucherOrders").where("gruppeId", "==", gruppeId).limit(MAX_GRUPPE + 1).get();
  const liste = snap.docs.map((d) => ({id: d.id, data: d.data()}));
  if (!liste.some((o) => o.id === orderId)) liste.push({id: orderId, data: order});
  return liste.sort((a, b) => (a.data.gruppeNr || 0) - (b.data.gruppeNr || 0));
}

// PDF-Anhänge zu den Gutscheinen
function voucherAttachments(vouchers) {
  return vouchers.map((v) => ({
    filename: gutscheinPdf.voucherPdfFilename(v.number),
    content: gutscheinPdf.buildVoucherPdf(v),
    contentType: "application/pdf",
  }));
}

function summeEuro(werte) {
  const s = werte.reduce((a, w) => a + (parseEuroValue(w) || 0), 0);
  return s.toFixed(2).replace(".", ",");
}

// Info an info@, wenn die Automatik nicht greifen konnte (dann gilt der manuelle Weg wie bisher)
async function sendAutoProblemMail(order, titel, text) {
  try {
    const subject = titel + ": " + sanitizeHeader(order.name || "");
    let detailsHtml = "";
    let i = 0;
    [
      {label: "Empfänger", value: order.empfaenger || ""},
      {label: "Flugart", value: order.flugart || ""},
      {label: "Wert", value: order.wert ? order.wert + " €" : ""},
      {label: "Zustellung", value: order.zustellung || ""},
    ].forEach((row) => {
      if (row.value) detailsHtml += buildDetailRow(row.label, row.value, i++);
    });
    await createTransporter().sendMail({
      from: `"Segelflugplatz Altdorf" <${process.env.SMTP_USER}>`,
      to: VEREINS_EMAIL,
      subject,
      html: buildNotificationHtml(subject, order.name || "", order.email || "", order.telefon || "", text, detailsHtml, VOUCHER_ADMIN_LINK_HTML),
    });
  } catch (e) {
    console.error("Info-Mail (Automatik) fehlgeschlagen:", e);
  }
}

// Abholung Altdorf: sobald die Bestellung (bei Sammelbestellungen: die letzte der Gruppe) eingeht
exports.autoPickupHandover = onDocumentCreated(
    {
      document: "voucherOrders/{orderId}",
      secrets: ["SMTP_USER", "SMTP_PASS"],
      memory: "512MiB",
      timeoutSeconds: 120,
    },
    async (event) => {
      const snap = event.data;
      if (!snap) return;
      const orderId = event.params.orderId;
      const order = snap.data() || {};
      if (!isAltdorfPickup(order.zustellung)) return;
      // Nur frisch eingegangene, unbezahlte Bestellungen (paid/status lassen sich beim Anlegen frei setzen)
      if (order.paid !== false || order.status !== "neu") return;
      const db = getFirestore();
      let gruppe = [{id: orderId, data: order}];
      if (typeof order.gruppeId === "string" && order.gruppeId) {
        const anzahl = order.gruppeAnzahl;
        if (!Number.isInteger(anzahl) || anzahl < 1 || anzahl > MAX_GRUPPE) return;
        gruppe = await ordersOfGroup(orderId, order);
        // Erst die letzte Bestellung der Gruppe löst den Versand aus
        if (gruppe.length < anzahl) return;
        if (gruppe.length > anzahl) {
          await sendAutoProblemMail(order, "Gutschein nicht automatisch an Jörg",
              "Die Sammelbestellung hat mehr Einträge als angegeben. Bitte die Gutscheine wie bisher von Hand erstellen und „An Jörg senden“.");
          return;
        }
      }
      const refs = gruppe.map((o) => db.collection("voucherOrders").doc(o.id));

      try {
        const seit = Date.now() - 60 * 60 * 1000;
        const zuletzt = await db.collection("voucherOrders").where("autoHandoverAt", ">", seit).count().get();
        if (zuletzt.data().count >= AUTO_HANDOVER_MAX_PRO_STUNDE) {
          await sendAutoProblemMail(order, "Gutschein nicht automatisch an Jörg",
              "In der letzten Stunde sind ungewöhnlich viele Abholungen eingegangen. Zum Schutz vor Missbrauch wurde diese nicht automatisch an Jörg geschickt. Bitte prüfen und bei Bedarf von Hand „An Jörg senden“.");
          return;
        }

        // Genau ein Versand je Bestellung bzw. Gruppe (auch wenn mehrere Auslöser gleichzeitig laufen)
        const bestellungen = await db.runTransaction(async (tx) => {
          const snaps = await tx.getAll(...refs);
          if (snaps.some((s) => !s.exists)) return null;
          const daten = snaps.map((s) => s.data());
          if (daten.some((d) => d.autoHandoverAt || d.handoverSentAt || d.paid !== false || d.status !== "neu" || !isAltdorfPickup(d.zustellung))) return null;
          const now = Date.now();
          refs.forEach((r) => tx.update(r, {autoHandoverAt: now}));
          return daten;
        });
        if (!bestellungen) return;

        const items = await loadPriceItems();
        const checks = bestellungen.map((o) => checkOrderAgainstPrices(o, items));
        const fehler = checks.map((c, i) => (c.ok ? null : (bestellungen[i].empfaenger || "Gutschein " + (i + 1)) + ": " + c.grund)).filter(Boolean);
        if (fehler.length) {
          await sendAutoProblemMail(order, "Gutschein nicht automatisch an Jörg",
              "Die Bestellung passt nicht zur Preisliste, deshalb ging nichts automatisch an Jörg:\n\n" + fehler.join("\n")
              + "\n\nBitte prüfen und den Gutschein wie bisher von Hand erstellen und „An Jörg senden“.");
          return;
        }

        const vouchers = [];
        for (let i = 0; i < refs.length; i++) {
          vouchers.push(await ensureVoucherForOrder(refs[i].id, checks[i], true));
        }
        const attachments = voucherAttachments(vouchers);

        const token = crypto.randomBytes(24).toString("hex");
        const batch = db.batch();
        refs.forEach((r, i) => batch.update(r, {
          handoverTokenHash: hashToken(token),
          handoverSentAt: Date.now(),
          handoverVoucherNumber: vouchers[i].number,
        }));
        await batch.commit();
        const confirmUrl = CONFIRM_PICKUP_URL + "?o=" + encodeURIComponent(refs[0].id) + "&t=" + token;
        const mail = buildPickupHandoverMail(bestellungen[0], vouchers.map((v) => ({
          number: v.number, empfaenger: v.recipient, flugart: v.flightType, flugdauer: v.flugdauer, wert: v.value,
        })), false, confirmUrl);
        await createTransporter().sendMail({
          from: `"Segelflugplatz Altdorf" <${process.env.SMTP_USER}>`,
          to: joergOrTest(bestellungen[0]),
          cc: isTestOrderName(bestellungen[0].name) ? undefined : VEREINS_EMAIL,
          subject: mail.subject,
          html: mail.html,
          attachments,
        });
      } catch (e) {
        console.error("autoPickupHandover Fehler:", e);
        await sendAutoProblemMail(order, "Gutschein nicht automatisch an Jörg",
            "Beim automatischen Versand an Jörg ist ein Fehler aufgetreten (" + (e && e.message ? e.message : e) + "). "
            + "Bitte in intern.html „Übernehmen“ und „An Jörg senden“.");
      }
    },
);

// Mail an den Kunden mit dem Gutschein / den Gutscheinen (Inhalt wie die Vorlage in intern.html)
function buildVoucherCustomerMail(besteller, vouchers) {
  const mehrere = vouchers.length > 1;
  const empfaengerListe = vouchers.map((v) => v.recipient).filter(Boolean);
  const empfaengerText = empfaengerListe.length > 1
    ? empfaengerListe.slice(0, -1).join(", ") + " und " + empfaengerListe[empfaengerListe.length - 1]
    : (empfaengerListe[0] || "");
  const empfH = "<strong>" + escapeHtml(empfaengerText) + "</strong>";
  const zeile = (label, wert, stil) => "<tr><td style=\"padding:8px 12px; color:#666; width:120px;\">" + label
      + ":</td><td style=\"padding:8px 12px; font-weight:bold;" + (stil || "") + "\">" + escapeHtml(wert) + "</td></tr>";
  const details = vouchers.map((v, i) => {
    let rows = zeile("Empfänger", v.recipient) + zeile("Flugart", v.flightType)
        + zeile("Gutscheinwert", v.value + " €", " color:#0ea5e9; font-size:16px;");
    if (v.flugdauer && v.flugdauer !== "pauschal") rows += zeile("Flugdauer", v.flugdauer);
    rows += zeile("Gutschein-Nr.", v.number) + zeile("Gültig bis", v.validUntil);
    return "<div style=\"background:#f4f6f8; border-radius:8px; padding:16px; margin-bottom:" + (i < vouchers.length - 1 ? "12px" : "20px") + ";\">"
        + "<div style=\"font-weight:bold; color:#0f3460; font-size:14px; margin-bottom:10px;\">"
        + (mehrere ? "Gutschein " + (i + 1) + " von " + vouchers.length : "Gutschein-Details") + "</div>"
        + "<table role=\"presentation\" style=\"width:100%; border-collapse:collapse;\">" + rows + "</table></div>";
  }).join("");
  const anrede = besteller ? "Hallo <strong>" + escapeHtml(besteller) + "</strong>," : "Hallo,";
  const html = "<div style=\"font-family:system-ui,sans-serif,Arial; font-size:14px; color:#333; max-width:600px; margin:0 auto;\">"
      + "<div style=\"background:linear-gradient(135deg,#0f3460,#1a4a8a); padding:25px; border-radius:12px 12px 0 0; text-align:center;\">"
      + "<img src=\"" + LOGO_URL + "\" alt=\"Logo\" width=\"50\" height=\"50\" style=\"width:50px; max-width:50px; border-radius:50%; margin:0 auto 10px; display:block;\">"
      + "<div style=\"font-size:22px; color:#fff; font-weight:bold;\">" + (mehrere ? "Deine Flug-Gutscheine" : "Dein Flug-Gutschein") + "</div>"
      + "<div style=\"font-size:13px; color:#a8c8f0; margin-top:5px;\">Segelflugplatz Altdorf-Hagenhausen</div>"
      + "</div>"
      + "<div style=\"background:#fff; padding:25px; border:1px solid #e0e0e0; border-top:none;\">"
      + "<div style=\"font-size:15px; line-height:1.7; margin-bottom:20px;\">"
      + anrede + "<br><br>danke für deine Zahlung! Anbei erhältst du "
      + (mehrere ? "die " + vouchers.length + " bestellten Flug-Gutscheine" : "den bestellten Flug-Gutschein")
      + " für den Segelflugplatz Altdorf-Hagenhausen" + (mehrere ? " (je ein PDF)" : "") + ". "
      + "Wir hoffen, du machst " + empfH + " damit eine große Freude!"
      + "</div>"
      + details
      + "<div style=\"font-size:14px; line-height:1.7; margin-bottom:20px; color:#555;\">"
      + "Damit " + empfH + " abheben " + (empfaengerListe.length > 1 ? "können" : "kann") + ", bitten wir darum, den Wunschtermin vorab telefonisch unter "
      + "<a href=\"tel:+499189310\" style=\"color:#0f3460; font-weight:600;\">09189/310</a> zu vereinbaren "
      + "(am Wochenende ab 9 Uhr erreichbar). Wir fliegen in unserer Saison von April bis Oktober, jeweils an den Wochenenden und Feiertagen."
      + "</div>"
      + "<div style=\"font-size:14px; line-height:1.7; margin-bottom:20px; color:#555;\">"
      + "Wir freuen uns schon darauf, " + empfH + " bei uns begrüßen zu dürfen. "
      + "Und du bist als Zuschauer am Flugplatz natürlich ebenfalls jederzeit herzlich willkommen!"
      + "</div>"
      + "<hr style=\"border:none; border-top:1px solid #eee; margin:20px 0;\">"
      + "<div style=\"font-size:13px; color:#888; line-height:1.6;\">"
      + "Viele Grüße<br><br>"
      + "<strong style=\"color:#333;\">Segelflieger im Post-SV Nürnberg e.V.</strong><br>"
      + "Segelflugplatz Altdorf-Hagenhausen<br>"
      + "Tel: <a href=\"tel:+499189310\" style=\"color:#0f3460;\">09189/310</a> <span style=\"font-size:12px;\">(Wochenende)</span><br>"
      + "E-Mail: <a href=\"mailto:info@segelfliegen-altdorf.de\" style=\"color:#0f3460;\">info@segelfliegen-altdorf.de</a><br>"
      + "Web: <a href=\"https://www.segelfliegenaltdorf.de\" style=\"color:#0f3460;\">www.segelfliegenaltdorf.de</a>"
      + "</div>"
      + "</div>"
      + "<div style=\"background:#0f3460; padding:15px; border-radius:0 0 12px 12px; text-align:center;\">"
      + "<div style=\"color:#fff; font-size:12px; font-weight:bold;\">Segelflieger im Post-SV Nürnberg e.V.</div>"
      + "<div style=\"color:#a8c8f0; font-size:11px; margin-top:4px;\">Segelflugplatz Altdorf-Hagenhausen &middot; segelfliegenaltdorf.de</div>"
      + "</div>"
      + "</div>";
  const subject = mehrere
    ? "Deine " + vouchers.length + " Flug-Gutscheine vom Segelflugplatz Altdorf"
    : "Dein Flug-Gutschein" + (vouchers[0].flightType ? " (" + vouchers[0].flightType + ")" : "") + " für " + vouchers[0].recipient;
  return {subject: sanitizeHeader(subject), html};
}

// Überweisung: "Bezahlt" → Gutschein(e) anlegen, per Mail an den Kunden (Kopie info@), Bestellung abschließen.
// Ergebnis status: "ok" | "already" | "busy" | "pruefung" (passt nicht zur Preisliste → manuell) | "mailFehler"
exports.markTransferPaid = onCall(
    {
      secrets: ["SMTP_USER", "SMTP_PASS"],
      memory: "512MiB",
      timeoutSeconds: 120,
      cors: [
        "https://www.segelfliegenaltdorf.de",
        "https://segelfliegenaltdorf.de",
      ],
    },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Nicht eingeloggt.");
      }
      const userEmail = request.auth.token.email;
      if (userEmail !== VEREINS_EMAIL && userEmail !== "bestellung@segelfliegen-altdorf.de") {
        throw new HttpsError("permission-denied", "Keine Berechtigung.");
      }
      const {orderId, notify} = request.data || {};
      if (!isValidDocId(orderId)) {
        throw new HttpsError("invalid-argument", "Ungültige Bestell-ID.");
      }
      const via = userEmail === VEREINS_EMAIL ? "admin" : "bestellungen";
      const db = getFirestore();
      const snap = await db.collection("voucherOrders").doc(orderId).get();
      if (!snap.exists) throw new HttpsError("not-found", "Bestellung nicht gefunden.");
      const order = snap.data();
      if (isPickupOrder(order.zustellung)) {
        throw new HttpsError("failed-precondition", "Abholung: bitte über „Bezahlt“ für Abholungen.");
      }
      if (!isValidEmail(order.email || "")) {
        return {status: "pruefung", grund: "Die E-Mail-Adresse der Bestellung ist ungültig."};
      }
      const gruppe = await ordersOfGroup(orderId, order);
      if (gruppe.length > MAX_GRUPPE) {
        return {status: "pruefung", grund: "Die Sammelbestellung hat zu viele Einträge."};
      }
      const offen = gruppe.filter((o) => o.data.status !== "abgeschlossen");
      if (!offen.length) return {status: "already"};

      const items = await loadPriceItems();
      const checks = offen.map((o) => checkOrderAgainstPrices(o.data, items));
      const fehler = checks.map((c, i) => (c.ok ? null : (offen[i].data.empfaenger || "Gutschein " + (i + 1)) + ": " + c.grund)).filter(Boolean);
      if (fehler.length) return {status: "pruefung", grund: fehler.join("\n")};

      // Bezahlt verbuchen und den Versand für sich beanspruchen (Doppelklick, zweites Fenster)
      const refs = offen.map((o) => db.collection("voucherOrders").doc(o.id));
      const anspruch = await db.runTransaction(async (tx) => {
        const snaps = await tx.getAll(...refs);
        if (snaps.some((s) => !s.exists)) return "fehlt";
        const daten = snaps.map((s) => s.data());
        if (daten.every((d) => d.status === "abgeschlossen")) return "already";
        const now = Date.now();
        if (daten.some((d) => d.voucherMailClaimAt && now - d.voucherMailClaimAt < 5 * 60 * 1000)) return "busy";
        refs.forEach((r, i) => tx.update(r, {
          paid: true,
          paidAt: daten[i].paidAt || now,
          paidVia: daten[i].paidVia || via,
          voucherMailClaimAt: now,
        }));
        return "ok";
      });
      if (anspruch === "fehlt") throw new HttpsError("not-found", "Bestellung nicht gefunden.");
      if (anspruch !== "ok") return {status: anspruch};

      const vouchers = [];
      let attachments;
      try {
        for (let i = 0; i < refs.length; i++) {
          vouchers.push(await ensureVoucherForOrder(refs[i].id, checks[i], false));
        }
        attachments = voucherAttachments(vouchers);
      } catch (e) {
        console.error("markTransferPaid: Gutschein/PDF fehlgeschlagen:", e);
        await Promise.all(refs.map((r) => r.update({voucherMailClaimAt: null}))).catch(() => {});
        return {status: "mailFehler", paid: true, voucherNumbers: vouchers.map((v) => v.number),
          grund: "Gutschein konnte nicht erstellt werden (" + (e && e.message ? e.message : e) + ")."};
      }

      const mail = buildVoucherCustomerMail(String(order.name || "").trim(), vouchers);
      try {
        await createTransporter().sendMail({
          from: `"Segelflugplatz Altdorf" <${process.env.SMTP_USER}>`,
          to: order.email,
          bcc: VEREINS_EMAIL,
          subject: mail.subject,
          html: mail.html,
          attachments,
        });
      } catch (e) {
        console.error("markTransferPaid: Mail an Kunden fehlgeschlagen:", e);
        await Promise.all(refs.map((r) => r.update({voucherMailClaimAt: null}))).catch(() => {});
        return {status: "mailFehler", paid: true, voucherNumbers: vouchers.map((v) => v.number),
          grund: "Die Mail an " + order.email + " konnte nicht gesendet werden."};
      }

      const now = Date.now();
      await Promise.all(refs.map((r) => r.update({
        status: "abgeschlossen",
        completedAt: now,
        voucherMailedAt: now,
        voucherMailedTo: order.email,
      })));

      // Info an Verein + Dan (nur von /bestellungen/ aus — in intern.html klickt der Admin selbst)
      if (notify) {
        try {
          const subject = "Gutschein-Bestellung bezahlt und verschickt: " + sanitizeHeader(order.name || "");
          let detailsHtml = "";
          let i = 0;
          [
            {label: "Gutscheine", value: vouchers.map((v) => v.number + " · " + v.recipient + " · " + v.flightType).join("\n"), style: "white-space: pre-line;"},
            {label: "Gesamt", value: summeEuro(vouchers.map((v) => v.value)) + " €", style: "font-weight: bold; color: #0ea5e9;"},
            {label: "Verschickt an", value: order.email},
            {label: "Status", value: "BEZAHLT & VERSCHICKT", style: "font-weight: bold; color: #2e7d32;"},
          ].forEach((row) => {
            detailsHtml += buildDetailRow(row.label, row.value, i++, row.style);
          });
          await createTransporter().sendMail({
            from: `"Segelflugplatz Altdorf" <${process.env.SMTP_USER}>`,
            to: VEREINS_EMAIL,
            cc: isTestOrderName(order.name) ? undefined : "dan@segelfliegen-altdorf.de",
            subject,
            html: buildNotificationHtml(subject, order.name || "", order.email || "", order.telefon || "",
                "Die Zahlung ist eingegangen. Der Gutschein wurde automatisch erstellt und an den Besteller geschickt, die Bestellung ist abgeschlossen. Nichts mehr zu tun.",
                detailsHtml, ""),
          });
        } catch (e) {
          console.error("markTransferPaid: Info-Mail fehlgeschlagen:", e);
        }
      }
      return {status: "ok", voucherNumbers: vouchers.map((v) => v.number), to: order.email};
    },
);

// ========== uploadImage (onCall — Bild auf GitHub hochladen) ==========

const GH_OWNER = "profex1337";
const GH_REPO = "segelfliegen";
const GH_BRANCH = "main";

exports.uploadImage = onCall(
    {
      secrets: ["GH_PAT"],
      cors: [
        "https://www.segelfliegenaltdorf.de",
        "https://segelfliegenaltdorf.de",
      ],
    },
    async (request) => {
      // Nur Admin darf Bilder hochladen
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Nicht eingeloggt.");
      }
      if (request.auth.token.email !== VEREINS_EMAIL) {
        throw new HttpsError("permission-denied", "Nur Admin darf Bilder hochladen.");
      }

      const {base64, filename} = request.data;
      if (!base64 || !filename) {
        throw new HttpsError("invalid-argument", "base64 und filename sind Pflichtfelder.");
      }

      // Nur erlaubte Dateinamen (news_*.webp oder aircraft_*.webp)
      if (!/^(?:news|aircraft)_[\d_]+\.webp$/.test(filename)) {
        throw new HttpsError("invalid-argument", "Ungültiger Dateiname.");
      }

      const token = process.env.GH_PAT;
      const path = `images/${filename}`;
      const apiUrl = `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${path}`;
      const headers = {
        "Authorization": `Bearer ${token}`,
        "Accept": "application/vnd.github+json",
        "Content-Type": "application/json",
      };

      try {
        // Prüfen ob Datei existiert (SHA für Update)
        let sha = null;
        const checkResp = await fetch(apiUrl, {headers});
        if (checkResp.ok) {
          const checkData = await checkResp.json();
          sha = checkData.sha;
        }

        const body = {message: `Bild: ${filename}`, content: base64, branch: GH_BRANCH};
        if (sha) body.sha = sha;

        const resp = await fetch(apiUrl, {
          method: "PUT",
          headers,
          body: JSON.stringify(body),
        });

        if (!resp.ok) {
          const err = await resp.json();
          throw new Error(err.message || "GitHub Upload fehlgeschlagen");
        }

        const url = `https://raw.githubusercontent.com/${GH_OWNER}/${GH_REPO}/${GH_BRANCH}/${path}`;
        return {success: true, url};
      } catch (error) {
        if (error instanceof HttpsError) throw error;
        console.error("uploadImage Fehler:", error);
        throw new HttpsError("internal", "Bild-Upload fehlgeschlagen: " + error.message);
      }
    },
);

// ========== deleteImage (onCall — Bild aus GitHub löschen) ==========

exports.deleteImage = onCall(
    {
      secrets: ["GH_PAT"],
      cors: [
        "https://www.segelfliegenaltdorf.de",
        "https://segelfliegenaltdorf.de",
      ],
    },
    async (request) => {
      // Nur Admin darf Bilder löschen
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Nicht eingeloggt.");
      }
      if (request.auth.token.email !== VEREINS_EMAIL) {
        throw new HttpsError("permission-denied", "Nur Admin darf Bilder löschen.");
      }

      const {imageUrl} = request.data;
      if (!imageUrl) return {success: true, skipped: true};

      // Nur GitHub-Raw-URLs mit erlaubtem Pattern.
      // [^/?#]+ verbietet '/', '?' und '#' im Dateinamen und verhindert damit
      // Path-Traversal (z. B. images/news_x/../../CNAME).
      const match = imageUrl.match(
          /raw\.githubusercontent\.com\/profex1337\/segelfliegen\/main\/(images\/(?:news|aircraft)_[^/?#]+)/,
      );
      if (!match) return {success: true, skipped: true};

      const path = match[1];
      const token = process.env.GH_PAT;
      const apiUrl = `https://api.github.com/repos/${GH_OWNER}/${GH_REPO}/contents/${path}`;
      const headers = {
        "Authorization": `Bearer ${token}`,
        "Accept": "application/vnd.github+json",
        "Content-Type": "application/json",
      };

      try {
        const checkResp = await fetch(apiUrl, {headers});
        if (!checkResp.ok) return {success: true, skipped: true}; // Datei existiert nicht
        const {sha} = await checkResp.json();

        await fetch(apiUrl, {
          method: "DELETE",
          headers,
          body: JSON.stringify({message: `Bild entfernt: ${path}`, sha, branch: GH_BRANCH}),
        });

        return {success: true};
      } catch (error) {
        console.error("deleteImage Fehler:", error);
        // Löschfehler nicht propagieren — soll restlichen Ablauf nicht blockieren
        return {success: false, error: error.message};
      }
    },
);

// ========== Google Reviews (Places API → Firestore Cache) ==========

const PLACE_ID = "ChIJy0SiW22fDEERyio73FxdAI0";
const REVIEWS_CACHE_DOC = "reviewsCache/latest";
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 Stunden

async function fetchAndCacheReviews() {
  const apiKey = process.env.GOOGLE_PLACES_KEY;
  if (!apiKey) {
    console.error("GOOGLE_PLACES_KEY Secret nicht gesetzt.");
    return null;
  }

  try {
    const url = "https://places.googleapis.com/v1/places/" + PLACE_ID
        + "?fields=rating,userRatingCount,reviews&languageCode=de";

    const response = await fetch(url, {
      headers: {
        "X-Goog-Api-Key": apiKey,
        "Content-Type": "application/json",
      },
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error("Places API Fehler:", response.status, errText);
      return null;
    }

    const data = await response.json();
    const reviews = (data.reviews || []).map((r) => ({
      name: (r.authorAttribution && r.authorAttribution.displayName) || "Anonym",
      rating: r.rating || 5,
      text: (r.originalText && r.originalText.text) || (r.text && r.text.text) || "",
      date: r.relativePublishTimeDescription || "",
      publishTime: r.publishTime || "",
    }));

    const cacheData = {
      rating: data.rating || 0,
      totalReviews: data.userRatingCount || 0,
      reviews: reviews,
      updatedAt: Date.now(),
    };

    await getFirestore().doc(REVIEWS_CACHE_DOC).set(cacheData);
    console.log("Reviews gecached:", reviews.length, "Bewertungen");
    return cacheData;
  } catch (error) {
    console.error("fetchAndCacheReviews Fehler:", error);
    return null;
  }
}

// Öffentlicher Endpoint: Reviews aus Cache liefern, bei Bedarf neu holen
exports.getGoogleReviews = onRequest(
    {
      secrets: ["GOOGLE_PLACES_KEY"],
      invoker: "public",
      cors: false,
    },
    async (req, res) => {
      // CORS
      if (!setCorsHeaders(req, res)) {
        if (req.method === "OPTIONS") {
          res.status(204).send("");
          return;
        }
        res.status(403).json({error: "Origin nicht erlaubt"});
        return;
      }
      if (req.method === "OPTIONS") {
        res.status(204).send("");
        return;
      }

      try {
        // Cache prüfen
        const cacheDoc = await getFirestore().doc(REVIEWS_CACHE_DOC).get();
        if (cacheDoc.exists) {
          const cached = cacheDoc.data();
          const age = Date.now() - (cached.updatedAt || 0);
          if (age < CACHE_MAX_AGE_MS) {
            res.status(200).json(cached);
            return;
          }
        }

        // Cache abgelaufen oder nicht vorhanden → neu holen
        const fresh = await fetchAndCacheReviews();
        if (fresh) {
          res.status(200).json(fresh);
        } else if (cacheDoc.exists) {
          // API-Fehler → alten Cache liefern
          res.status(200).json(cacheDoc.data());
        } else {
          res.status(500).json({error: "Keine Reviews verfügbar."});
        }
      } catch (error) {
        console.error("getGoogleReviews Fehler:", error);
        res.status(500).json({error: "Interner Fehler."});
      }
    },
);

// Kein Scheduled Job nötig — getGoogleReviews aktualisiert den Cache bei Ablauf (24h) automatisch

// ========== KI-Grußtext-Generator (Claude) ==========

const SCHREIBSTIL_WHITELIST = new Set([
  "",
  "herzlich und warmherzig",
  "lustig und humorvoll",
  "förmlich und elegant",
  "als gereimtes Gedicht",
  "mit bayerischem Dialekt/Slang",
  "mit fränkischem Dialekt",
  "episch und dramatisch, wie ein Filmtrailer",
  "kurz und knackig, maximal 2-3 Sätze",
]);

exports.generateGreetingText = onCall(
    {
      secrets: ["ANTHROPIC_API_KEY"],
      cors: [
        "https://www.segelfliegenaltdorf.de",
        "https://segelfliegenaltdorf.de",
      ],
    },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Nicht eingeloggt.");
      }

      const data = request.data || {};
      const empfaenger = limitLength(String(data.empfaenger || "").trim(), 200);
      const flugart = limitLength(String(data.flugart || "").trim(), 100);
      const anlassRaw = limitLength(String(data.anlass || "").trim(), 200);
      const schreibstilRaw = String(data.schreibstil || "").trim();
      const besteller = limitLength(String(data.besteller || "").trim(), 200);

      if (!empfaenger || !flugart) {
        throw new HttpsError("invalid-argument", "empfaenger und flugart sind Pflichtfelder.");
      }

      const schreibstil = SCHREIBSTIL_WHITELIST.has(schreibstilRaw) ? schreibstilRaw : "";
      const anlass = anlassRaw || "ohne bestimmten Anlass";

      const stilAnweisung = schreibstil ?
        "Schreibe den Text im folgenden Stil: " + schreibstil + ". " +
          (schreibstil.includes("Dialekt") ?
            "Schreibe den gesamten Text durchgehend in dieser Mundart, so wie man dort wirklich spricht, nicht auf Hochdeutsch. " +
            (schreibstil.includes("fränkisch") ?
              "Typisch Fränkisch (Mittelfranken, Raum Nürnberg): weiche Konsonanten (\"Bladz\", \"druggn\", \"Dooch\"), " +
              "\"a weng\", \"fei\", \"gell\", \"des is\", \"mir\" statt \"wir\", \"edz\", \"ka\" statt \"kein\". " :
              "") :
            "") :
        "Schreibe 3-5 begeisternde Sätze. Verwende gerne Metaphern rund ums Fliegen, Freiheit und Abenteuer. ";

      const prompt = "Erstelle einen kreativen Gutscheintext für einen Flug-Gutschein mit folgenden Daten:\n" +
        "- Name des Beschenkten: " + empfaenger + "\n" +
        "- Flugart: " + flugart + "\n" +
        "- Anlass: " + anlass + "\n" +
        (besteller ? "- Geschenk von: " + besteller + "\n" : "") +
        "\nDer Gutschein ist vom Segelflugplatz Altdorf-Hagenhausen (Segelfliegen). " +
        stilAnweisung +
        "Gehe auf den Anlass und den Namen ein. " +
        "Beginne mit einer persönlichen Anrede (z.B. \"Lieber Hans,\"). " +
        (besteller ? "Ende mit einer persönlichen Grußformel vom Schenkenden (z.B. \"Dein " + besteller + "\"). " : "") +
        "Schreibe NUR den Grußtext, keine Überschrift. " +
        "Verwende KEINE Emojis, keine Gedankenstriche (– oder —) und keine Sonderzeichen außerhalb üblicher Satzzeichen. " +
        "WICHTIG: Der Text darf MAXIMAL 600 Zeichen und MAXIMAL 8 Zeilen haben. Halte dich strikt an dieses Limit! Verwende Zeilenumbrüche sparsam. Sprache: Deutsch.";

      try {
        // Lazy laden: hält den Kaltstart der übrigen Functions schlank
        const Anthropic = require("@anthropic-ai/sdk").default;
        const client = new Anthropic({apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1});
        const response = await client.beta.messages.create({
          model: "claude-opus-5-5",
          max_tokens: 2000,
          output_config: {effort: "low"},
          // Lehnt das Modell ab, übernimmt serverseitig automatisch ein anderes
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          messages: [{role: "user", content: prompt}],
        });

        if (response.stop_reason === "refusal") {
          console.error("Claude hat abgelehnt:", response.stop_details);
          throw new HttpsError("internal", "Kein Text generiert.");
        }

        let text = response.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("");

        if (!text) {
          throw new HttpsError("internal", "Kein Text generiert.");
        }

        text = text.trim();
        const lines = text.split("\n");
        if (lines.length > 10) text = lines.slice(0, 10).join("\n");
        if (text.length > 800) text = text.substring(0, 800);

        return {text: text};
      } catch (e) {
        if (e instanceof HttpsError) throw e;
        if (e && e.status === 429) {
          throw new HttpsError("resource-exhausted", "Zu viele Anfragen. Bitte einen Moment warten.");
        }
        console.error("generateGreetingText Fehler:", e);
        throw new HttpsError("internal", "Textgenerierung fehlgeschlagen.");
      }
    },
);
