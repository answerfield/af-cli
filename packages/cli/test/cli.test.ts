import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, test, vi } from 'vitest';
import type { CodingResult } from '@answerfield/bundle';
import { main } from '../src/index.js';
import { loadOptional } from '../src/optional.js';

// Delegates to the real loader unless a test makes it report a missing package.
vi.mock('../src/optional.js', async importOriginal => {
    const original = await importOriginal<typeof import('../src/optional.js')>();
    return { ...original, loadOptional: vi.fn(original.loadOptional) };
});

const FIXTURES = join(__dirname, 'fixtures');

function capture() {
    const lines: string[] = [];
    return { lines, out: { log: (l: string) => lines.push(l), error: (l: string) => lines.push(`! ${l}`) } };
}

describe('af meta', () => {
    /** A folder with a metadata schema and an item and booklet that fill it in. */
    function metaFolder(id = 'M-1') {
        const dir = mkdtempSync(join(tmpdir(), 'af-meta-'));
        writeFileSync(join(dir, 'schema.af'), 'enum Guideline {\n  numbers,\n  measure\n}\n\nmetadata Vera(id: Text, grade: Int, guideline: Guideline, keywords: List<Text> = [])\n');
        writeFileSync(join(dir, 'kuchen.af'), `item kuchen "Kuchen" {\n  meta Vera(id: "${id}", grade: 3, guideline: numbers)\n  p "Text"\n}\n\nbooklet heft "Heft" {\n  meta Vera(id: "H-1", grade: 3, guideline: measure)\n  part("Teil") {\n    kuchen\n  }\n}\n`);
        writeFileSync(join(dir, 'ohne.af'), 'item ohne {\n  p "Text"\n}\n');
        return dir;
    }

    test('schreibt die Metadaten aller Aufgaben und Testhefte, Standardwerte ergänzt', async () => {
        const dir = metaFolder();
        const { lines, out } = capture();
        expect(await main(['meta', dir, '--out', join(dir, 'meta.json')], out)).toBe(0);
        expect(JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'))).toEqual([
            { file: 'kuchen.af', kind: 'item', name: 'kuchen', title: 'Kuchen', meta: { Vera: { id: 'M-1', grade: 3, guideline: 'numbers', keywords: [] } } },
            { file: 'kuchen.af', kind: 'booklet', name: 'heft', title: 'Heft', meta: { Vera: { id: 'H-1', grade: 3, guideline: 'measure', keywords: [] } } }
        ]);
        expect(lines.at(-1)).toMatch(/meta\.json {2}2 Einträge$/);
    });

    test('bricht bei Fehlern ab', async () => {
        const dir = metaFolder('H-1');
        const { lines, out } = capture();
        expect(await main(['meta', dir], out)).toBe(1);
        expect(lines.at(-1)).toBe('! Keine Metadaten geschrieben: 2 Fehler.');
    });

    test('compile --meta: Metadaten genau der Aufgaben im Bundle, mit dessen Prüfsumme', async () => {
        const dir = metaFolder();
        const { lines, out } = capture();
        expect(await main(['compile', join(dir, 'kuchen.af'), '--root', dir, '--out', join(dir, 'out'), '--meta'], out)).toBe(0);
        const bundle = readFileSync(join(dir, 'out/kuchen.bundle.json'));
        const meta = JSON.parse(readFileSync(join(dir, 'out/kuchen.meta.json'), 'utf8'));
        expect(meta.bundle).toBe(`sha256:${createHash('sha256').update(bundle).digest('hex')}`);
        expect(meta.entries.map((e: { name: string }) => e.name)).toEqual(['kuchen', 'heft']);
        expect(lines).toContainEqual(expect.stringMatching(/Metadaten: .*kuchen\.meta\.json \(2\)$/));
    });
});

describe('af mit Bibliotheken', () => {
    /** A folder with a library package of its own and an item that includes it and a bundled library. */
    function libraryFolder(source: string) {
        const dir = mkdtempSync(join(tmpdir(), 'af-lib-'));
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@firma/lib-tools', version: '1.0.0', answerfield: { library: 'firma_tools', language: '^0.2.0' } }));
        writeFileSync(join(dir, 'firma_tools.af'), source);
        mkdirSync(join(dir, 'test'));
        writeFileSync(join(dir, 'test/t1.af'), 'use firma_tools\nuse geometry\n\nitem t1 {\n  plane(x: 0 .. 4) {\n    Box2()\n    Segment(from: (0 | 0), to: (1 | 1))\n  }\n}\n');
        return dir;
    }

    test('check prüft eine Bibliothek im Arbeitsbereich wie eine gewöhnliche Datei', async () => {
        const dir = libraryFolder('component Box2() {\n  Unbekannt()\n}\n');
        const { lines, out } = capture();
        expect(await main(['check', dir], out)).toBe(1);
        expect(lines).toContain("! firma_tools.af:2:3 Fehler: Name 'Unbekannt' ist hier nicht bekannt.");
    });

    test('check meldet Fehler im Text einer installierten Bibliothek', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'af-lib-'));
        const pkg = join(dir, 'node_modules/@firma/lib-kaputt');
        mkdirSync(pkg, { recursive: true });
        writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@firma/lib-kaputt', version: '2.0.0', answerfield: { library: 'firma_kaputt' } }));
        writeFileSync(join(pkg, 'firma_kaputt.af'), 'component Gut() {\n  p "ja"\n}\n\ncomponent Kaputt( {\n}\n');
        writeFileSync(join(dir, 'a1.af'), 'item a1 {\n  p "x"\n}\n');
        const { lines, out } = capture();
        expect(await main(['check', dir], out)).toBe(1);
        expect(lines).toContainEqual(expect.stringMatching(/^! Fehler: Bibliothek 'firma_kaputt' \(@firma\/lib-kaputt 2\.0\.0\), Zeile 5: /));
    });

    test('compile nennt Version und Herkunft jeder genutzten Bibliothek', async () => {
        const dir = libraryFolder('component Box2() {\n  p "Kasten"\n}\n');
        const { lines, out } = capture();
        expect(await main(['compile', join(dir, 'test/t1.af'), '--root', dir, '--out', join(dir, 'out')], out)).toBe(0);
        expect(lines.filter(l => l.includes('Bibliothek'))).toEqual([
            '  Bibliothek firma_tools 1.0.0 (@firma/lib-tools, im Arbeitsbereich)',
            expect.stringMatching(/^ {2}Bibliothek geometry \d+\.\d+\.\d+ \(@answerfield\/lib-geometry, (mitgeliefert|installiert)\)$/)
        ]);
    });
});

describe('af', () => {
    test('check: Testaufgaben sind fehlerfrei', async () => {
        const { lines, out } = capture();
        expect(await main(['check', FIXTURES], out)).toBe(0);
        expect(lines.at(-1)).toMatch(/Datei\(en\) geprüft, keine Fehler/);
    });

    test('check --versions: Übersicht je Aufgabe', async () => {
        const { lines, out } = capture();
        expect(await main(['check', join(FIXTURES, 'reading3.af'), '--versions'], out)).toBe(0);
        expect(lines.join('\n')).toContain('reading3 „Der Leuchtturm“\n    ausgeschlossen: Vorlesen, Einfache Sprache, Leichte Sprache (misst Leseverstehen)\n    Bildbeschreibungen: 1 von 1 Grafiken');
    });

    test('compile: Testheft als Release-Bundle mit Hash, zweimal gleich', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'af-'));
        const run = async () => {
            const { lines, out } = capture();
            expect(await main(['compile', join(FIXTURES, 'fractions/booklet.af'), '--root', FIXTURES, '--out', dir], out)).toBe(0);
            return lines;
        };
        const first = await run(), second = await run();
        expect(first[0]).toMatch(/booklet\.bundle\.json {2}sha256:[0-9a-f]{64}$/);
        expect(first[0].split('sha256:')[1]).toBe(second[0].split('sha256:')[1]);
        expect(first[1]).toMatch(/^ {2}Kodierung sha256:[0-9a-f]{64}$/);
        expect(first[2]).toBe('  3 Aufgabe(n), 7 Komponente(n), 3 Kodierung(en), Testheft: brueche');
        const bundle = JSON.parse(readFileSync(join(dir, 'booklet.bundle.json'), 'utf8'));
        expect(bundle.booklets[0].parts[1].entries).toEqual(['fraction1', 'fraction2', 'fraction3']);
    }, 30000);

    test('compile: Medien mit Hash im Bundle, --assets legt sie nach Inhalt ab; fehlende Medien brechen ab', async () => {
        const root = mkdtempSync(join(tmpdir(), 'af-'));
        mkdirSync(join(root, 'images'));
        const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
        writeFileSync(join(root, 'images', 'circle.svg'), svg);
        writeFileSync(join(root, 'a.af'), 'item a { image(src: "images/circle.svg", alt: "Kreis") image(src: "https://example.org/x.png", alt: "x") }');
        const { lines, out } = capture();
        expect(await main(['compile', join(root, 'a.af'), '--root', root, '--out', join(root, 'out'), '--assets', join(root, 'cdn')], out)).toBe(0);
        const hex = createHash('sha256').update(svg).digest('hex');
        const bundle = JSON.parse(readFileSync(join(root, 'out', 'a.bundle.json'), 'utf8'));
        expect(bundle.assets).toEqual({ 'images/circle.svg': { hash: `sha256:${hex}`, size: svg.length, type: 'image/svg+xml' } });
        expect(JSON.stringify(bundle.items)).toContain('"value":"https://example.org/x.png"');
        expect(readFileSync(join(root, 'cdn', `${hex}.svg`), 'utf8')).toBe(svg);
        expect(lines.at(-1)).toMatch(/1 Mediendatei\(en\) in /);

        // Paths passed to image through a component count as well
        writeFileSync(join(root, 'c.af'), `component Pics(srcs: List<Text>) { for s in srcs { image(src: s, alt: "Bild") } }
            item c { Pics(srcs: ["images/circle.svg"]) }`);
        expect(await main(['compile', join(root, 'c.af'), '--root', root, '--out', join(root, 'out')], capture().out)).toBe(0);
        expect(Object.keys(JSON.parse(readFileSync(join(root, 'out', 'c.bundle.json'), 'utf8')).assets)).toEqual(['images/circle.svg']);

        writeFileSync(join(root, 'b.af'), 'item b { image(src: "missing.png", alt: "x") }');
        const missing = capture();
        expect(await main(['compile', join(root, 'b.af'), '--root', root, '--out', join(root, 'out')], missing.out)).toBe(1);
        expect(missing.lines.join('\n')).toMatch(/Mediendatei 'missing.png' nicht gefunden/);
        expect(existsSync(join(root, 'out', 'b.bundle.json'))).toBe(false);
    });

    test('format: formatiert Dateien, --check meldet unformatierte ohne zu schreiben', async () => {
        const root = mkdtempSync(join(tmpdir(), 'af-'));
        const file = join(root, 'f.af');
        writeFileSync(file, 'item f {\na = Gap("x")\n}\n');
        const check = capture();
        expect(await main(['format', '--check', root], check.out)).toBe(1);
        expect(readFileSync(file, 'utf8')).toBe('item f {\na = Gap("x")\n}\n');
        expect(await main(['format', file], capture().out)).toBe(0);
        expect(readFileSync(file, 'utf8')).toBe('item f {\n  a = Gap("x")\n}\n');
        expect(await main(['format', '--check', root], capture().out)).toBe(0);
    });

    test('compile bricht bei Fehlern ab, --dev erzeugt trotzdem ein Bundle', async () => {
        const root = mkdtempSync(join(tmpdir(), 'af-'));
        mkdirSync(join(root, 'out'));
        writeFileSync(join(root, 'kaputt.af'), 'item k { page { x = FreeText(label: 3, max: "viel") } }');
        const release = capture();
        expect(await main(['compile', join(root, 'kaputt.af'), '--root', root, '--out', join(root, 'out')], release.out)).toBe(1);
        expect(release.lines.join('\n')).toMatch(/kaputt\.af:1:\d+ Fehler: Argument 'max'/);
        expect(release.lines.at(-1)).toBe('! Kein Bundle erzeugt: 1 Fehler.');
        const dev = capture();
        expect(await main(['compile', join(root, 'kaputt.af'), '--root', root, '--out', join(root, 'out'), '--dev'], dev.out)).toBe(0);
        expect(dev.lines[0]).toMatch(/kaputt\.dev\.bundle\.json/);
    });

    test('robust: unbekannte Option, einzelne Datei, fehlende Medien mit --release, Ordner mit toten Links', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'af-'));
        writeFileSync(join(dir, 'm.af'), 'item m1 { image("missing.png", "Bild") }\n');
        symlinkSync('/nonexistent/x', join(dir, 'tot'));
        symlinkSync('..', join(dir, 'schleife'));
        const run = async (...args: string[]) => { const c = capture(); return { code: await main(args, c.out), lines: c.lines }; };

        const unknown = await run('compile', join(dir, 'm.af'), '--outt', 'x');
        expect(unknown.code).toBe(2);
        expect(unknown.lines[0]).toMatch(/Unbekannte Option --outt für 'compile'/);

        expect((await run('check', join(dir, 'm.af'))).code).toBe(0);              // warning only
        const release = await run('check', join(dir, 'm.af'), '--release');
        expect(release.code).toBe(1);
        expect(release.lines.join('\n')).toMatch(/Fehler: Datei 'missing.png' nicht gefunden/);

        const folder = await run('check', dir);
        expect(folder.code).toBe(0);
        expect(folder.lines.at(-1)).toBe('1 Datei(en) geprüft, keine Fehler.');
    });

    test('import iqb: ohne das Paket eine Meldung mit Paketnamen, auch bei fehlender Datei', async () => {
        vi.mocked(loadOptional).mockResolvedValueOnce(undefined);
        const { lines, out } = capture();
        expect(await main(['import', 'iqb', 'x.xml'], out)).toBe(1);
        expect(lines.join('\n')).toMatch(/@answerfield\/import-iqb.*nicht installiert/);
        expect(lines.join('\n')).not.toContain('npm install');
    });

    test('pdf: ohne das Paket eine Meldung mit Paketnamen, auch bei fehlender Datei', async () => {
        vi.mocked(loadOptional).mockResolvedValueOnce(undefined);
        const { lines, out } = capture();
        expect(await main(['pdf', 'x.af'], out)).toBe(1);
        expect(lines.join('\n')).toMatch(/@answerfield\/export-typst.*nicht installiert/);
        expect(lines.join('\n')).not.toContain('npm install');
    });
});

describe('af compile --coding separate und af code', () => {
    const source = [
        'item a "Erste" {\n  x = Gap("Frage")\n  why = FreeText("Warum?")\n}\n',
        'item b "Zweite" {\n  y = Gap("Frage")\n}\n',
        'coding a {\n  x: correct(x == "1", wrong: "Lies noch einmal.")\n  why: correct(manual("nennt einen Grund"))\n}\n',
        'coding b {\n  y: correct(y == "2")\n}\n',
        'booklet heft "Heft" {\n  part("Teil") {\n    a\n    b\n  }\n}\n'
    ].join('\n');

    async function separate() {
        const dir = mkdtempSync(join(tmpdir(), 'af-coding-'));
        writeFileSync(join(dir, 'heft.af'), source);
        const { lines, out } = capture();
        expect(await main(['compile', join(dir, 'heft.af'), '--out', join(dir, 'dist'), '--coding', 'separate'], out)).toBe(0);
        const read = (f: string) => JSON.parse(readFileSync(join(dir, 'dist', f), 'utf8'));
        return { dir, lines, bundle: read('heft.bundle.json'), coding: read('heft.coding.json') };
    }

    test('Bundle ohne Kodierung und Rückmeldungen, Kodierdatei daneben, mit Prüfsumme', async () => {
        const { lines, bundle, coding } = await separate();
        expect(bundle.coding).toBe('separate');
        expect(bundle.codings).toEqual([]);
        expect(bundle.feedback).toBeUndefined();
        expect(JSON.stringify(bundle)).not.toContain('nennt einen Grund');
        expect(coding.items.map((i: { name: string }) => i.name)).toEqual(['a', 'b']);
        expect(coding.items[0].hash).toBe(bundle.items[0].hash);
        expect(lines[1]).toMatch(/^ {2}Kodierung: .*heft\.coding\.json {2}sha256:[0-9a-f]{64}$/);
    });

    test('nur mit --coding separate und nicht mit --dev', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'af-coding-'));
        writeFileSync(join(dir, 'heft.af'), source);
        const { lines, out } = capture();
        expect(await main(['compile', join(dir, 'heft.af'), '--out', dir, '--coding', 'apart'], out)).toBe(2);
        expect(await main(['compile', join(dir, 'heft.af'), '--out', dir, '--coding', 'separate', '--dev'], out)).toBe(2);
        expect(lines).toEqual(["! Unbekannter Wert für --coding: 'apart' (erlaubt: separate).", '! --coding separate geht nur für Release-Bundles, nicht mit --dev.']);
    });

    test('code: Ergebnisse des Web-Assessments, nicht erreichte Aufgaben, Urteile, offene Fragen', async () => {
        const { dir, bundle } = await separate();
        const hash = (item: string) => bundle.items.find((i: { name: string }) => i.name === item).hash;
        const value = (v: string) => ({ value: v, changed: true, displayed: true });
        const results = (code: string, x: string) => ({
            format: 'af-results', version: '0.1', code, booklet: 'heft',
            responses: [{ item: 'a', hash: hash('a'), variables: { x: value(x), why: value('weil') }, accommodations: [] }]
        });
        writeFileSync(join(dir, 'p1.json'), JSON.stringify(results('p1', '1')));
        writeFileSync(join(dir, 'p2.json'), JSON.stringify(results('p2', '3')));
        writeFileSync(join(dir, 'urteile.json'), JSON.stringify({ p1: { a: { 'why: nennt einen Grund': true } } }));
        const { lines, out } = capture();
        const target = join(dir, 'codes.json');
        expect(await main(['code', join(dir, 'dist/heft.coding.json'), join(dir, 'p1.json'), join(dir, 'p2.json'),
            '--judgments', join(dir, 'urteile.json'), '--out', target], out)).toBe(0);
        expect(lines).toEqual([expect.stringMatching(/codes\.json: 2 Person\(en\), 4 Aufgabe\(n\) kodiert, 1 Frage\(n\) an Kodierende offen$/)]);
        const report = JSON.parse(readFileSync(target, 'utf8'));
        expect(report.format).toBe('af-codes');
        expect(report.coding).toBe(`sha256:${createHash('sha256').update(readFileSync(join(dir, 'dist/heft.coding.json'))).digest('hex')}`);
        const [p1, p2] = report.results;
        expect(p1.person).toBe('p1');
        expect(p1.items[0].variables).toEqual({ x: { code: 1, label: 'richtig', score: 1 }, why: { code: 1, label: 'richtig', score: 1 } });
        expect(p1.items[1].variables).toEqual({ y: { missing: 'not_reached' } });
        expect(p2.items[0].variables.x).toEqual({ code: 0, label: 'falsch', score: 0 });
        expect(p2.items[0].variables.why.pending[0].criterion).toBe('nennt einen Grund');
    });

    test('code: Antwortbericht des Testcenters als JSON und CSV, Antworten aus dem Datenteil answerfield', async () => {
        const { dir, bundle } = await separate();
        const hash = (item: string) => bundle.items.find((i: { name: string }) => i.name === item).hash;
        // rows as the Testcenter's report has them (one per login and unit); data parts are JSON text
        const row = (loginname: string, code: string, unit: string, x?: string) => ({
            groupname: 'af', loginname, code, bookletname: 'HEFT', unitname: unit, originalUnitId: unit, laststate: '{}',
            responses: x === undefined ? [] : [
                { id: 'answerfield', content: JSON.stringify({ state: {}, seen: [0], responses: { item: unit, hash: hash(unit), accommodations: [],
                    variables: { x: { value: x, changed: true, displayed: true }, why: { value: '', changed: false, displayed: true } } } }), ts: 1, responseType: 'iqb-standard@1.0' },
                { id: 'responses', content: '[]', ts: 1, responseType: 'iqb-standard@1.0' }
            ]
        });
        const rows = [row('kind', '', 'a', '1'), row('kind', '', 'b'), row('gruppe', 'k7', 'a', '2')];
        writeFileSync(join(dir, 'bericht.json'), JSON.stringify(rows));
        const quote = (v: string) => `"${v.replaceAll('"', '""')}"`;
        const columns = ['groupname', 'loginname', 'code', 'bookletname', 'unitname', 'originalUnitId', 'responses', 'laststate'] as const;
        writeFileSync(join(dir, 'bericht.csv'), [columns.map(quote).join(';'),
            ...rows.map(r => columns.map(c => quote(c === 'responses' ? JSON.stringify(r.responses) : r[c])).join(';'))].join('\n') + '\n');

        for (const file of ['bericht.json', 'bericht.csv']) {
            const { lines, out } = capture();
            expect(await main(['code', join(dir, 'dist/heft.coding.json'), join(dir, file), '--out', join(dir, 'codes.json')], out)).toBe(0);
            expect(lines[0]).toMatch(/2 Person\(en\), 4 Aufgabe\(n\) kodiert, 0 Frage\(n\) an Kodierende offen$/);
            const report = JSON.parse(readFileSync(join(dir, 'codes.json'), 'utf8'));
            expect(report.results.map((r: { person: string; booklet: string }) => `${r.person} ${r.booklet}`)).toEqual(['kind HEFT', 'gruppe/k7 HEFT']);
            // b was opened but never answered: no data parts, coded as not reached via the booklet
            expect(report.results[0].items.map((i: CodingResult) => i.variables.x ?? i.variables.y)).toEqual([
                { code: 1, label: 'richtig', score: 1 }, { missing: 'not_reached' }]);
            expect(report.results[1].items[0].variables.x).toEqual({ code: 0, label: 'falsch', score: 0 });
        }

        // a unit whose data parts lack our response set (another or an older player) is reported
        const old = [{ ...row('alt', '', 'a'), responses: [{ id: 'answerfield', content: '{"state":{},"seen":[0]}' }] }];
        writeFileSync(join(dir, 'alt.json'), JSON.stringify(old));
        const { lines, out } = capture();
        expect(await main(['code', join(dir, 'dist/heft.coding.json'), join(dir, 'alt.json'), '--out', join(dir, 'codes.json')], out)).toBe(1);
        expect(lines[1]).toBe('! Fehler: alt, a: ohne Antworten im Datenteil answerfield (anderer oder älterer Player?); nicht kodiert.');
        // not coded as "not reached" either: only b is coded
        expect(JSON.parse(readFileSync(join(dir, 'codes.json'), 'utf8')).results[0].items.map((i: CodingResult) => i.item)).toEqual(['b']);
    });

    test('code: Antworten einer anderen Fassung und unbekannte Aufgaben sind Fehler, die übrigen werden kodiert', async () => {
        const { dir } = await separate();
        const responses = [
            { item: 'a', hash: 'sha256:0', variables: {}, accommodations: [] },
            { item: 'c', variables: { z: { value: '1', changed: true, displayed: true } }, accommodations: [] },
            { item: 'b', variables: { y: { value: '2', changed: true, displayed: true } }, accommodations: [] }
        ];
        writeFileSync(join(dir, 'kind.json'), JSON.stringify(responses));
        const { lines, out } = capture();
        expect(await main(['code', join(dir, 'dist/heft.coding.json'), join(dir, 'kind.json'), '--out', join(dir, 'codes.json')], out)).toBe(1);
        expect(lines.slice(1)).toEqual([
            "! Fehler: kind, a: Antworten und Kodierung von 'a' gehören zu verschiedenen Fassungen der Aufgabe.",
            '! Fehler: kind, c: Aufgabe steht nicht in der Kodierdatei.'
        ]);
        const report = JSON.parse(readFileSync(join(dir, 'codes.json'), 'utf8'));
        expect(report.results[0].items.map((i: { item: string }) => i.item)).toEqual(['b']);
        expect(report.errors).toHaveLength(2);
    });
});

describe('af export verona', () => {
    // the built player of @answerfield/verona (optional); without it the export reports a missing package
    // file name and reference follow the version of @answerfield/verona (major.minor)
    const player = (() => {
        try {
            const pkg = createRequire(import.meta.url).resolve('@answerfield/verona/package.json');
            return JSON.parse(readFileSync(pkg, 'utf8')).version.split('.').slice(0, 2).join('.') as string;
        } catch {
            return '0.0';
        }
    })();
    const built = (() => {
        try {
            return existsSync(join(dirname(createRequire(import.meta.url).resolve('@answerfield/verona/package.json')), `dist/answerfield-player-${player}.html`));
        } catch {
            return false;
        }
    })();

    test.skipIf(!built)('Testcenter-Arbeitsbereich: Player, Units mit eigenem Bundle, Testlets mit Regeln, Logins, Hinweise', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'af-verona-'));
        writeFileSync(join(dir, 'heft.af'), [
            'item a "Erste" {\n  x = Gap("Frage")\n}\n',
            'item b "Zweite" {\n  y = Gap("Frage")\n}\n',
            'coding a {\n  x: correct(x == "1")\n}\n',
            'booklet heft "Heft" {\n  part("Teil", time: 10min, navigation: forward) {\n    a\n    b\n  }\n}\n'
        ].join('\n'));
        const { lines, out } = capture();
        expect(await main(['export', 'verona', join(dir, 'heft.af'), '--out', join(dir, 'ws')], out)).toBe(0);
        const ws = (f: string) => readFileSync(join(dir, 'ws', f), 'utf8');
        expect(existsSync(join(dir, 'ws', `answerfield-player-${player}.html`))).toBe(true);
        expect(ws('a.xml')).toContain(`<DefinitionRef player="answerfield-player@${player}">a.voud</DefinitionRef>`);
        const unit = JSON.parse(ws('a.voud'));
        expect(unit.items.map((i: { name: string }) => i.name)).toEqual(['a']);
        // no coding in the units: it comes as a coding file next to the folder
        expect(unit.codings).toEqual([]);
        expect(unit.coding).toBe('separate');
        expect(unit.booklets).toBeUndefined();
        const coding = JSON.parse(readFileSync(join(dir, 'ws.coding.json'), 'utf8'));
        expect(coding.items.find((i: { name: string }) => i.name === 'a').hash).toBe(unit.items[0].hash);
        expect(ws('heft.booklet.xml')).toMatch(/<Testlet id="teil1" label="Teil">\s*<Restrictions>\s*<TimeMax minutes="10"\/>\s*<LockAfterLeaving scope="unit" confirm="true"\/>/);
        expect(ws('heft.booklet.xml')).toContain('<Unit id="b" label="Zweite"/>');
        expect(ws('testtakers.xml')).toContain('mode="run-hot-return"');
        expect(lines).toContain(`  Kodierung: ${relative(process.cwd(), join(dir, 'ws.coding.json'))} (nicht hochladen; kodiert wird mit af code)`);
        expect(lines).toContain('  Verloren: Ein IQB-Kodierschema wird nicht erzeugt; kodiert wird mit der Kodierdatei.');
    });
});

describe('af --version', () => {
    test('nennt die Versionen von answerfield, Sprache und Bundle-Format', async () => {
        const { lines, out } = capture();
        expect(await main(['--version'], out)).toBe(0);
        expect(lines).toEqual([expect.stringMatching(/^answerfield \d+\.\d+\.\d+ · Sprache \d+\.\d+\.\d+ · Bundle-Format \d+\.\d+$/)]);
    });
});

describe('af compile in Teilen des Arbeitsbereichs', () => {
    test('validiert vor dem Kompilieren auch Dateien, auf die das Testheft verweist: Fehler werden Fehlerknoten bzw. gemeldet', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'af-reach-'));
        writeFileSync(join(dir, 'k.af'), 'item k "K" {\n  page {\n    x = FreeText(label: 3, max: "viel")\n  }\n}\n');
        writeFileSync(join(dir, 'h.af'), 'booklet h "H" {\n  part("T") {\n    k\n  }\n}\n');
        // a file nobody refers to: its errors do not block this booklet
        writeFileSync(join(dir, 'fremd.af'), 'item fremd {\n  y = Gap(label: 3)\n}\n');
        const { out } = capture();
        expect(await main(['compile', join(dir, 'h.af'), '--root', dir, '--dev', '--out', join(dir, 'dev')], out)).toBe(0);
        const page = JSON.parse(readFileSync(join(dir, 'dev', 'h.dev.bundle.json'), 'utf8')).items[0].body[0];
        expect(page.children[0]).toMatchObject({ kind: 'error', message: expect.stringContaining("Argument 'max'") });
        const release = capture();
        expect(await main(['compile', join(dir, 'h.af'), '--root', dir, '--out', join(dir, 'rel')], release.out)).toBe(1);
        expect(release.lines.join('\n')).toMatch(/k\.af:3:\d+ Fehler: Argument 'max'/);
        expect(release.lines.join('\n')).not.toMatch(/fremd\.af/);
    });
});
