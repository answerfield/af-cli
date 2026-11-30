import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, type Dirent } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { URI, type LangiumDocument } from 'langium';
import { NodeFileSystem } from 'langium/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { IssueCodes, createItemServices, isLibrarySource, isLibraryUri, libraryErrors, libraryName, librariesOf, loadBuiltinDocuments, optionTextEdits, type LibrarySource } from '@answerfield/language';
import { findLibraries } from '@answerfield/language/node';
import { LIBRARY as GEOMETRY } from '@answerfield/lib-geometry';
import { LIBRARY as MEDIA } from '@answerfield/lib-media';
import { LIBRARY as STD } from '@answerfield/stdlib';
import { compileDocument, metadataOf, registerCompilerChecks, type MetadataEntry } from '@answerfield/compiler';
import { assetFileName, BUNDLE_VERSION, codingFileProblem, separateCoding, type AssetInfo, type Bundle, type CodingFile, type CodingResult, type Judgments, type ResponseSet } from '@answerfield/bundle';
import { loadOptional, type IqbImport, type TypstExport, type VeronaExport } from './optional.js';
import { ACCOMMODATION_NAMES, adaptationReport, codeResponses, type AdaptationReport } from '@answerfield/runtime-core';

const USAGE = `answerfield: Werkzeuge für die Aufgabensprache answerfield (Befehl answerfield, kurz af)

  af --version                              Versionen von answerfield, Sprache und Bundle-Format

  af check [ordner|datei] [--release]       .af-Dateien prüfen (Fehler → Exit-Code 1); --release: fehlende
             [--versions]                   Mediendateien sind Fehler wie bei compile; --versions: je Aufgabe,
                                            was ausgeschlossen ist und welchen Texten und Grafiken noch eine
                                            Sprachstufe bzw. Beschreibung fehlt
  af format <datei|ordner …> [--check]      Formatieren; --check: nur prüfen (unformatiert → Exit-Code 1)
  af compile <datei.af> [--out ordner]    Release-Bundle erzeugen (bricht bei Fehlern ab)
             [--root ordner] [--dev]        --root: Arbeitsbereich (Standard: aktueller Ordner, liegt die
                                            Datei außerhalb, ihr Ordner)
             [--assets ordner]              --dev: Dev-Bundle mit Quellbezug, auch bei Fehlern
             [--no-feedback] [--meta]       --assets: Medien als <hash><endung> ablegen (z. B. für ein CDN)
             [--coding separate]            --no-feedback: Rückmeldungen zum Üben weglassen (Testauslieferung)
                                            --meta: Metadaten der Aufgaben im Bundle als <name>.meta.json
                                            --coding separate: Bundle ohne Kodierung und Rückmeldungen, die
                                            Kodierung als <name>.coding.json daneben (Lösungen nicht ausliefern)
  af code <kodierdatei> <antworten …>       Antworten kodieren: Ergebnisse des Web-Assessments (af-results),
             [--judgments datei]            ResponseSets oder Antwortbericht des IQB-Testcenters (.json, .csv);
             [--out datei]                  --judgments: Urteile {person: {aufgabe: {frage: bool}}}; schreibt
                                            Codes, Scores und offene Fragen (Standard: codes.json)
  af meta [ordner|datei] [--out datei]      Metadaten (meta) aller Aufgaben und Testhefte als JSON, z. B. für
                                            eine Itembank; bricht bei Fehlern ab
  af import iqb <unit.xml|ordner …>         IQB-Units (Aspect, Kodierschema) übersetzen; schreibt .af, Medien
             [--out ordner]                 und import-report.json (kept / approximated / missing)
  af export verona <datei.af> [--out o]    Arbeitsbereich fürs IQB-Testcenter: Player, je Aufgabe eine Unit
             [--root ordner]                (.xml, .voud), Testheft, Logins, Medien; meldet, was verloren geht;
                                            die Kodierung kommt als <out>.coding.json neben den Ordner
  af pdf <datei.af> [--name name]         Druckfassung (Typst → PDF) einer Aufgabe oder eines Testhefts
             [--accommodations a,b]         --accommodations: z. B. easy_language,magnification; --typst: auch .typ
             [--out d] [--root ordner]      --brand: Kopf, Fuß, Deckblatt eines Landes (Ordner mit brand.json),
             [--typst] [--brand ordner,…]   mehrere: je Marke ein PDF`;

/** Versions of the CLI, the language and the bundle format, e.g. for an authoring guide that names its language version. */
function versions(): string {
    const require = createRequire(import.meta.url);
    const version = (name: string) => (require(name) as { version: string }).version;
    return `answerfield ${version('../package.json')} · Sprache ${version('@answerfield/language/package.json')} · Bundle-Format ${BUNDLE_VERSION}`;
}

/** Sink for CLI output; tests pass their own to capture lines. */
export interface Output {
    log(line: string): void;
    error(line: string): void;
}

const console_: Output = { log: l => console.log(l), error: l => console.error(l) };

/** CLI entry point; returns the exit code. */
export async function main(args: string[], out: Output = console_): Promise<number> {
    const [command, ...rest] = args;
    if (command === '--version' || command === 'version') {
        out.log(versions());
        return 0;
    }
    const flags = parseFlags(rest);
    // Reject unknown options (e.g. typos like --outt) instead of ignoring them
    const unknown = Object.keys(flags.options).filter(o => !(OPTIONS[command ?? ''] ?? []).includes(o));
    if (unknown.length > 0) {
        out.error(`Unbekannte Option ${unknown.map(o => `--${o}`).join(', ')} für '${command}'.\n\n${USAGE}`);
        return 2;
    }
    try {
        switch (command) {
            case 'check': return await check(resolve(flags.positional[0] ?? '.'), 'release' in flags.options, 'versions' in flags.options, out);
            case 'format': {
                if (flags.positional.length === 0) break;
                return await format(flags.positional.map(p => resolve(p)), 'check' in flags.options, out);
            }
            case 'compile': {
                if (!flags.positional[0]) break;
                return await compile(resolve(flags.positional[0]), {
                    root: rootFor(resolve(flags.positional[0]), flags.options.root),
                    out: resolve(flags.options.out ?? '.'),
                    dev: 'dev' in flags.options,
                    noFeedback: 'no-feedback' in flags.options,
                    meta: 'meta' in flags.options,
                    ...(flags.options.coding !== undefined ? { coding: flags.options.coding } : {}),
                    ...(flags.options.assets ? { assets: resolve(flags.options.assets) } : {})
                }, out);
            }
            case 'code': {
                if (flags.positional.length < 2) break;
                return code(resolve(flags.positional[0]), flags.positional.slice(1).map(p => resolve(p)), {
                    out: resolve(flags.options.out ?? 'codes.json'),
                    ...(flags.options.judgments ? { judgments: resolve(flags.options.judgments) } : {})
                }, out);
            }
            case 'meta': return await meta(resolve(flags.positional[0] ?? '.'), flags.options.out ? resolve(flags.options.out) : undefined, out);
            case 'pdf': {
                if (!flags.positional[0]) break;
                return await pdf(resolve(flags.positional[0]), {
                    root: rootFor(resolve(flags.positional[0]), flags.options.root),
                    ...(flags.options.name ? { name: flags.options.name } : {}),
                    accommodations: (flags.options.accommodations ?? '').split(',').map(a => a.trim()).filter(Boolean),
                    ...(flags.options.out ? { out: resolve(flags.options.out) } : {}),
                    typst: 'typst' in flags.options,
                    brands: (flags.options.brand ?? '').split(',').map(m => m.trim()).filter(Boolean).map(m => resolve(m))
                }, out);
            }
            case 'export': {
                if (flags.positional[0] !== 'verona' || !flags.positional[1]) break;
                const file = resolve(flags.positional[1]);
                return await exportVerona(file, { root: rootFor(file, flags.options.root), out: resolve(flags.options.out ?? 'verona') }, out);
            }
            case 'import': {
                if (flags.positional[0] !== 'iqb' || !flags.positional[1]) break;
                return await importIqb(flags.positional.slice(1).map(p => resolve(p)), resolve(flags.options.out ?? '.'), out);
            }
        }
    } catch (e) {
        out.error(e instanceof Error ? e.message : String(e));
        return 2;
    }
    out.error(USAGE);
    return command === undefined || command === 'help' ? 0 : 2;
}

async function check(path: string, release: boolean, versions: boolean, out: Output): Promise<number> {
    if (!existsSync(path)) throw new Error(`Nicht gefunden: ${path}`);
    // Folder: check every file in it; single file: check it within its folder's workspace
    const file = statSync(path).isFile() ? path : undefined;
    const root = file ? rootFor(file) : path;
    const { documents, Item, problems, notes, find, workspaceLibraries, validate } = await load(root, file ? [file] : [], !file);
    // A library being developed in the workspace is checked like an ordinary file
    const checked = file ? [find(file)].filter(d => d !== undefined) : [...documents, ...workspaceLibraries];
    if (file) await validate(checked);
    const errors = report(checked, root, out, release) + libraryProblems(problems, out, notes);
    if (versions) {
        for (const document of checked) {
            // Dev bundle: items carry their document, so only those of this file are listed
            const { bundle } = compileDocument(Item, document, { dev: true });
            const items = bundle.items.filter(i => !i.instruction && i.src?.[0] === 0);
            if (items.length === 0) continue;
            out.log(relative(root, document.uri.fsPath));
            for (const item of items) out.log(describeAdaptation(adaptationReport(bundle, item.name)));
        }
    }
    out.log(errors === 0 ? `${checked.length} Datei(en) geprüft, keine Fehler.` : `${errors} Fehler.`);
    return errors === 0 ? 0 : 1;
}

const LEVEL_NAMES = { simple: 'Einfache Sprache', easy: 'Leichte Sprache' } as const;

/** Overview of one item as lines for the terminal. */
function describeAdaptation(r: AdaptationReport): string {
    const lines = [`  ${r.item}${r.title ? ` „${r.title}“` : ''}`];
    if (r.denied.length > 0) lines.push(`    ausgeschlossen: ${r.denied.map(a => ACCOMMODATION_NAMES[a] ?? a).join(', ')}${r.reason ? ` (${r.reason})` : ''}`);
    for (const level of r.levels) {
        if (level.total === 0) continue;
        const unchanged = level.unchanged.slice(0, 3).map(t => `„${t.length > 50 ? t.slice(0, 49) + '…' : t}“`).join(', ');
        lines.push(`    ${LEVEL_NAMES[level.level]}: ${level.adapted} von ${level.total} Texten angepasst`
            + (level.unchanged.length > 0 ? `; unverändert: ${unchanged}${level.unchanged.length > 3 ? ' …' : ''}` : ''));
    }
    if (r.graphics && r.graphics.total > 0) lines.push(`    Bildbeschreibungen: ${r.graphics.described} von ${r.graphics.total} Grafiken`);
    if (r.varies) lines.push('    Zahlen hängen von Anpassungen ab: diese Fassungen sind leichter oder schwerer');
    return lines.join('\n');
}

/**
 * Workspace root for a file: the given one, else the current folder if it contains the file, else the file's own
 * folder (instead of scanning e.g. the whole home or /tmp directory).
 */
function rootFor(file: string, given?: string): string {
    if (given !== undefined) return resolve(given);
    const cwd = process.cwd();
    return file.startsWith(cwd + sep) ? cwd : dirname(file);
}

/** Whether the document is the given file; compared via URI so spellings like c:\ and C:\ (Windows) match. */
function sameFile(document: LangiumDocument, file: string): boolean {
    return document.uri.toString() === URI.file(file).toString();
}

/** Formats like "Format Document" in the editor (indentation, line breaks; aligned cases are kept). */
async function format(paths: string[], checkOnly: boolean, out: Output): Promise<number> {
    const files = paths.flatMap(p => (statSync(p).isDirectory() ? itemFiles(p) : [p]));
    const { Item, find } = await load(paths.find(p => statSync(p).isDirectory()) ?? process.cwd(), files, false);
    let changed = 0;
    for (const file of files) {
        const document = find(file);
        if (!document) continue;
        if ((document.parseResult.parserErrors.length ?? 0) > 0) {
            out.error(`${relative(process.cwd(), file)}: Syntaxfehler, nicht formatiert`);
            changed++;
            continue;
        }
        const edits = await Item.lsp.Formatter!.formatDocument(document, {
            textDocument: { uri: document.uri.toString() },
            options: { tabSize: 2, insertSpaces: true }
        });
        const text = document.textDocument.getText();
        const formatted = TextDocument.applyEdits(document.textDocument, edits);
        if (formatted === text) continue;
        changed++;
        if (checkOnly) out.error(`${relative(process.cwd(), file)}: nicht formatiert`);
        else {
            writeFileSync(file, formatted);
            out.log(`${relative(process.cwd(), file)} formatiert`);
        }
    }
    if (checkOnly) {
        out.log(changed === 0 ? `${files.length} Datei(en) geprüft, alle sind formatiert.` : `${changed} von ${files.length} Datei(en) nicht formatiert.`);
        return changed === 0 ? 0 : 1;
    }
    return 0;
}

async function compile(file: string, options: { root: string; out: string; dev: boolean; noFeedback?: boolean; meta?: boolean; coding?: string; assets?: string }, out: Output): Promise<number> {
    if (options.coding !== undefined && options.coding !== 'separate') throw new Error(`Unbekannter Wert für --coding: '${options.coding}' (erlaubt: separate).`);
    if (options.coding && options.dev) throw new Error('--coding separate geht nur für Release-Bundles, nicht mit --dev.');
    const { documents, Item, problems, notes, libraries, validate } = await load(options.root, [file], false);
    const document = documents.find(d => sameFile(d, file));
    if (!document) throw new Error(`Datei nicht gefunden: ${file}`);
    await validate([document]);
    const result = compileDocument(Item, document, { dev: options.dev, noFeedback: options.noFeedback });
    const involved = documents.filter(d => result.documents.includes(d.uri.toString()));
    if (!options.dev) {
        // Release: every involved file must be free of errors
        let errors = report(involved, options.root, out) + libraryProblems(problems, out, notes);
        if (errors === 0) {
            // Errors only found while compiling (validation already reported the rest)
            result.errors.forEach(e => out.error(`Fehler: ${e.message}`));
            errors = result.errors.length;
        }
        if (errors > 0) {
            out.error(`Kein Bundle erzeugt: ${errors} Fehler.`);
            return 1;
        }
    }
    const missing = recordAssets(result.bundle, result.assets, options.assets);
    if (missing.length > 0) {
        missing.forEach(p => out.error(`${options.dev ? 'Warnung' : 'Fehler'}: Mediendatei '${p}' nicht gefunden.`));
        if (!options.dev) {
            out.error(`Kein Bundle erzeugt: ${missing.length} Mediendatei(en) fehlen.`);
            return 1;
        }
    }
    mkdirSync(options.out, { recursive: true });
    const target = join(options.out, basename(file).replace(/\.af$/, '') + (options.dev ? '.dev' : '') + '.bundle.json');
    const separate = options.coding ? separateCoding(result.bundle, sha256) : undefined;
    const json = serialize(separate?.bundle ?? result.bundle);
    writeFileSync(target, json);
    out.log(`${relative(process.cwd(), target)}  sha256:${sha256(json)}`);
    if (separate) {
        const codingFile = target.replace(/\.bundle\.json$/, '.coding.json');
        const codingJson = `${JSON.stringify(separate.coding)}\n`;
        writeFileSync(codingFile, codingJson);
        out.log(`  Kodierung: ${relative(process.cwd(), codingFile)}  sha256:${sha256(codingJson)}`);
    } else {
        // Separate checksum of the binding coding: feedback or text changes do not affect it
        out.log(`  Kodierung sha256:${sha256(JSON.stringify(result.bundle.codings))}`);
    }
    out.log(summary(result.bundle));
    if (options.meta) {
        // Metadata of exactly the items and booklets in this bundle, tied to it by its checksum
        const names = new Set([...result.bundle.items.map(i => i.name), ...(result.bundle.booklets ?? []).map(b => b.name)]);
        const entries = metadataEntries(Item, involved, options.root)
            .filter(e => names.has(e.name));
        const metaFile = target.replace(/\.bundle\.json$/, '.meta.json');
        writeFileSync(metaFile, `${JSON.stringify({ bundle: `sha256:${createHash('sha256').update(json).digest('hex')}`, entries }, null, 2)}\n`);
        out.log(`  Metadaten: ${relative(process.cwd(), metaFile)} (${entries.length})`);
    }
    // Bundled libraries depend on the version of this tool: name version and origin of each one used
    for (const name of result.documents.map(u => URI.parse(u)).filter(isLibraryUri).map(u => libraryName(u)!).sort()) {
        const library = libraries.get(name);
        if (library) out.log(`  Bibliothek ${name} ${library.version} (${library.package ?? name}, ${ORIGIN_NAMES[library.origin ?? 'bundled']})`);
    }
    if (options.assets && Object.keys(result.assets).length > 0) {
        out.log(`  ${Object.keys(result.assets).length} Mediendatei(en) in ${relative(process.cwd(), options.assets) || '.'}`);
    }
    return 0;
}

/**
 * Media: records hash, size and type in the bundle; with `copyTo` stores content-addressed copies there. Returns the
 * paths whose file is missing.
 */
function recordAssets(bundle: Bundle, assets: Record<string, string>, copyTo?: string): string[] {
    const missing: string[] = [];
    for (const [path, uri] of Object.entries(assets)) {
        const source = URI.parse(uri).fsPath;
        if (!existsSync(source)) {
            missing.push(path);
            continue;
        }
        const data = readFileSync(source);
        const info: AssetInfo = { hash: `sha256:${createHash('sha256').update(data).digest('hex')}`, size: data.length, type: mediaType(source) };
        (bundle.assets ??= {})[path] = info;
        if (copyTo) {
            mkdirSync(copyTo, { recursive: true });
            copyFileSync(source, join(copyTo, assetFileName(path, info)!));
        }
    }
    return missing;
}

/**
 * Testcenter workspace (from @answerfield/verona, loaded lazily): the player, units, booklet, logins and media in one
 * folder, ready to upload as a zip. Prints what the Testcenter cannot express.
 */
async function exportVerona(file: string, options: { root: string; out: string }, out: Output): Promise<number> {
    const verona = await loadOptional<VeronaExport>('@answerfield/verona/workspace').catch((e: { code?: string }) => {
        // installed but not built: out/ is missing
        if (e.code === 'ERR_MODULE_NOT_FOUND') return undefined;
        throw e;
    });
    const player = verona && veronaPlayerFile();
    if (!verona || !player) {
        out.error('Verona-Export nicht verfügbar: Das Paket @answerfield/verona ist nicht installiert oder nicht gebaut (npm run build -w @answerfield/verona).');
        return 1;
    }
    const { documents, Item, problems, notes, validate } = await load(options.root, [file], false);
    const document = documents.find(d => sameFile(d, file));
    if (!document) throw new Error(`Datei nicht gefunden: ${file}`);
    await validate([document]);
    const result = compileDocument(Item, document, { noFeedback: true });
    const involved = documents.filter(d => result.documents.includes(d.uri.toString()));
    // as in compile: errors found only while compiling, the rest was reported by validation
    let errors = report(involved, options.root, out, true) + libraryProblems(problems, out, notes);
    if (errors === 0) {
        result.errors.forEach(e => out.error(`Fehler: ${e.message}`));
        errors = result.errors.length;
    }
    const missing = errors === 0 ? recordAssets(result.bundle, result.assets, options.out) : [];
    missing.forEach(p => out.error(`Fehler: Mediendatei '${p}' nicht gefunden.`));
    if (errors + missing.length > 0) {
        out.error(`Kein Export: ${errors + missing.length} Fehler.`);
        return 1;
    }
    // The units carry no coding (the Testcenter would ship the solutions to the browser); it goes next to the folder
    const { bundle, coding } = separateCoding(result.bundle, sha256);
    const workspace = verona.veronaWorkspace(bundle, basename(file).replace(/\.af$/, ''), player.reference);
    mkdirSync(options.out, { recursive: true });
    const codingFile = `${options.out}.coding.json`;
    writeFileSync(codingFile, `${JSON.stringify(coding)}\n`);
    copyFileSync(player.path, join(options.out, basename(player.path)));
    for (const [name, content] of Object.entries(workspace.files)) writeFileSync(join(options.out, name), content);
    const units = Object.keys(workspace.files).filter(f => f.endsWith('.voud')).length;
    out.log(`${relative(process.cwd(), options.out) || '.'}: ${basename(player.path)}, ${units} Unit(s), Testheft, Logins (af-demo, af-test, af-review), ${Object.keys(workspace.media).length} Mediendatei(en)`);
    out.log(`  Kodierung: ${relative(process.cwd(), codingFile)} (nicht hochladen; kodiert wird mit af code)`);
    workspace.notes.forEach(n => out.log(`  Verloren: ${n}`));
    return 0;
}

/** The built player file of @answerfield/verona and its reference for unit XML (`<id>@<major>.<minor>`). */
function veronaPlayerFile(): { path: string; reference: string } | undefined {
    let dir: string;
    try {
        dir = join(dirname(createRequire(import.meta.url).resolve('@answerfield/verona/package.json')), 'dist');
    } catch {
        return undefined;
    }
    const name = existsSync(dir) ? readdirSync(dir).find(f => /^.+-\d+\.\d+\.html$/.test(f)) : undefined;
    const match = name && /^(.+)-(\d+\.\d+)\.html$/.exec(name);
    return match ? { path: join(dir, name), reference: `${match[1]}@${match[2]}` } : undefined;
}

/** Print version: compile (like `compile`), then Typst → PDF. The export package is loaded lazily here. */
async function pdf(file: string, options: { root: string; name?: string; accommodations: string[]; out?: string; typst: boolean; brands: string[] }, out: Output): Promise<number> {
    const typstExport = await loadOptional<TypstExport>('@answerfield/export-typst');
    if (!typstExport) {
        out.error('PDF-Export nicht verfügbar: Das Paket @answerfield/export-typst ist nicht installiert.');
        return 1;
    }
    const { documents, Item, validate } = await load(options.root, [file], false);
    const document = documents.find(d => sameFile(d, file));
    if (!document) throw new Error(`Datei nicht gefunden: ${file}`);
    await validate([document]);
    const result = compileDocument(Item, document, {});
    const involved = documents.filter(d => result.documents.includes(d.uri.toString()));
    const errors = report(involved, options.root, out, true) + result.errors.length;
    result.errors.forEach(e => out.error(`Fehler: ${e.message}`));
    if (errors > 0) {
        out.error(`Kein PDF erzeugt: ${errors} Fehler.`);
        return 1;
    }
    const { exportTypst, renderPdf } = typstExport;
    // Edition: prefix of the bundle checksum (as printed by `compile`), so a printout can be traced to its bundle
    const edition = createHash('sha256').update(serialize(result.bundle)).digest('hex').slice(0, 8);
    const readAsset = (path: string) => {
        const uri = result.assets[path];
        return uri && existsSync(URI.parse(uri).fsPath) ? readFileSync(URI.parse(uri).fsPath) : undefined;
    };
    const brands = options.brands.length > 0 ? options.brands : [undefined];
    if (options.out && brands.length > 1) throw new Error('--out nur mit einer Marke; ohne --out landet je Marke ein PDF neben der Datei.');
    for (const dir of brands) {
        const brand = dir ? readBrand(dir) : undefined;
        const typst = exportTypst(result.bundle, options.name, { accommodations: options.accommodations, edition, ...(brand ? { brand } : {}) });
        const pdfData = await renderPdf(typst, readAsset);
        const suffix = [dir ? basename(dir) : '', ...options.accommodations].filter(Boolean).map(s => `.${s}`).join('');
        const target = options.out ?? join(dirname(file), `${options.name ?? basename(file).replace(/\.af$/, '')}${suffix}.pdf`);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, pdfData);
        if (options.typst) writeFileSync(target.replace(/\.pdf$/, '') + '.typ', typst.source);
        out.log(`${relative(process.cwd(), target)}  ${Math.round(pdfData.length / 1024)} kB  Fassung ${edition}`);
        typst.notes.forEach(n => out.log(`  Hinweis: ${n}`));
    }
    return 0;
}

/** Reads a brand from a folder: brand.json with name, logo (file in the folder), header, footer, cover. */
function readBrand(dir: string) {
    const file = join(dir, 'brand.json');
    if (!existsSync(file)) throw new Error(`Keine Marke: ${relative(process.cwd(), file)} fehlt.`);
    const json = JSON.parse(readFileSync(file, 'utf8')) as { name?: unknown; logo?: unknown; header?: unknown; footer?: unknown; cover?: { fields?: unknown } };
    if (typeof json.name !== 'string' || json.name === '') throw new Error(`${relative(process.cwd(), file)}: "name" fehlt.`);
    const strings = (v: unknown, field: string) => {
        if (v === undefined) return undefined;
        if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) throw new Error(`${relative(process.cwd(), file)}: "${field}" ist eine Liste von Texten.`);
        return v as string[];
    };
    const logo = typeof json.logo === 'string' ? json.logo : undefined;
    if (logo && !existsSync(join(dir, logo))) throw new Error(`${relative(process.cwd(), file)}: Logo ${logo} nicht gefunden.`);
    const header = strings(json.header, 'header'), fields = strings(json.cover?.fields, 'cover.fields');
    return {
        name: json.name,
        ...(logo ? { logo: { name: basename(logo), data: readFileSync(join(dir, logo)) } } : {}),
        ...(header ? { header } : {}),
        ...(typeof json.footer === 'string' ? { footer: json.footer } : {}),
        ...(json.cover ? { cover: fields ? { fields } : {} } : {})
    };
}

const MEDIA_TYPES: Readonly<Record<string, string>> = {
    '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.webm': 'audio/webm',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp',
    '.pdf': 'application/pdf', '.mp4': 'video/mp4'
};

function mediaType(file: string): string {
    return MEDIA_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/** Stable, compact serialization: same source, same bytes. */
/** Metadata of the items and booklets of the documents, each with its file relative to `root`; by file, then in document order. */
function metadataEntries(services: Parameters<typeof metadataOf>[0], documents: LangiumDocument[], root: string): Array<{ file: string } & MetadataEntry> {
    const file = (d: LangiumDocument) => relative(root, d.uri.fsPath).split(sep).join('/');
    return [...documents].sort((a, b) => file(a).localeCompare(file(b)))
        .flatMap(d => metadataOf(services, d).map(entry => ({ file: file(d), ...entry })));
}

/** `af meta`: metadata of all items and booklets of a folder (or one file) as JSON; nothing on errors. */
/** Responses of one person for `af code`, possibly from a booklet. */
interface CodingInput {
    person: string;
    booklet?: string;
    responses: ResponseSet[];
    /** What could not be read for this person (e.g. a Testcenter row without our data part). */
    problems?: Array<{ item?: string; message: string }>;
}

/**
 * Codes responses with a coding file (`af compile --coding separate`). Items of a booklet without responses are coded
 * `not_reached`; questions for human coders without a judgment stay open. Writes codes, scores and open questions.
 */
function code(codingPath: string, files: string[], options: { out: string; judgments?: string }, out: Output): number {
    const codingText = readFileSync(codingPath, 'utf8');
    const coding = JSON.parse(codingText) as CodingFile;
    const problem = codingFileProblem(coding);
    if (problem) {
        out.error(`${relative(process.cwd(), codingPath)}: ${problem}`);
        return 1;
    }
    const judgments = options.judgments ? JSON.parse(readFileSync(options.judgments, 'utf8')) as Record<string, Record<string, Judgments>> : {};
    const inputs = files.flatMap(f => {
        const text = readFileSync(f, 'utf8');
        const fallback = basename(f).replace(/\.(json|csv)$/, '');
        return extname(f) === '.csv' ? testcenterInputs(parseCsv(text)) : codingInputs(JSON.parse(text), fallback);
    });
    const errors: Array<{ person: string; item?: string; message: string }> = [];
    let coded = 0, open = 0;
    const results = inputs.map(input => {
        input.problems?.forEach(p => errors.push({ person: input.person, ...p }));
        const responses = [...input.responses];
        // the Testcenter writes booklet ids in capitals
        const booklet = input.booklet === undefined ? undefined : coding.booklets?.find(b => b.name.toLowerCase() === input.booklet!.toLowerCase());
        if (input.booklet !== undefined && !booklet) errors.push({ person: input.person, message: `Testheft '${input.booklet}' steht nicht in der Kodierdatei.` });
        // Items never reached have no responses at all; those that could not be read are reported, not coded
        const unread = new Set(input.problems?.map(p => p.item));
        for (const item of booklet?.items ?? []) {
            if (!unread.has(item) && !responses.some(r => r.item === item)) responses.push({ item, variables: {}, accommodations: [] });
        }
        // in the order of the booklet, whatever order the input has (the Testcenter's report has its own)
        const order = (item: string) => booklet ? (booklet.items.indexOf(item) + 1 || Infinity) : 0;
        responses.sort((a, b) => order(a.item) - order(b.item));
        const items: CodingResult[] = [];
        for (const r of responses) {
            if (!coding.items.some(i => i.name === r.item)) {
                // instruction pages (units in the Testcenter) have no responses and no coding
                if (Object.keys(r.variables).length === 0) continue;
                errors.push({ person: input.person, item: r.item, message: 'Aufgabe steht nicht in der Kodierdatei.' });
                continue;
            }
            try {
                const result = codeResponses(coding, r, judgments[input.person]?.[r.item]);
                items.push(result);
                coded++;
                open += Object.values(result.variables).reduce((n, v) => n + (v.pending?.length ?? 0), 0);
            } catch (e) {
                errors.push({ person: input.person, item: r.item, message: e instanceof Error ? e.message : String(e) });
            }
        }
        return { person: input.person, ...(input.booklet !== undefined ? { booklet: input.booklet } : {}), items };
    });
    const report = { format: 'af-codes', version: coding.version, coding: `sha256:${sha256(codingText)}`, results, ...(errors.length > 0 ? { errors } : {}) };
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
    out.log(`${relative(process.cwd(), options.out)}: ${inputs.length} Person(en), ${coded} Aufgabe(n) kodiert, ${open} Frage(n) an Kodierende offen`);
    errors.forEach(e => out.error(`Fehler: ${e.person}${e.item ? `, ${e.item}` : ''}: ${e.message}`));
    return errors.length > 0 ? 1 : 0;
}

/**
 * Responses in a JSON file: results of the web assessment (`af-results`, person from its code), a response set or a
 * list of them (person from the file name), or a list of any of these.
 */
function codingInputs(value: unknown, fallback: string): CodingInput[] {
    if (Array.isArray(value) && value.length > 0 && value.every(isTestcenterRow)) return testcenterInputs(value);
    const isResponses = (v: unknown): v is ResponseSet => typeof v === 'object' && v !== null && 'item' in v && 'variables' in v;
    if (Array.isArray(value)) {
        return value.every(isResponses) ? [{ person: fallback, responses: value }] : value.flatMap(v => codingInputs(v, fallback));
    }
    if (isResponses(value)) return [{ person: fallback, responses: [value] }];
    const results = value as { format?: unknown; code?: unknown; booklet?: unknown; responses?: unknown };
    if (results?.format === 'af-results' && Array.isArray(results.responses)) {
        return [{
            person: typeof results.code === 'string' ? results.code : fallback,
            ...(typeof results.booklet === 'string' ? { booklet: results.booklet } : {}),
            responses: results.responses as ResponseSet[]
        }];
    }
    throw new Error(`${fallback}: weder Ergebnisse (af-results) noch Antworten noch ein Antwortbericht des Testcenters.`);
}

/** Row of the Testcenter's response report (`/workspace/<id>/report/response`, JSON or CSV): one unit of one login. */
interface TestcenterRow {
    loginname: string;
    code?: string;
    bookletname?: string;
    unitname: string;
    responses: Array<{ id: string; content: string }> | string;
}

function isTestcenterRow(v: unknown): v is TestcenterRow {
    return typeof v === 'object' && v !== null && 'loginname' in v && 'unitname' in v && 'responses' in v;
}

/**
 * Responses from the Testcenter's response report, one input per login (with its code, if any) and booklet. The
 * response set comes from our data part (`answerfield`), which the Verona player writes with the version parameters
 * and the item hash; the IQB responses alone lack both.
 */
function testcenterInputs(rows: TestcenterRow[]): CodingInput[] {
    const inputs = new Map<string, CodingInput>();
    for (const row of rows) {
        const person = row.code ? `${row.loginname}/${row.code}` : row.loginname;
        const key = `${person}\u0000${row.bookletname ?? ''}`;
        let input = inputs.get(key);
        if (!input) inputs.set(key, input = { person, ...(row.bookletname ? { booklet: row.bookletname } : {}), responses: [] });
        const parts = typeof row.responses === 'string' ? JSON.parse(row.responses || '[]') as Array<{ id: string; content: string }> : row.responses;
        const part = parts.find(p => p.id === 'answerfield');
        const responses = part ? (JSON.parse(part.content) as { responses?: ResponseSet }).responses : undefined;
        if (responses) input.responses.push(responses);
        // a unit opened but never reported has no data parts yet: nothing to code, as if not reached
        else if (parts.length > 0) {
            (input.problems ??= []).push({ item: row.unitname, message: 'ohne Antworten im Datenteil answerfield (anderer oder älterer Player?); nicht kodiert.' });
        }
    }
    return [...inputs.values()];
}

/** CSV as the Testcenter writes it: `;` between fields, `"` around them, `""` inside; the first row names the columns. */
function parseCsv(text: string): TestcenterRow[] {
    const rows: string[][] = [[]];
    let field = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
            if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
            else if (c === '"') quoted = false;
            else field += c;
        } else if (c === '"') quoted = true;
        else if (c === ';') { rows.at(-1)!.push(field); field = ''; }
        else if (c === '\n' || c === '\r') {
            if (c === '\r' && text[i + 1] === '\n') i++;
            rows.at(-1)!.push(field); field = '';
            rows.push([]);
        } else field += c;
    }
    if (field !== '' || rows.at(-1)!.length > 0) rows.at(-1)!.push(field);
    const [header, ...body] = rows.filter(r => r.length > 1 || (r[0] ?? '') !== '');
    if (!header?.includes('loginname') || !header.includes('unitname')) throw new Error('Kein Antwortbericht des Testcenters (Spalten loginname, unitname fehlen).');
    return body.map(r => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])) as unknown as TestcenterRow);
}

async function meta(path: string, outFile: string | undefined, out: Output): Promise<number> {
    if (!existsSync(path)) throw new Error(`Nicht gefunden: ${path}`);
    const file = statSync(path).isFile() ? path : undefined;
    const root = file ? rootFor(file) : path;
    const { documents, Item, problems, notes, validate } = await load(root, file ? [file] : [], false);
    const chosen = file ? documents.filter(d => sameFile(d, file)) : documents;
    await validate(chosen);
    const errors = report(chosen, root, out) + libraryProblems(problems, out, notes);
    if (errors > 0) {
        out.error(`Keine Metadaten geschrieben: ${errors} Fehler.`);
        return 1;
    }
    const entries = metadataEntries(Item, chosen, root);
    const json = JSON.stringify(entries, null, 2);
    if (outFile) {
        writeFileSync(outFile, `${json}\n`);
        out.log(`${relative(process.cwd(), outFile)}  ${entries.length} Einträge`);
    } else {
        out.log(json);
    }
    return 0;
}

export function serialize(bundle: Bundle): string {
    return JSON.stringify(bundle) + '\n';
}

function summary(bundle: Bundle): string {
    const items = bundle.items.filter(i => !i.instruction).length;
    const booklets = bundle.booklets?.map(b => b.name).join(', ');
    return `  ${items} Aufgabe(n), ${Object.keys(bundle.components).length} Komponente(n), ${bundle.codings.length} Kodierung(en)` +
        (booklets ? `, Testheft: ${booklets}` : '');
}

/** Converts IQB units through the optional import package; the CLI then writes option texts into the items. */
async function importIqb(paths: string[], target: string, out: Output): Promise<number> {
    const iqb = await loadOptional<IqbImport>('@answerfield/import-iqb');
    if (!iqb) {
        out.error('IQB-Import nicht verfügbar: Das Paket @answerfield/import-iqb ist nicht installiert.');
        return 1;
    }
    const { exitCode, itemFiles } = iqb.importFolder(paths, target, out);
    await optionsAsText(target, itemFiles);
    return exitCode;
}

/**
 * Files of a folder (recursive), skipping node_modules and hidden folders. Symbolic links are not followed (no
 * cycles); unreadable entries such as dangling links are skipped instead of aborting.
 */
function walk(dir: string, wanted: (name: string) => boolean): string[] {
    let entries: Dirent[];
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return [];
    }
    return entries.flatMap(entry => {
        if (entry.name === 'node_modules' || entry.name.startsWith('.') || entry.isSymbolicLink()) return [];
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return walk(path, wanted);
        return entry.isFile() && wanted(entry.name) ? [path] : [];
    });
}

/** Libraries the CLI brings along; a workspace or an installed package of the same name replaces one. */
const BUNDLED: readonly LibrarySource[] = [STD, GEOMETRY, MEDIA];

const ORIGIN_NAMES = { workspace: 'im Arbeitsbereich', installed: 'installiert', bundled: 'mitgeliefert' } as const;

/**
 * Prints problems with the libraries (e.g. two packages with one name) as errors and notes on the implicit ones
 * (e.g. std replaced from the workspace) as warnings; returns the number of errors.
 */
function libraryProblems(problems: readonly string[], out: Output, notes: readonly string[] = []): number {
    problems.forEach(p => out.error(`Fehler: ${p}`));
    notes.forEach(n => out.error(`Warnung: ${n}`));
    return problems.length;
}

/**
 * Loads the workspace below `root` plus `extra`: every file parsed and linked (references across files). With
 * `validate` every file is checked too; otherwise `validate(documents)` checks those documents and every workspace
 * document they reach through references, so compiling one booklet in a large workspace does not validate all of it.
 * Validate before compiling: the compiler reads the diagnostics (faulty statements become error nodes).
 */
async function load(root: string, extra: string[] = [], validate = true) {
    const found = findLibraries(root, BUNDLED);
    const { shared, Item } = createItemServices(NodeFileSystem, { libraries: found.libraries });
    registerCompilerChecks(Item);
    await loadBuiltinDocuments(shared);
    const libraries = librariesOf(shared);
    // The .af file of a library package is loaded as the library, never as an ordinary file
    const files = [...new Set([...itemFiles(root), ...extra])].filter(f => !libraries.hasFile(f));
    const documents: LangiumDocument[] = [];
    for (const file of files) {
        documents.push(await shared.workspace.LangiumDocuments.getOrCreateDocument(URI.file(file)));
    }
    await shared.workspace.DocumentBuilder.build(documents, { validation: validate });
    // Library documents by their file, for those the host read from disk
    const byFile = new Map(libraries.all().filter(l => l.path).map(l => [resolve(l.path!), shared.workspace.LangiumDocuments.getDocument(libraries.uri(l.name))!]));
    libraryPaths.clear();
    byFile.forEach((document, path) => libraryPaths.set(document, path));
    const workspaceLibraries = libraries.all().filter(l => l.origin === 'workspace' && l.path).map(l => byFile.get(resolve(l.path!))!);
    const find = (file: string) => documents.find(d => sameFile(d, file)) ?? byFile.get(resolve(file));
    // errors in the text of an installed or bundled library (those of the workspace are checked as files)
    const broken = [...libraryErrors(shared)].filter(([name]) => libraries.get(name)?.origin !== 'workspace')
        .flatMap(([name, errors]) => errors.map(e => `Bibliothek '${name}' (${libraries.get(name)?.package ?? name} ${libraries.get(name)?.version}), ${e}`));
    const byUri = new Map(documents.map(d => [d.uri.toString(), d]));
    const validateReached = async (chosen: LangiumDocument[]): Promise<void> => {
        const reached = new Set(chosen);
        const queue = [...chosen];
        for (let d = queue.pop(); d; d = queue.pop()) {
            for (const ref of d.references) {
                for (const target of 'items' in ref ? ref.items : [ref]) {
                    const next = byUri.get(target.$nodeDescription?.documentUri.toString() ?? '');
                    if (next && !reached.has(next)) {
                        reached.add(next);
                        queue.push(next);
                    }
                }
            }
        }
        await shared.workspace.DocumentBuilder.build([...reached], { validation: true });
    };
    return { documents, Item, libraries, problems: [...found.problems, ...broken], notes: found.notes, find, workspaceLibraries, validate: validateReached };
}

/** File of a library document (its URI is af-library:…), for messages. */
const libraryPaths = new Map<LangiumDocument, string>();

function itemFiles(dir: string): string[] {
    return walk(dir, name => name.endsWith('.af')).filter(f => !isLibrarySource(f));
}

/**
 * Prints errors and warnings; returns the error count. With `release`, missing media files count as errors (as when
 * producing a bundle or PDF).
 */
function report(documents: LangiumDocument[], root: string, out: Output, release = false): number {
    let errors = 0;
    for (const document of documents) {
        for (const d of document.diagnostics ?? []) {
            if (d.severity !== 1 && d.severity !== 2) continue;
            const error = d.severity === 1 || (release && (d.data as { code?: string } | undefined)?.code === IssueCodes.MissingMedia);
            if (error) errors++;
            const where = `${relative(root, libraryPaths.get(document) ?? document.uri.fsPath)}:${d.range.start.line + 1}:${d.range.start.character + 1}`;
            const text = `${where} ${error ? 'Fehler' : 'Warnung'}: ${typeof d.message === 'string' ? d.message : d.message.value}`;
            if (error) out.error(text); else out.log(text);
        }
    }
    return errors;
}

/** Imported codings compare choices by option text where the texts read well: greater == {"3/5"}. */
async function optionsAsText(root: string, files: string[]): Promise<void> {
    if (files.length === 0) return;
    const { documents, Item } = await load(root, files, false);
    for (const document of documents.filter(d => files.some(f => sameFile(d, f)))) {
        const edits = optionTextEdits(Item, document.parseResult.value).sort((a, b) => b.start - a.start);
        if (edits.length === 0) continue;
        let text = document.textDocument.getText();
        for (const e of edits) text = text.slice(0, e.start) + e.text + text.slice(e.end);
        writeFileSync(document.uri.fsPath, text);
    }
}

/** Options that take no value. */
function sha256(text: string): string {
    return createHash('sha256').update(text).digest('hex');
}

const SWITCHES = new Set(['dev', 'check', 'typst', 'no-feedback', 'release', 'versions', 'meta']);

/** Allowed options per command. */
const OPTIONS: Readonly<Record<string, string[]>> = {
    check: ['release', 'versions'],
    format: ['check'],
    compile: ['out', 'root', 'dev', 'assets', 'no-feedback', 'meta', 'coding'],
    code: ['out', 'judgments'],
    meta: ['out'],
    pdf: ['name', 'accommodations', 'out', 'root', 'typst', 'brand'],
    import: ['out'],
    export: ['out', 'root']
};

function parseFlags(args: string[]): { positional: string[]; options: Record<string, string> } {
    const positional: string[] = [];
    const options: Record<string, string> = {};
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg.startsWith('--')) {
            const name = arg.slice(2);
            const next = args[i + 1];
            if (SWITCHES.has(name) || next === undefined || next.startsWith('--')) options[name] = '';
            else { options[name] = next; i++; }
        } else {
            positional.push(arg);
        }
    }
    return { positional, options };
}
