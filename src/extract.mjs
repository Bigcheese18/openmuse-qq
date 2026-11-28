// The text inside a file posted in a group, so Muse can read a notice that came as a document:
//   Word / Excel / PowerPoint (.docx .xlsx .pptx): read from the XML inside the zip, with Node's zlib only;
//   PDF: pdftotext (poppler-utils);
//   old Office formats (.doc .xls .ppt): converted by LibreOffice when it is installed (the most faithful), otherwise
//   catdoc, xls2csv, catppt (the small catdoc package);
//   plain text (.txt .md .csv …): UTF-8, or GB18030 for files saved by Chinese Windows.
// Pictures, archives and scanned documents give no text: Muse opens those files directly.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const MAX_CHARS = 200000;
const MAX_INPUT = 64 * 1024 * 1024;
const MAX_XML = 64 * 1024 * 1024;
const PLAIN = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.log', '.ini', '.yaml', '.yml', '.xml']);
const MARKUP = new Set(['.html', '.htm']);
const OOXML = { '.doc': '.docx', '.xls': '.xlsx', '.ppt': '.pptx' };
const TOOLS = {
  '.pdf': ['pdftotext', path => ['-layout', '-enc', 'UTF-8', path, '-'], 'poppler-utils'],
  '.doc': ['catdoc', path => ['-d', 'utf-8', '-w', path], 'catdoc'],
  '.xls': ['xls2csv', path => ['-d', 'utf-8', path], 'catdoc'],
  '.ppt': ['catppt', path => ['-d', 'utf-8', path], 'catdoc'],
};

const entity = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescapeXml = text => text.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (_, name) => (name[0] === '#'
  ? String.fromCodePoint(name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1))) : entity[name.toLowerCase()]));

// Just enough of the zip format for Office files: the central directory, stored or deflated entries, no zip64.
export function readZip(buffer) {
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error('不是有效的 zip 文件');
  const entries = new Map();
  let offset = buffer.readUInt32LE(end + 16);
  for (let n = buffer.readUInt16LE(end + 10); n > 0; n--) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('zip 目录损坏');
    const nameLength = buffer.readUInt16LE(offset + 28);
    entries.set(buffer.toString('utf8', offset + 46, offset + 46 + nameLength), {
      method: buffer.readUInt16LE(offset + 10), compressed: buffer.readUInt32LE(offset + 20), local: buffer.readUInt32LE(offset + 42),
    });
    offset += 46 + nameLength + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
  }
  return {
    names: [...entries.keys()],
    read(name) {
      const entry = entries.get(name);
      if (!entry) return null;
      if (buffer.readUInt32LE(entry.local) !== 0x04034b50) throw new Error('zip 条目损坏');
      const start = entry.local + 30 + buffer.readUInt16LE(entry.local + 26) + buffer.readUInt16LE(entry.local + 28);
      const data = buffer.subarray(start, start + entry.compressed);
      if (entry.method === 0) return data.toString('utf8');
      if (entry.method === 8) return inflateRawSync(data, { maxOutputLength: MAX_XML }).toString('utf8');
      throw new Error(`不支持的 zip 压缩方式 ${entry.method}`);
    },
  };
}

// Word: paragraphs on their own lines; a table row on one line, its cells separated by tabs.
export function docxText(xml) {
  let out = '';
  let cell = 0;
  const pattern = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/>|<(\/?)w:(p|tc|tr)\b[^>]*?(\/?)>/g;
  for (const [, text, breakTag, closing, tag, selfClosing] of xml.matchAll(pattern)) {
    if (text !== undefined) out += unescapeXml(text);
    else if (breakTag) out += breakTag === 'tab' ? '\t' : '\n';
    else if (tag === 'tc') { if (closing) { cell = Math.max(0, cell - 1); out = out.replace(/ $/, '') + '\t'; } else if (!selfClosing) cell++; }
    else if (tag === 'tr') { if (closing) out = out.replace(/\t$/, '') + '\n'; }
    else if (closing || selfClosing) out += cell ? ' ' : '\n';
  }
  return out;
}

function wordText(zip) {
  const parts = ['word/document.xml', 'word/footnotes.xml', 'word/endnotes.xml'].map(name => zip.read(name)).filter(Boolean);
  if (!parts.length) throw new Error('不是 Word 文档');
  return parts.map(docxText).join('\n');
}

const slideNumber = name => Number(name.match(/(\d+)\.xml$/)?.[1] ?? 0);
function slidesText(zip) {
  const slides = zip.names.filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name)).sort((a, b) => slideNumber(a) - slideNumber(b));
  if (!slides.length) throw new Error('不是 PowerPoint 文件');
  return slides.map(name => {
    let out = '';
    for (const [, text, tag] of zip.read(name).matchAll(/<a:t>([^<]*)<\/a:t>|<(\/a:p|a:br)\b[^>]*>/g)) out += text !== undefined ? unescapeXml(text) : '\n';
    return `【第 ${slideNumber(name)} 页】\n${out.trim()}`;
  }).join('\n\n');
}

// Excel: each sheet under its name, one row per line, cells separated by tabs (empty cells kept, so columns line up).
const column = ref => [...(ref.match(/^[A-Z]+/)?.[0] ?? '')].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
const attribute = (attrs, name) => attrs.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
const runs = xml => [...xml.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map(match => unescapeXml(match[1])).join('');
function sheetsText(zip) {
  const workbook = zip.read('xl/workbook.xml');
  if (!workbook) throw new Error('不是 Excel 文件');
  const shared = [...(zip.read('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(match => runs(match[1]));
  const targets = new Map([...(zip.read('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b([^>]*)\/?>/g)]
    .map(([, attrs]) => [attribute(attrs, 'Id'), attribute(attrs, 'Target')]));
  const out = [];
  for (const [, attrs] of workbook.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const target = targets.get(attribute(attrs, 'r:id'));
    if (!target) continue;
    const xml = zip.read(target.startsWith('/') ? target.slice(1) : `xl/${target}`);
    if (!xml) continue;
    const rows = [];
    for (const [, row] of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const [, cellAttrs, body = ''] of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const type = attribute(cellAttrs, 't');
        const raw = body.match(/<v>([^<]*)<\/v>/)?.[1];
        const value = type === 's' ? shared[Number(raw)] ?? '' : type === 'inlineStr' ? runs(body) : type === 'b' ? (raw === '1' ? 'TRUE' : 'FALSE') : unescapeXml(raw ?? '');
        const at = column(attribute(cellAttrs, 'r') ?? '') - 1;
        if (at >= 0 && at < 1000) cells[at] = value.replace(/\s+/g, ' ');
        else cells.push(value.replace(/\s+/g, ' '));
      }
      const line = Array.from(cells, value => value ?? '').join('\t').replace(/\t+$/, '');
      if (line.trim()) rows.push(line);
    }
    out.push(`【${unescapeXml(attribute(attrs, 'name') ?? '工作表')}】\n${rows.join('\n')}`);
  }
  return out.join('\n\n');
}

export function decodeText(bytes) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return bytes.subarray(3).toString('utf8');
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder('gb18030').decode(bytes); }
}

function runTool([command, args, pkg], path) {
  const result = spawnSync(command, args(path), { encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  if (result.error?.code === 'ENOENT') throw new Error(`读这种文件要先安装 ${command}（apt 包 ${pkg}，scripts/install.sh 会装）`);
  if (result.error) throw new Error(`${command} 没能读取：${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} 没能读取：${(result.stderr || '').trim().split('\n')[0].slice(0, 120) || `退出码 ${result.status}`}`);
  return result.stdout;
}

// LibreOffice turns an old Office file into its zip-XML version, read the same way as one sent that way.
// Its own profile directory, so a LibreOffice already open on the machine does not get in the way.
function viaLibreOffice(path, ext) {
  const dir = mkdtempSync(join(tmpdir(), 'openmuse-office-'));
  try {
    const result = spawnSync('soffice', ['--headless', '--norestore', `-env:UserInstallation=file://${dir}/profile`,
      '--convert-to', OOXML[ext].slice(1), '--outdir', dir, path], { timeout: 90000, stdio: 'ignore' });
    const converted = join(dir, basename(path, extname(path)) + OOXML[ext]);
    if (result.error || !existsSync(converted)) return undefined;
    return ooxmlText(OOXML[ext], readFileSync(converted));
  } catch { return undefined; } finally { rmSync(dir, { recursive: true, force: true }); }
}

const ooxmlText = (ext, bytes) => ({ '.docx': wordText, '.pptx': slidesText, '.xlsx': sheetsText })[ext](readZip(bytes));

const tidy = text => text.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

// { text } or { error }. Never throws.
export function extractText(path) {
  const ext = extname(path).toLowerCase();
  try {
    if (statSync(path).size > MAX_INPUT) return { error: '文件太大，没有提取文字' };
    let text;
    if (PLAIN.has(ext)) text = decodeText(readFileSync(path));
    else if (MARKUP.has(ext)) text = unescapeXml(decodeText(readFileSync(path)).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
      .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, '\n').replace(/<[^>]+>/g, ''));
    else if (['.docx', '.pptx', '.xlsx'].includes(ext)) text = ooxmlText(ext, readFileSync(path));
    else if (OOXML[ext]) text = viaLibreOffice(path, ext)?.trim() || runTool(TOOLS[ext], path);
    else if (TOOLS[ext]) text = runTool(TOOLS[ext], path);
    else return { error: `${ext || '没有扩展名的'}文件不提取文字，需要时直接打开` };
    text = tidy(text);
    if (!text) return { error: '没有可提取的文字（可能是扫描件或只有图片），直接打开文件看' };
    return { text: text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n……（后面还有，没有提取）` : text };
  } catch (error) {
    return { error: `没能提取文字：${error.message}` };
  }
}

// The text of a saved file, cached next to it as <file>.txt so it is extracted only once.
// A UTF-8 text file is its own text. Returns { textPath, text } or { error }.
export function cachedText(path) {
  const cache = `${path}.txt`;
  if (existsSync(cache)) return { textPath: cache, text: readFileSync(cache, 'utf8').replace(/\n$/, '') };
  const result = extractText(path);
  if (result.error) return result;
  if (PLAIN.has(extname(path).toLowerCase()) && result.text === tidy(readFileSync(path, 'utf8'))) return { textPath: path, text: result.text };
  writeFileSync(cache, result.text + '\n');
  return { textPath: cache, text: result.text };
}
