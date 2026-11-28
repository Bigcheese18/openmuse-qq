// Text extraction from files posted in groups: Office zip-XML read in-process, PDF through pdftotext, plain text in
// UTF-8 or GB18030, and the <file>.txt cache the `new` command uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { cachedText, extractText, readZip } from '../src/extract.mjs';

const tempDir = t => { const dir = mkdtempSync(join(tmpdir(), 'omq-extract-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const has = command => { try { execFileSync('sh', ['-c', `command -v ${command}`], { stdio: 'ignore' }); return true; } catch { return false; } };

// A minimal zip writer (deflated entries), enough to build Office files for the tests.
function zip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content);
    const packed = deflateRawSync(data);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(data), 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8); entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc32(data), 16); entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28); entry.writeUInt32LE(offset, 42);
    parts.push(local, nameBytes, packed);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  const count = Object.keys(entries).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const docx = zip({
  '[Content_Types].xml': '<Types/>',
  'word/document.xml': `<?xml version="1.0"?><w:document ${W}><w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>实验三 运算放大器</w:t></w:r></w:p>
    <w:p><w:r><w:t xml:space="preserve">请于 12 月 7 日 </w:t></w:r><w:proofErr w:type="spellStart"/><w:r><w:t>23:59</w:t></w:r><w:r><w:tab/><w:t>前提交</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>姓名</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>学号</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>张三</w:t></w:r></w:p></w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>
    <w:p/><w:p/><w:p><w:r><w:t>注意 &amp; 事项：&lt;不要迟交&gt;</w:t><w:br/><w:t>第二行</w:t></w:r></w:p>
  </w:body></w:document>`,
});
const xlsx = zip({
  'xl/workbook.xml': '<workbook><sheets><sheet name="值日表" sheetId="1" r:id="rId1"/><sheet name="空表" sheetId="2" r:id="rId2"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="worksheet" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
  'xl/sharedStrings.xml': '<sst><si><t>日期</t></si><si><t>姓名</t></si><si><r><t>张</t></r><r><t xml:space="preserve">三</t></r></si></sst>',
  'xl/worksheets/sheet1.xml': `<worksheet><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
    <row r="2"><c r="A2"><v>46357</v></c><c r="C2" t="s"><v>2</v></c><c r="D2" s="1"/></row>
    <row r="3"><c r="A3" t="inlineStr"><is><t>备注 &amp; 说明</t></is></c><c r="B3" t="b"><v>1</v></c></row>
    <row r="4"><c r="A4" s="2"/></row>
  </sheetData></worksheet>`,
  'xl/worksheets/sheet2.xml': '<worksheet><sheetData/></worksheet>',
});
const pptx = zip({
  'ppt/presentation.xml': '<p:presentation/>',
  'ppt/slides/slide10.xml': '<p:sld><a:p><a:r><a:t>最后一页</a:t></a:r></a:p></p:sld>',
  'ppt/slides/slide2.xml': '<p:sld><a:p><a:r><a:t>班会安排</a:t></a:r></a:p><a:p><a:r><a:t>周五 19:00</a:t></a:r><a:br/><a:r><a:t>301 教室</a:t></a:r></a:p></p:sld>',
});

// A one-page PDF with a correct cross-reference table.
function pdf(text) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const stream = `BT /F1 18 Tf 20 100 Td (${text}) Tj ET`;
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => { const at = out.length; out += `${index + 1} 0 obj\n${body}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}`;
  return out + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}

test('Word: paragraphs per line, table rows with tab-separated cells, entities decoded', t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, '要求.docx'), docx);
  assert.equal(extractText(join(dir, '要求.docx')).text, '实验三 运算放大器\n请于 12 月 7 日 23:59\t前提交\n姓名\t学号\n张三\n\n注意 & 事项：<不要迟交>\n第二行');
});

test('Excel: every sheet under its name, cells in their columns, shared and inline strings, booleans', t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, '值日表.xlsx'), xlsx);
  assert.equal(extractText(join(dir, '值日表.xlsx')).text, '【值日表】\n日期\t姓名\n46357\t\t张三\n备注 & 说明\tTRUE\n\n【空表】');
});

test('PowerPoint: slides in number order, each headed by its number', t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, '班会.pptx'), pptx);
  assert.equal(extractText(join(dir, '班会.pptx')).text, '【第 2 页】\n班会安排\n周五 19:00\n301 教室\n\n【第 10 页】\n最后一页');
});

test('plain text in UTF-8, UTF-8 with BOM or GB18030; HTML without its tags', t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'a.txt'), '周五开班会\r\n地点 301');
  writeFileSync(join(dir, 'b.txt'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('名单')]));
  writeFileSync(join(dir, 'c.csv'), new Uint8Array([0xd6, 0xdc, 0xce, 0xe5, 0x2c, 0xb0, 0xe0, 0xbb, 0xe1])); // 周五,班会 in GB18030
  writeFileSync(join(dir, 'd.html'), '<html><style>p{}</style><p>报名&amp;截止</p><p>周三</p></html>');
  assert.deepEqual(['a.txt', 'b.txt', 'c.csv', 'd.html'].map(name => extractText(join(dir, name)).text), ['周五开班会\n地点 301', '名单', '周五,班会', '报名&截止\n周三']);
});

test('PDF through pdftotext', { skip: !has('pdftotext') && 'pdftotext is not installed' }, t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'notice.pdf'), pdf('Submit the report by Friday'));
  assert.equal(extractText(join(dir, 'notice.pdf')).text, 'Submit the report by Friday');
});

test('files without text say why instead of failing', t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, '课件.zip'), zip({ 'a.txt': 'x' }));
  writeFileSync(join(dir, '坏的.docx'), 'not a zip');
  writeFileSync(join(dir, '空的.docx'), zip({ 'word/document.xml': `<w:document ${W}><w:body><w:p/></w:body></w:document>` }));
  writeFileSync(join(dir, '旧的.doc'), 'old word');
  assert.match(extractText(join(dir, '课件.zip')).error, /\.zip文件不提取文字/);
  assert.match(extractText(join(dir, '坏的.docx')).error, /不是有效的 zip/);
  assert.match(extractText(join(dir, '空的.docx')).error, /没有可提取的文字/);
  assert.match(extractText(join(dir, 'missing.txt')).error, /没能提取文字/);
  // Neither LibreOffice nor catdoc on the PATH: the message names what to install.
  const path = process.env.PATH;
  process.env.PATH = join(dir, 'no-tools');
  try { assert.match(extractText(join(dir, '旧的.doc')).error, /catdoc/); } finally { process.env.PATH = path; }
  assert.throws(() => readZip(Buffer.from('PK')), /zip/);
});

test('cachedText extracts once into <file>.txt; a UTF-8 text file is its own text', t => {
  const dir = tempDir(t);
  const file = join(dir, '要求.docx');
  writeFileSync(file, docx);
  const first = cachedText(file);
  assert.equal(first.textPath, `${file}.txt`);
  assert.equal(readFileSync(`${file}.txt`, 'utf8'), `${first.text}\n`);
  writeFileSync(file, 'changed');
  assert.equal(cachedText(file).text, first.text, 'the cache is used');
  mkdirSync(join(dir, 'plain'));
  writeFileSync(join(dir, 'plain', '通知.txt'), '周五开班会');
  assert.deepEqual(cachedText(join(dir, 'plain', '通知.txt')), { textPath: join(dir, 'plain', '通知.txt'), text: '周五开班会' });
  assert.equal(existsSync(join(dir, 'plain', '通知.txt.txt')), false);
});
