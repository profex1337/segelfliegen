// Gemeinsame Zeichenlogik für den Gutschein.
// intern.html zeichnet damit das echte PDF (jsPDF), mitfliegen.html die Live-Vorschau (Canvas über GutscheinCanvasDoc).
// Beide nutzen dieselbe Funktion drawGutschein(), damit Vorschau und PDF nie auseinanderlaufen.
// Klassisches Script (kein Modul), stellt window.Gutschein bereit.
(function () {
    'use strict';

    // Gutschein-Bilder: Mapping Flugart → Bilddatei
    // Fallback: Gutschein.jpg für Flugarten ohne eigenes Bild
    const IMAGE_MAP = {
        'Motorsegler': 'images/Gutschein_Motorflug.jpg',
        'Segelflug (Windenstart)': 'images/Gutschein_Segelflug.jpg',
        'Segelflug (F-Schlepp)': 'images/Gutschein_Flugzeugschlepp.jpg',
        'Kunstflug': 'images/Gutschein_Kunstflug.jpg',
        'Segelkunstflug': 'images/Gutschein_Kunstflug.jpg',
        '_default': 'images/Gutschein.jpg'
    };

    // "Fliegt aus dem Rahmen": Bildteile (Flügelspitze, Rumpf, Rauchspuren), die über den Rahmen ragen.
    // Unveränderte Pixel aus dem jeweiligen Aquarell, nur freigestellt; Lage auf der A4-Seite in mm.
    // Wird ein Aquarell ersetzt, müssen die Freisteller neu erzeugt werden (vorlagen/gutschein-freisteller/make.py).
    const FREISTELLER = {
        'images/Gutschein_Kunstflug.jpg': [
            { src: 'images/Gutschein_Kunstflug_Freisteller_1.png', x: -1.550, y: 89.209, w: 13.670, h: 40.657 },
            { src: 'images/Gutschein_Kunstflug_Freisteller_2.png', x: -1.550, y: 161.684, w: 13.670, h: 18.266 },
            { src: 'images/Gutschein_Kunstflug_Freisteller_3.png', x: 0.218, y: 172.054, w: 11.902, h: 31.818 },
            { src: 'images/Gutschein_Kunstflug_Freisteller_4.png', x: 40.403, y: 197.980, w: 6.364, h: 12.020 }
        ],
        'images/Gutschein_Motorflug.jpg': [
            { src: 'images/Gutschein_Motorflug_Freisteller_1.png', x: -1.505, y: 96.715, w: 13.514, h: 9.871 }
        ],
        'images/Gutschein_Segelflug.jpg': [
            { src: 'images/Gutschein_Segelflug_Freisteller_1.png', x: 0.114, y: 124.515, w: 11.717, h: 4.126 }
        ]
        // Gutschein_Flugzeugschlepp.jpg: nichts reicht über den Rahmen
    };
    // Gutschein.jpg ist dasselbe Aquarell wie Gutschein_Motorflug.jpg
    FREISTELLER['images/Gutschein.jpg'] = FREISTELLER['images/Gutschein_Motorflug.jpg'];

    // Weißverlauf am rechten Rand des Aquarells (1024 × 1 px, weiß mit Transparenz-Rampe als sanfte S-Kurve).
    // Eine einzige Bildschicht statt vieler halbtransparenter Streifen, die sichtbare Längsstreifen erzeugt haben.
    const VERLAUF = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAABAAAAAABCAYAAABADtw1AAAAbElEQVR42tWXwREAIQgDL/0XjQ34OEcSF14CC3k5GlXVFwwBdsnAqoERpHdSv2XdNRdDyl+wf3tO7naGqLE7T9JJzHWyyV0kLXp/qlaCpdxZqs6UtyHJEf4MxNzJpGodLMl/dHoqp+cjetvjWOVBA/7GeXgnAAAAAElFTkSuQmCC';

    // Bilddatei zur Flugart (exakter Name, sonst Teilstring, sonst Standardbild)
    function imageFor(flightType) {
        const ftLower = (flightType || '').toLowerCase();
        return IMAGE_MAP[flightType]
            || Object.keys(IMAGE_MAP).filter(function (k) { return k !== '_default' && ftLower.indexOf(k.toLowerCase()) !== -1; }).map(function (k) { return IMAGE_MAP[k]; })[0]
            || IMAGE_MAP['_default'];
    }

    // Emoji durch PDF-kompatible Zeichen ersetzen (Helvetica hat keine Emoji-Glyphen)
    function replaceEmoji(text) {
        var map = [
            [/[❤❥❣]️?/g, '<3'],
            [/[\u{1F495}\u{1F496}\u{1F497}\u{1F498}\u{1F49B}\u{1F49A}\u{1F499}\u{1F49C}\u{1F49D}\u{1F49E}\u{1F49F}\u{1F5A4}\u{1F90D}\u{1F90E}\u{1F9E1}]/gu, '<3'],
            [/[\u{1F60A}\u{1F600}\u{1F603}\u{1F604}\u{1F601}\u{1F642}\u{1F970}]/gu, ':)'],
            [/[\u{1F602}\u{1F606}\u{1F923}]/gu, ':D'], [/\u{1F609}/gu, ';)'],
            [/[\u{1F389}\u{1F38A}\u{1F388}\u{1F381}\u{1F382}\u{1F37E}\u{1F942}\u{1F973}]/gu, '*'],
            [/\u{2B50}️?/gu, '*'], [/\u{1F31F}/gu, '*'], [/✨/g, '*'], [/\u{1F4AA}/gu, '!'],
            [/\u{1F44D}️?/gu, '(Y)'], [/\u{1F44B}️?/gu, ''],
            [/\u{1F60D}/gu, '<3'], [/\u{1F618}/gu, '<3'],
            [/[✈\u{1F6E9}\u{1F680}]️?/gu, '~'],
            [/\u{2600}️?/gu, '*'], [/\u{1F308}/gu, ''],
        ];
        for (var i = 0; i < map.length; i++) {
            text = text.replace(map[i][0], map[i][1]);
        }
        // Alle verbleibenden Emojis/Piktogramme entfernen, Helvetica (WinAnsi) kann nur Latin-1.
        // Extended_Pictographic erfasst auch BMP-Emojis (z.B. Sterne, Haken, Pfeile);
        // © ® ™ sind darstellbar und bleiben erhalten. Dazu: Zero-Width-Joiner,
        // Variation Selectors, Keycap-Zeichen und der gesamte SMP-Emoji-Bereich.
        text = text.replace(/(?![©®™])\p{Extended_Pictographic}|[\u{1F000}-\u{1FFFF}]|[‍︎️⃣]/gu, '');
        // Lücken aufräumen: Mehrfach-Leerzeichen zusammenziehen, Zeilenenden trimmen
        text = text.replace(/ {2,}/g, ' ').replace(/[ \t]+(?=\n|$)/g, '');
        return text;
    }

    // Bild zeichnen: im PDF als Daten-URL (gleiche Argumente wie bisher), im Canvas als geladenes Bild
    function addImg(doc, asset, format, x, y, w, h, alias, compression) {
        if (doc.isCanvas) { doc.drawImageElement(asset.img, x, y, w, h); return; }
        var args = [asset.data, format, x, y, w, h];
        if (alias !== undefined) args.push(alias);
        if (compression !== undefined) args.push(compression);
        doc.addImage.apply(doc, args);
    }

    // Zeichnet einen Gutschein auf die aktuelle Seite von doc (jsPDF oder GutscheinCanvasDoc).
    // d: { recipient, flightType, greeting, voucherNr, voucherValue, validUntil, showValue, flugdauer }
    //    recipient und greeting roh, Emojis ersetzt diese Funktion selbst
    // a: { bg: {data|img, w, h} | null, bgSrc, freisteller: { src: {data|img} }, logo, watermark: {data|img, w, h}, verlauf }
    // Ergebnis: { ok: true } oder { ok: false, reason: 'zu-lang' } (Grußtext passt auch bei 7 pt nicht)
    function drawGutschein(doc, d, a) {
        const recipient = replaceEmoji(d.recipient || '');
        const flightType = d.flightType;
        const greeting = d.greeting || '';
        const voucherNr = d.voucherNr;
        const voucherValue = d.voucherValue;
        const validUntil = d.validUntil;

        const w = doc.internal.pageSize.getWidth();
        const h = doc.internal.pageSize.getHeight();
        const margin = 8;

        doc.setFillColor(255, 255, 255);
        doc.rect(0, 0, w, h, 'F');

        const imgAreaW = w * 0.38;
        const bgSrc = a.bgSrc;
        const bgData = a.bg;
        const rahmenLw = 0.5;
        const rahmenInnen = margin + rahmenLw / 2;
        if (bgData) {
            // Aquarell nur innerhalb des Rahmens, außen bleibt ein weißer Rand
            doc.saveGraphicsState();
            try {
                doc.rect(rahmenInnen, rahmenInnen, w - rahmenInnen * 2, h - rahmenInnen * 2, null);
                doc.clip();
                doc.discardPath();

                const aspectRatio = bgData.w / bgData.h;
                let drawW = h * aspectRatio;
                let drawH = h;
                if (drawW < imgAreaW) {
                    drawW = imgAreaW;
                    drawH = imgAreaW / aspectRatio;
                }
                const offsetX = (imgAreaW - drawW) / 2;
                const offsetY = (h - drawH) / 2;
                addImg(doc, bgData, 'JPEG', offsetX, offsetY, drawW, drawH);

                // Langer, weicher Auslauf bis kurz vor den Text, aber nie über den Bildrand hinaus
                // (hochkante Aquarelle enden schon bei ca. 113 bis 116 mm, sonst entstünde dort eine harte Kante)
                const fadeStart = imgAreaW - 60;
                const fadeEnd = Math.min(imgAreaW + 37, offsetX + drawW);
                addImg(doc, a.verlauf, 'PNG', fadeStart, 0, fadeEnd - fadeStart, h, 'gutscheinVerlauf');
                doc.setFillColor(255, 255, 255);
                doc.rect(fadeEnd, 0, w - fadeEnd, h, 'F');
            } catch (e) {}
            doc.restoreGraphicsState();
        }

        // Schlanker Doppelrahmen: 0,5 mm Navy, feine Haarlinie 1,8 mm weiter innen
        doc.setDrawColor(15, 52, 96);
        doc.setLineWidth(rahmenLw);
        doc.rect(margin, margin, w - margin * 2, h - margin * 2);
        doc.setLineWidth(0.18);
        doc.rect(margin + 1.8, margin + 1.8, w - (margin + 1.8) * 2, h - (margin + 1.8) * 2);

        // Was im Aquarell über den Rahmen ragt, obenauf legen
        if (bgData) {
            (FREISTELLER[bgSrc] || []).forEach(function (p) {
                const fp = a.freisteller && a.freisteller[p.src];
                if (!fp) return;
                try {
                    addImg(doc, fp, 'PNG', p.x, p.y, p.w, p.h, p.src, 'FAST');
                } catch (e) {}
            });
        }

        const textCenterX = imgAreaW + (w - imgAreaW) / 2;
        const textLeft = imgAreaW + 15;
        const textRight = w - margin - 10;
        const textWidth = textRight - textLeft;

        if (a.logo) {
            try {
                addImg(doc, a.logo, 'PNG', textCenterX - 10, 16, 20, 20);
            } catch (e) {}
        }

        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.5);
        doc.setTextColor(120, 120, 120);
        doc.text('SEGELFLIEGER IM POST-SV NÜRNBERG E.V.', textCenterX, 42, { align: 'center' });

        doc.setDrawColor(14, 165, 233);
        doc.setLineWidth(0.6);
        doc.line(textCenterX - 30, 46, textCenterX + 30, 46);

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(36);
        doc.setTextColor(15, 52, 96);
        doc.text('G U T S C H E I N', textCenterX, 60, { align: 'center' });

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(11);
        doc.setTextColor(14, 165, 233);
        doc.text(flightType, textCenterX, 71, { align: 'center' });

        var hasWert = false;
        var flugdauer = d.flugdauer;
        // Kunstflug ist pauschal: keine Flugdauer (die Preisbeschreibung "mit F-Schlepp pauschal" ist keine Dauer)
        var hasFlugdauer = flugdauer && flugdauer !== 'pauschal' && !/kunstflug/i.test(flightType);
        if (voucherValue && d.showValue) {
            hasWert = true;
            doc.setFont('helvetica', 'bold');
            doc.setFontSize(18);
            doc.setTextColor(15, 52, 96);
            doc.text('Wert: ' + voucherValue + ' €', textCenterX, 82, { align: 'center' });
            if (hasFlugdauer) {
                doc.setFont('helvetica', 'normal');
                doc.setFontSize(8);
                doc.setTextColor(140, 140, 140);
                doc.text('Flugdauer: ' + flugdauer, textCenterX, 87, { align: 'center' });
            }
        } else if (hasFlugdauer) {
            hasWert = true;
            doc.setFont('helvetica', 'bold');
            doc.setFontSize(14);
            doc.setTextColor(15, 52, 96);
            doc.text('Flugdauer: ' + flugdauer, textCenterX, 82, { align: 'center' });
        }

        const lineY = hasWert ? 91 : 77;
        doc.setDrawColor(220, 220, 220);
        doc.setLineWidth(0.3);
        doc.line(textCenterX - 25, lineY, textCenterX + 25, lineY);

        doc.setFont('helvetica', 'normal');
        doc.setFontSize(10);
        doc.setTextColor(160, 160, 160);
        doc.text('für', textCenterX, lineY + 10, { align: 'center' });

        doc.setFont('helvetica', 'bold');
        doc.setFontSize(24);
        doc.setTextColor(15, 52, 96);
        doc.text(recipient, textCenterX, lineY + 21, { align: 'center' });

        let nextY = lineY + 32;
        if (greeting) {
            doc.setFont('helvetica', 'italic');
            doc.setTextColor(100, 100, 100);
            var greetingText = '„' + replaceEmoji(greeting) + '“';
            // Langer Grußtext: erst Leerzeilen halbieren, dann Schrift schrittweise verkleinern,
            // bis er vollständig über NR./GÜLTIG BIS passt, nie stillschweigend abschneiden
            var greetingBottom = h - 42 - 8;
            var stufen = [[10, 1], [10, 0.5], [9.5, 0.5], [9, 0.5], [8.5, 0.5], [8, 0.5], [7.5, 0.5], [7, 0.5]];
            var satz = null;
            for (var s = 0; s < stufen.length && !satz; s++) {
                var fs = stufen[s][0], leerzeile = stufen[s][1];
                doc.setFontSize(fs);
                var lh = fs * 25.4 / 72 * doc.getLineHeightFactor();
                var lines = doc.splitTextToSize(greetingText, textWidth - 10);
                var y = nextY, pos = [];
                lines.forEach(function (line) {
                    if (!line.trim()) { y += lh * leerzeile; return; }
                    pos.push([line, y]);
                    y += lh;
                });
                if (pos[pos.length - 1][1] <= greetingBottom) satz = { pos: pos, zeilen: lines.length, verkleinert: s > 0 };
            }
            if (!satz) return { ok: false, reason: 'zu-lang' };
            satz.pos.forEach(function (p) { doc.text(p[0], textCenterX, p[1], { align: 'center' }); });
            nextY = satz.verkleinert ? h - 42 : nextY + satz.zeilen * 5 + 14;
        }

        nextY = Math.max(nextY, lineY + 50);
        nextY = Math.min(nextY, h - 42);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(8);
        doc.setTextColor(140, 140, 140);
        const infoLeft = textCenterX - 40;
        const infoRight = textCenterX + 40;

        if (voucherNr) {
            doc.text('NR.', infoLeft, nextY, { align: 'left' });
            doc.setFont('helvetica', 'bold');
            doc.setTextColor(60, 60, 60);
            doc.text(voucherNr, infoRight, nextY, { align: 'right' });
            nextY += 6;
        }
        if (validUntil) {
            doc.setFont('helvetica', 'normal');
            doc.setTextColor(140, 140, 140);
            doc.text('GÜLTIG BIS', infoLeft, nextY, { align: 'left' });
            doc.setFont('helvetica', 'bold');
            doc.setTextColor(60, 60, 60);
            doc.text(validUntil, infoRight, nextY, { align: 'right' });
        }

        const wm = a.watermark;
        if (wm && wm.w && wm.h) {
            try {
                const wmMaxH = 60;
                const wmAspect = wm.w / wm.h;
                const wmH = wmMaxH;
                const wmW = wmH * wmAspect;
                const wmX = textRight - wmW;
                const wmY = h - margin - wmH - 15;
                doc.setGState(new doc.GState({ opacity: 0.12 }));
                addImg(doc, wm, 'JPEG', wmX, wmY, wmW, wmH);
                doc.setGState(new doc.GState({ opacity: 1 }));
            } catch (e) {}
        }

        doc.setDrawColor(15, 52, 96);
        doc.setLineWidth(0.2);
        doc.line(textLeft, h - 26, textRight, h - 26);

        doc.setFont('helvetica', 'normal');
        doc.setFontSize(6.5);
        doc.setTextColor(140, 140, 140);
        doc.text('Segelflugplatz Altdorf-Hagenhausen  ·  Hagenhausener Str. in 92348 Stöckelsberg (Beschilderung folgen)', textCenterX, h - 21, { align: 'center' });
        doc.text('+49 9189 310  ·  www.segelfliegenaltdorf.de  ·  info@segelfliegen-altdorf.de', textCenterX, h - 17, { align: 'center' });

        doc.setFontSize(5.5);
        doc.setTextColor(160, 160, 160);
        doc.text('Wir fliegen zwischen April und Oktober an Wochenenden und Feiertagen. Deinen Wunschtermin bitte am Wochenende ab 9 Uhr unter 09189/310 vereinbaren.', textCenterX, h - 13, { align: 'center' });

        return { ok: true };
    }

    // ---------- Canvas-Ausgabe für die Live-Vorschau ----------
    // Bildet die von drawGutschein() genutzten jsPDF-Befehle auf ein Canvas ab (Einheit mm, A4 quer).
    // Zeilenumbrüche rechnet ein unsichtbares jsPDF-Dokument, damit sie exakt wie im PDF fallen.
    const PAGE_W = 841.89 * 25.4 / 72;   // jsPDF A4 quer in mm
    const PAGE_H = 595.28 * 25.4 / 72;

    let measureDoc = null;
    function GutscheinCanvasDoc(canvas, pxPerMm) {
        this.isCanvas = true;
        this.canvas = canvas;
        canvas.width = Math.round(PAGE_W * pxPerMm);
        canvas.height = Math.round(PAGE_H * pxPerMm);
        this.ctx = canvas.getContext('2d');
        this.ctx.setTransform(canvas.width / PAGE_W, 0, 0, canvas.height / PAGE_H, 0, 0);
        this.ctx.lineJoin = 'miter';
        this.internal = { pageSize: { getWidth: function () { return PAGE_W; }, getHeight: function () { return PAGE_H; } } };
        this.fill = 'rgb(0,0,0)'; this.stroke = 'rgb(0,0,0)'; this.color = 'rgb(0,0,0)';
        this.lw = 0.2; this.fontStyle = 'normal'; this.fontSize = 16;
        if (!measureDoc) measureDoc = new window.jspdf.jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
        this.measure = measureDoc;
    }
    function rgb(r, g, b) { return 'rgb(' + r + ',' + g + ',' + b + ')'; }
    GutscheinCanvasDoc.prototype = {
        setFillColor: function (r, g, b) { this.fill = rgb(r, g, b); },
        setDrawColor: function (r, g, b) { this.stroke = rgb(r, g, b); },
        setTextColor: function (r, g, b) { this.color = rgb(r, g, b); },
        setLineWidth: function (lw) { this.lw = lw; },
        setFont: function (family, style) { this.fontStyle = style || 'normal'; this.measure.setFont(family, style); },
        setFontSize: function (s) { this.fontSize = s; this.measure.setFontSize(s); },
        getLineHeightFactor: function () { return this.measure.getLineHeightFactor(); },
        splitTextToSize: function (t, maxW) { return this.measure.splitTextToSize(t, maxW); },
        rect: function (x, y, w, h, style) {
            const c = this.ctx;
            c.beginPath(); c.rect(x, y, w, h);
            if (style === 'F') { c.fillStyle = this.fill; c.fill(); }
            else if (style === undefined || style === 'S') { c.strokeStyle = this.stroke; c.lineWidth = this.lw; c.stroke(); }
            // null: nur Pfad (für clip)
        },
        clip: function () { this.ctx.clip(); },
        discardPath: function () { this.ctx.beginPath(); },
        saveGraphicsState: function () { this.ctx.save(); },
        restoreGraphicsState: function () { this.ctx.restore(); },
        line: function (x1, y1, x2, y2) {
            const c = this.ctx;
            c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2);
            c.strokeStyle = this.stroke; c.lineWidth = this.lw; c.stroke();
        },
        text: function (t, x, y, opts) {
            const c = this.ctx;
            const px = this.fontSize * 25.4 / 72;
            const style = this.fontStyle === 'bold' ? 'bold' : this.fontStyle === 'italic' ? 'italic' : 'normal';
            c.font = (style === 'italic' ? 'italic ' : '') + (style === 'bold' ? 'bold ' : '') + px + 'px Helvetica, Arial, sans-serif';
            c.fillStyle = this.color;
            c.textBaseline = 'alphabetic';
            c.textAlign = (opts && opts.align) || 'left';
            c.fillText(t, x, y);
        },
        drawImageElement: function (img, x, y, w, h) { if (img) this.ctx.drawImage(img, x, y, w, h); },
        GState: function (o) { this.opacity = o.opacity; },
        setGState: function (gs) { this.ctx.globalAlpha = gs.opacity; }
    };

    // Bilder für die Vorschau laden (einmal je Datei, als Image-Elemente)
    const imgCache = {};
    function loadImg(src) {
        if (!imgCache[src]) {
            imgCache[src] = new Promise(function (resolve) {
                const img = new Image();
                img.onload = function () { resolve({ img: img, w: img.naturalWidth, h: img.naturalHeight }); };
                img.onerror = function () { resolve(null); };
                img.src = src;
            });
        }
        return imgCache[src];
    }

    // Alles laden, was ein Gutschein dieser Flugart braucht
    function loadCanvasAssets(flightType) {
        const bgSrc = imageFor(flightType);
        const fsList = FREISTELLER[bgSrc] || [];
        return Promise.all([
            loadImg(bgSrc), loadImg('images/logo.png'), loadImg('images/spn_flieger.png'), loadImg(VERLAUF)
        ].concat(fsList.map(function (p) { return loadImg(p.src); }))).then(function (r) {
            const freisteller = {};
            fsList.forEach(function (p, i) { if (r[4 + i]) freisteller[p.src] = r[4 + i]; });
            return { bg: r[0], bgSrc: bgSrc, logo: r[1], watermark: r[2], verlauf: r[3], freisteller: freisteller };
        });
    }

    window.Gutschein = {
        IMAGE_MAP: IMAGE_MAP,
        FREISTELLER: FREISTELLER,
        VERLAUF: VERLAUF,
        imageFor: imageFor,
        replaceEmoji: replaceEmoji,
        draw: drawGutschein,
        CanvasDoc: GutscheinCanvasDoc,
        loadCanvasAssets: loadCanvasAssets
    };
})();
