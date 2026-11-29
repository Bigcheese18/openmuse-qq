// A screenshot of the virtual display, for logging in without VNC: `xwd -root` dumps the screen in X's XWD format and
// this turns it into a PNG the assistant can show the user, who scans the QR code on it with the phone QQ camera.
// No npm dependencies: XWD is a fixed header plus raw pixels, PNG is zlib-deflated rows.
import { deflateSync } from 'node:zlib';

const HEADER_FIELDS = ['headerSize', 'fileVersion', 'pixmapFormat', 'pixmapDepth', 'width', 'height', 'xoffset', 'byteOrder',
  'bitmapUnit', 'bitmapBitOrder', 'bitmapPad', 'bitsPerPixel', 'bytesPerLine', 'visualClass', 'redMask', 'greenMask', 'blueMask',
  'bitsPerRgb', 'colormapEntries', 'ncolors', 'windowWidth', 'windowHeight', 'windowX', 'windowY', 'windowBorderWidth'];
const Z_PIXMAP = 2;
const LSB_FIRST = 0;
const COLOR_SIZE = 12; // pixel (32 bits), red/green/blue (16 bits each), flags, pad

// Turns one channel mask (0xff0000, 0xf800 …) into a function from a pixel value to 0..255.
function channel(mask) {
  if (!mask) return () => 0;
  let shift = 0;
  while (!((mask >>> shift) & 1)) shift++;
  const max = mask >>> shift;
  return pixel => Math.round((((pixel & mask) >>> shift) * 255) / max);
}

// XWD (the header is always big-endian; the pixels follow `byteOrder`) → { width, height, rgb } with 3 bytes per pixel.
export function decodeXwd(buffer) {
  if (buffer.length < HEADER_FIELDS.length * 4) throw new Error('截屏数据太短，不是 XWD 格式');
  const h = Object.fromEntries(HEADER_FIELDS.map((name, i) => [name, buffer.readUInt32BE(i * 4)]));
  if (h.fileVersion !== 7) throw new Error(`不认识的 XWD 版本 ${h.fileVersion}`);
  if (h.pixmapFormat !== Z_PIXMAP) throw new Error(`只支持 ZPixmap 格式的截屏（这次是 ${h.pixmapFormat}）`);
  if (![8, 16, 24, 32].includes(h.bitsPerPixel)) throw new Error(`不支持每像素 ${h.bitsPerPixel} 位的截屏`);
  const { width, height, bytesPerLine, bitsPerPixel } = h;
  const colorsAt = h.headerSize;
  const pixelsAt = colorsAt + h.ncolors * COLOR_SIZE;
  if (buffer.length < pixelsAt + bytesPerLine * height) throw new Error('截屏数据不完整');

  // PseudoColor and friends store an index into the colormap; TrueColor / DirectColor pack the channels by mask.
  const indexed = !(h.redMask || h.greenMask || h.blueMask);
  const colormap = new Map();
  if (indexed) {
    for (let i = 0; i < h.ncolors; i++) {
      const at = colorsAt + i * COLOR_SIZE;
      colormap.set(buffer.readUInt32BE(at), [buffer.readUInt16BE(at + 4) >> 8, buffer.readUInt16BE(at + 6) >> 8, buffer.readUInt16BE(at + 8) >> 8]);
    }
  }
  const [red, green, blue] = [channel(h.redMask), channel(h.greenMask), channel(h.blueMask)];
  const bytes = bitsPerPixel / 8;
  const little = h.byteOrder === LSB_FIRST;
  const read = at => {
    let value = 0;
    for (let i = 0; i < bytes; i++) value += buffer[at + (little ? i : bytes - 1 - i)] * 2 ** (8 * i);
    return value;
  };

  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    const row = pixelsAt + y * bytesPerLine;
    for (let x = 0; x < width; x++) {
      const pixel = read(row + x * bytes);
      const out = (y * width + x) * 3;
      if (indexed) {
        const [r, g, b] = colormap.get(pixel) ?? [0, 0, 0];
        rgb[out] = r; rgb[out + 1] = g; rgb[out + 2] = b;
      } else {
        rgb[out] = red(pixel); rgb[out + 1] = green(pixel); rgb[out + 2] = blue(pixel);
      }
    }
  }
  return { width, height, rgb };
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

// 8-bit RGB PNG, every row unfiltered.
export function encodePng({ width, height, rgb }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export const xwdToPng = buffer => encodePng(decodeXwd(buffer));
