// Run with: node --test test/
const test = require('node:test');
const assert = require('node:assert');
const { strip, detectFormat } = require('../js/scrub.js');
const { makeZip, crc32 } = require('../js/zip.js');

const enc = (s) => Array.from(Buffer.from(s, 'latin1'));
const u8 = (...parts) => new Uint8Array(parts.flat());
const has = (bytes, str) => Buffer.from(bytes).includes(Buffer.from(str, 'latin1'));

function jpegSeg(marker, payload) {
  const len = payload.length + 2;
  return [0xff, marker, len >> 8, len & 0xff, ...payload];
}

function exifWithOrientation(o) {
  // little-endian TIFF, 2 entries: Software + Orientation
  return [
    ...enc('Exif\0\0'), 0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x02, 0x00,
    0x31, 0x01, 0x02, 0x00, 0x04, 0x00, 0x00, 0x00, ...enc('AI\0\0'),
    0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, o, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ];
}

function makeJpeg() {
  return u8(
    [0xff, 0xd8],
    jpegSeg(0xe0, enc('JFIF\0\x01\x01\0\0\x01\0\x01\0\0')),
    jpegSeg(0xe1, exifWithOrientation(6)),
    jpegSeg(0xe1, enc('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta Iptc4xmpExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"/>')),
    jpegSeg(0xe2, enc('ICC_PROFILE\0\x01\x01fakeprofile')),
    jpegSeg(0xeb, enc('JP\0\x01jumbc2pa.manifest Adobe Firefly')),
    jpegSeg(0xeb, enc('JP\0\x02jumbc2pa.signature')),
    jpegSeg(0xed, enc('Photoshop 3.0\08BIM')),
    jpegSeg(0xee, enc('Adobe\0d\0\0\0\0\x01')),
    jpegSeg(0xfe, enc('Made with Midjourney')),
    jpegSeg(0xdb, new Array(65).fill(1)),
    jpegSeg(0xc0, [8, 0, 1, 0, 1, 1, 1, 0x11, 0]),
    jpegSeg(0xda, [1, 1, 0, 0, 0x3f, 0]),
    [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0x78], // scan data with byte stuffing + RST marker
    [0xff, 0xff, 0xd9], // fill byte, then EOI
    enc('trailing c2pa junk')
  );
}

test('detectFormat', () => {
  assert.strictEqual(detectFormat(makeJpeg()), 'jpeg');
  assert.strictEqual(detectFormat(u8([1, 2, 3])), null);
});

test('JPEG: removes everything by default and keeps image data intact', () => {
  const src = makeJpeg();
  const r = strip(src);
  const names = r.removed.map((x) => x.name);
  for (const n of ['EXIF metadata', 'XMP metadata', 'ICC color profile', 'C2PA Content Credentials',
    'Photoshop / IPTC metadata', 'JPEG comment', 'Data after end of image']) {
    assert.ok(names.includes(n), 'should remove ' + n);
  }
  assert.strictEqual(r.removed.find((x) => x.name === 'C2PA Content Credentials').count, 2);
  for (const h of ['IPTC: AI generated', 'C2PA Content Credentials', 'Adobe Firefly', 'Midjourney']) {
    assert.ok(r.hints.includes(h), 'should detect ' + h);
  }
  for (const s of ['Exif', 'xap', 'ICC_PROFILE', 'c2pa', 'Photoshop', 'Midjourney', 'trailing']) {
    assert.ok(!has(r.data, s), 'output must not contain ' + s);
  }
  assert.ok(has(r.data, 'JFIF') && has(r.data, 'Adobe'), 'keeps JFIF + APP14');
  // Scan data copied byte-for-byte and the file ends with EOI.
  assert.ok(Buffer.from(r.data).includes(Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56, 0x78])));
  assert.deepStrictEqual(Array.from(r.data.slice(-2)), [0xff, 0xd9]);
  // Second pass finds nothing.
  assert.strictEqual(strip(r.data).removed.length, 0);
});

test('JPEG: optional orientation + ICC', () => {
  const r = strip(makeJpeg(), { keepOrientation: true, keepIcc: true });
  assert.ok(has(r.data, 'ICC_PROFILE'));
  assert.ok(!has(r.data, 'AI\0'), 'original EXIF content gone');
  const again = strip(r.data, { keepOrientation: true, keepIcc: true });
  const exif = again.removed.find((x) => x.name === 'EXIF metadata');
  assert.strictEqual(exif.bytes, 36);
  assert.ok(again.kept.includes('Orientation (6)'), 'orientation preserved');
});

function pngChunk(type, data) {
  const body = u8(enc(type), data);
  const crc = crc32(body);
  const len = data.length;
  return [len >>> 24, (len >> 16) & 255, (len >> 8) & 255, len & 255, ...body, crc >>> 24, (crc >> 16) & 255, (crc >> 8) & 255, crc & 255];
}

test('PNG: removes text, eXIf, caBX, iCCP; keeps image chunks', () => {
  const src = u8(
    [137, 80, 78, 71, 13, 10, 26, 10],
    pngChunk('IHDR', [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]),
    pngChunk('iCCP', enc('icc\0\0xx')),
    pngChunk('tEXt', enc('parameters\0a cat, Steps: 20, Sampler: Euler a')),
    pngChunk('iTXt', enc('XML:com.adobe.xmp\0\0\0\0\0trainedAlgorithmicMedia')),
    pngChunk('caBX', enc('jumbc2pa OpenAI')),
    pngChunk('eXIf', enc('MM\0*')),
    pngChunk('pHYs', [0, 0, 11, 19, 0, 0, 11, 19, 1]),
    pngChunk('IDAT', [1, 2, 3, 4]),
    pngChunk('IEND', [])
  );
  const r = strip(src);
  const names = r.removed.map((x) => x.name);
  assert.deepStrictEqual(names.sort(), ['C2PA Content Credentials', 'EXIF metadata', 'ICC color profile', 'Text "parameters"', 'XMP metadata'].sort());
  assert.ok(r.hints.includes('Stable Diffusion') && r.hints.includes('OpenAI') && r.hints.includes('IPTC: AI generated'));
  assert.ok(has(r.data, 'IHDR') && has(r.data, 'IDAT') && has(r.data, 'pHYs') && has(r.data, 'IEND'));
  assert.strictEqual(strip(r.data).removed.length, 0);
});

function riffChunk(type, data) {
  const n = data.length;
  return [...enc(type), n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24, ...data, ...(n & 1 ? [0] : [])];
}

test('WebP: removes EXIF/XMP/C2PA, fixes VP8X flags and RIFF size', () => {
  const body = [
    ...enc('WEBP'),
    ...riffChunk('VP8X', [0x2c, 0, 0, 0, 0, 0, 0, 0, 0, 0]), // ICC|EXIF|XMP
    ...riffChunk('ICCP', enc('icc')),
    ...riffChunk('VP8 ', [9, 9, 9, 9]),
    ...riffChunk('EXIF', enc('MM\0*Gemini')),
    ...riffChunk('XMP ', enc('<x/>')),
    ...riffChunk('C2PA', enc('c2pa')),
  ];
  const n = body.length;
  const src = u8(enc('RIFF'), [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24], body);
  const r = strip(src);
  assert.strictEqual(r.removed.length, 4);
  assert.ok(r.hints.includes('Google AI'));
  const out = Buffer.from(r.data);
  assert.strictEqual(out.readUInt32LE(4), out.length - 8, 'RIFF size');
  assert.strictEqual(out[20], 0x00, 'VP8X flags cleared');
  assert.strictEqual(strip(r.data).removed.length, 0);

  const keepIcc = Buffer.from(strip(src, { keepIcc: true }).data);
  assert.strictEqual(keepIcc[20], 0x20, 'ICC flag kept when profile kept');
});

test('zip writer produces a valid store archive', () => {
  const blob = makeZip([{ name: 'a.txt', data: u8(enc('hello')) }]);
  assert.strictEqual(blob.type, 'application/zip');
  assert.strictEqual(blob.size, 30 + 5 + 5 + 46 + 5 + 22);
});
