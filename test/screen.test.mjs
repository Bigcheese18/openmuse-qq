// `qr`: the XWD screenshot of the virtual display turned into a PNG, so the QR code can be scanned without VNC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inflateSync } from 'node:zlib';
import { decodeXwd, encodePng, xwdToPng } from '../src/screen.mjs';

const main = resolve(import.meta.dirname, '../src/main.mjs');

// A minimal XWD file: big-endian header, window name, colormap, then the pixel rows (each padded to `pad` bytes).
function xwd({ width, height, bitsPerPixel, byteOrder, masks = [0, 0, 0], colors = [], pixels, pad = 4 }) {
  const name = Buffer.from('xwdump\0');
  const headerSize = 100 + name.length;
  const bytes = bitsPerPixel / 8;
  const bytesPerLine = Math.ceil((width * bytes) / pad) * pad;
  const fields = [headerSize, 7, 2, bitsPerPixel === 32 ? 24 : bitsPerPixel, width, height, 0, byteOrder, 32, byteOrder, 32,
    bitsPerPixel, bytesPerLine, masks.some(Boolean) ? 4 : 3, ...masks, 8, 256, colors.length, width, height, 0, 0, 0];
  const header = Buffer.alloc(100);
  fields.forEach((value, i) => header.writeUInt32BE(value, i * 4));
  const colormap = Buffer.alloc(colors.length * 12);
  colors.forEach(([pixel, r, g, b], i) => {
    colormap.writeUInt32BE(pixel, i * 12);
    colormap.writeUInt16BE(r * 257, i * 12 + 4);
    colormap.writeUInt16BE(g * 257, i * 12 + 6);
    colormap.writeUInt16BE(b * 257, i * 12 + 8);
  });
  const data = Buffer.alloc(bytesPerLine * height);
  pixels.forEach((value, i) => {
    const at = Math.floor(i / width) * bytesPerLine + (i % width) * bytes;
    for (let k = 0; k < bytes; k++) data[at + (byteOrder === 0 ? k : bytes - 1 - k)] = Math.floor(value / 2 ** (8 * k)) & 0xff;
  });
  return Buffer.concat([header, name, colormap, data]);
}

// Reads the PNG back: checks the signature and chunk CRCs and returns { width, height, rgb } of an unfiltered RGB image.
function readPng(png) {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let at = 8, ihdr = null;
  const idat = [];
  const types = [];
  while (at < png.length) {
    const length = png.readUInt32BE(at);
    const type = png.toString('ascii', at + 4, at + 8);
    const data = png.subarray(at + 8, at + 8 + length);
    types.push(type);
    if (type === 'IHDR') ihdr = data;
    if (type === 'IDAT') idat.push(data);
    at += 12 + length;
  }
  assert.deepEqual(types, ['IHDR', 'IDAT', 'IEND']);
  const width = ihdr.readUInt32BE(0), height = ihdr.readUInt32BE(4);
  assert.deepEqual([ihdr[8], ihdr[9]], [8, 2]);
  const raw = inflateSync(Buffer.concat(idat));
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    assert.equal(raw[y * (width * 3 + 1)], 0, 'rows are unfiltered');
    raw.copy(rgb, y * width * 3, y * (width * 3 + 1) + 1, (y + 1) * (width * 3 + 1));
  }
  return { width, height, rgb };
}
const pixelsOf = rgb => Array.from({ length: rgb.length / 3 }, (_, i) => [rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2]]);

test('screen: 32-bit TrueColor, least significant byte first (what Xvfb at depth 24 gives)', () => {
  const pixels = [0xff0000, 0x00ff00, 0x0000ff, 0xffffff, 0x000000, 0x123456];
  const shot = decodeXwd(xwd({ width: 3, height: 2, bitsPerPixel: 32, byteOrder: 0, masks: [0xff0000, 0xff00, 0xff], pixels }));
  assert.deepEqual([shot.width, shot.height], [3, 2]);
  assert.deepEqual(pixelsOf(shot.rgb), [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255], [0, 0, 0], [0x12, 0x34, 0x56]]);
});

test('screen: 16-bit 565, most significant byte first, rows padded', () => {
  const pixels = [0xf800, 0x07e0, 0x001f, 0xffff, 0x0000];
  const shot = decodeXwd(xwd({ width: 5, height: 1, bitsPerPixel: 16, byteOrder: 1, masks: [0xf800, 0x07e0, 0x001f], pixels }));
  assert.deepEqual(pixelsOf(shot.rgb), [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255], [0, 0, 0]]);
});

test('screen: 8-bit indexed colors come from the colormap', () => {
  const colors = [[0, 0, 0, 0], [1, 255, 255, 255], [7, 200, 100, 50]];
  const shot = decodeXwd(xwd({ width: 2, height: 2, bitsPerPixel: 8, byteOrder: 0, colors, pixels: [1, 0, 7, 9] }));
  assert.deepEqual(pixelsOf(shot.rgb), [[255, 255, 255], [0, 0, 0], [200, 100, 50], [0, 0, 0]]);
});

test('screen: PNG round trip', () => {
  const image = { width: 4, height: 3, rgb: Buffer.from(Array.from({ length: 36 }, (_, i) => (i * 7) % 256)) };
  const back = readPng(encodePng(image));
  assert.deepEqual([back.width, back.height], [4, 3]);
  assert.deepEqual([...back.rgb], [...image.rgb]);
  const png = xwdToPng(xwd({ width: 1, height: 1, bitsPerPixel: 32, byteOrder: 0, masks: [0xff0000, 0xff00, 0xff], pixels: [0xabcdef] }));
  assert.deepEqual([...readPng(png).rgb], [0xab, 0xcd, 0xef]);
});

test('screen: refuses what is not a usable XWD dump', () => {
  assert.throws(() => decodeXwd(Buffer.alloc(10)), /太短/);
  const good = xwd({ width: 2, height: 2, bitsPerPixel: 32, byteOrder: 0, masks: [0xff0000, 0xff00, 0xff], pixels: [1, 2, 3, 4] });
  const badVersion = Buffer.from(good); badVersion.writeUInt32BE(6, 4);
  assert.throws(() => decodeXwd(badVersion), /版本/);
  assert.throws(() => decodeXwd(good.subarray(0, good.length - 1)), /不完整/);
});

test('qr: writes the screenshot as a PNG and says whether QQ is waiting for a login', { skip: process.platform === 'win32' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'omq-qr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A stand-in for `xwd -root`: prints a 2x1 screen and records the display it was asked for.
  writeFileSync(join(dir, 'shot.xwd'), xwd({ width: 2, height: 1, bitsPerPixel: 32, byteOrder: 0, masks: [0xff0000, 0xff00, 0xff], pixels: [0xff0000, 0x0000ff] }));
  writeFileSync(join(dir, 'xwd'), `#!/bin/sh\necho "$@" > "${join(dir, 'args')}"\ncat "${join(dir, 'shot.xwd')}"\n`);
  chmodSync(join(dir, 'xwd'), 0o755);
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ state: 'waiting_login' }));
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const run = spawnSync(process.execPath, [main, 'qr', '--data', dir, '--display', ':42', '--config', join(dir, 'none.json')], { env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const [path, state] = run.stdout.trim().split('\n');
  assert.equal(path, join(dir, 'qr.png'));
  assert.match(state, /^# state=waiting_login（等待扫码/);
  assert.equal(readFileSync(join(dir, 'args'), 'utf8').trim(), '-root -silent -display :42');
  assert.deepEqual(pixelsOf(readPng(readFileSync(path)).rgb), [[255, 0, 0], [0, 0, 255]]);

  // No xwd at all: says what to install instead of a stack trace.
  const bare = spawnSync(process.execPath, [main, 'qr', '--data', dir, '--config', join(dir, 'none.json')], { env: { ...process.env, PATH: dir.replace(/[^/]+$/, 'nothing-here') }, encoding: 'utf8' });
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /缺少 xwd/);
  assert.ok(existsSync(path));
});
