/*
 * MetaScrub core: lossless metadata stripping for JPEG, PNG and WebP.
 * Pure functions on Uint8Array, no DOM: works in the browser and in Node.
 *
 * Image data is never decoded or re-compressed. The file is parsed into its
 * container blocks (JPEG segments, PNG chunks, RIFF chunks), the metadata
 * blocks are dropped, and the remaining bytes are copied through unchanged.
 */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- helpers

  function ascii(b, start, len) {
    let s = '';
    for (let i = start; i < start + len && i < b.length; i++) s += String.fromCharCode(b[i]);
    return s;
  }

  function startsWithStr(b, str, offset) {
    offset = offset || 0;
    if (b.length < offset + str.length) return false;
    for (let i = 0; i < str.length; i++) {
      if (b[offset + i] !== str.charCodeAt(i)) return false;
    }
    return true;
  }

  function concat(parts) {
    let total = 0;
    for (const p of parts) total += p.length;
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }

  function latin1(b, max) {
    const n = Math.min(b.length, max || 4 * 1024 * 1024);
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < n; i += CH) {
      s += String.fromCharCode.apply(null, b.subarray(i, Math.min(i + CH, n)));
    }
    return s;
  }

  // ------------------------------------------------------- AI marker scan

  // Patterns that indicate AI generation / AI editing inside metadata.
  const AI_PATTERNS = [
    [/compositeWithTrainedAlgorithmicMedia/i, 'IPTC: AI composite'],
    [/(?<!With)trainedAlgorithmicMedia/i, 'IPTC: AI generated'],
    [/c2pa/i, 'C2PA Content Credentials'],
    [/firefly/i, 'Adobe Firefly'],
    [/generative (fill|expand)/i, 'Photoshop Generative AI'],
    [/DALL[\u00b7\-\s]?E|openai|chatgpt/i, 'OpenAI'],
    [/midjourney/i, 'Midjourney'],
    [/stable.?diffusion|stability\.ai|comfyui|Steps: \d+, Sampler/i, 'Stable Diffusion'],
    [/gemini|imagen|google ai|synthid/i, 'Google AI'],
    [/bing image creator|microsoft designer|copilot/i, 'Microsoft AI'],
    [/black-forest-labs|FLUX\.1/i, 'FLUX'],
    [/leonardo\.ai|ideogram|novelai|runwayml|grok/i, 'Other AI generator'],
  ];

  function scanHints(bytes) {
    const text = latin1(bytes);
    const hits = [];
    for (const [re, label] of AI_PATTERNS) {
      if (re.test(text) && hits.indexOf(label) === -1) hits.push(label);
    }
    return hits;
  }

  // ------------------------------------------------------------ detection

  function detectFormat(b) {
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
    if (b.length >= 8 && b[0] === 0x89 && startsWithStr(b, 'PNG\r\n\x1a\n', 1)) return 'png';
    if (b.length >= 12 && startsWithStr(b, 'RIFF') && startsWithStr(b, 'WEBP', 8)) return 'webp';
    return null;
  }

  // ----------------------------------------------------------------- JPEG

  function readExifOrientation(t) {
    // t = TIFF structure (EXIF payload after "Exif\0\0")
    if (t.length < 8) return 1;
    const le = t[0] === 0x49 && t[1] === 0x49;
    const be = t[0] === 0x4d && t[1] === 0x4d;
    if (!le && !be) return 1;
    const u16 = (o) => (le ? t[o] | (t[o + 1] << 8) : (t[o] << 8) | t[o + 1]);
    const u32 = (o) =>
      (le
        ? t[o] | (t[o + 1] << 8) | (t[o + 2] << 16) | (t[o + 3] << 24)
        : (t[o] << 24) | (t[o + 1] << 16) | (t[o + 2] << 8) | t[o + 3]) >>> 0;
    const ifd = u32(4);
    if (ifd + 2 > t.length) return 1;
    const n = u16(ifd);
    for (let k = 0; k < n; k++) {
      const e = ifd + 2 + k * 12;
      if (e + 12 > t.length) break;
      if (u16(e) === 0x0112) {
        const v = u16(e + 8);
        return v >= 1 && v <= 8 ? v : 1;
      }
    }
    return 1;
  }

  // A minimal EXIF block that holds only the Orientation tag, so rotated
  // phone photos still display upright after stripping.
  function makeOrientationExif(o) {
    return new Uint8Array([
      0xff, 0xe1, 0x00, 0x22, // APP1, length 34
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // "Exif\0\0"
      0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // TIFF header (big endian), IFD0 at 8
      0x00, 0x01, // 1 entry
      0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, o, 0x00, 0x00, // Orientation SHORT
      0x00, 0x00, 0x00, 0x00, // no next IFD
    ]);
  }

  function classifyJpeg(m, p, opts) {
    if (m === 0xe0) {
      if (startsWithStr(p, 'JFIF\0') || startsWithStr(p, 'JFXX\0')) return { keep: true };
      return { keep: false, name: 'APP0 data' };
    }
    if (m === 0xe1) {
      if (startsWithStr(p, 'Exif\0')) {
        return { keep: false, name: 'EXIF metadata', orientation: readExifOrientation(p.subarray(6)) };
      }
      if (startsWithStr(p, 'http://ns.adobe.com/xap/1.0/')) return { keep: false, name: 'XMP metadata' };
      if (startsWithStr(p, 'http://ns.adobe.com/xmp/extension/')) return { keep: false, name: 'Extended XMP metadata' };
      return { keep: false, name: 'APP1 data' };
    }
    if (m === 0xe2) {
      if (startsWithStr(p, 'ICC_PROFILE\0')) {
        return opts.keepIcc ? { keep: true, keptName: 'ICC color profile' } : { keep: false, name: 'ICC color profile' };
      }
      if (startsWithStr(p, 'MPF\0')) return { keep: false, name: 'Multi-picture index (MPF)' };
      return { keep: false, name: 'APP2 data' };
    }
    if (m === 0xeb) {
      return { keep: false, name: /c2pa/i.test(latin1(p, 65536)) ? 'C2PA Content Credentials' : 'JUMBF data (APP11)' };
    }
    if (m === 0xed) return { keep: false, name: 'Photoshop / IPTC metadata' };
    if (m === 0xee) {
      // APP14 "Adobe" affects how colors are decoded (RGB vs YCbCr, CMYK): keep it.
      if (startsWithStr(p, 'Adobe')) return { keep: true };
      return { keep: false, name: 'APP14 data' };
    }
    if (m >= 0xe3 && m <= 0xef) {
      return { keep: false, name: 'APP' + (m - 0xe0) + ' data' };
    }
    if (m === 0xfe) return { keep: false, name: 'JPEG comment' };
    return { keep: true }; // DQT, DHT, SOFn, DRI, SOS, ...
  }

  function stripJpeg(b, opts) {
    if (detectFormat(b) !== 'jpeg') throw new Error('Not a valid JPEG file');
    const parts = [b.subarray(0, 2)];
    const removed = [];
    const kept = [];
    let orientation = 1;
    let i = 2;
    let sawEoi = false;

    while (i < b.length) {
      if (b[i] !== 0xff) throw new Error('Corrupt JPEG (expected a marker at byte ' + i + ')');
      const m = b[i + 1];
      if (m === 0xff) { i++; continue; } // fill byte
      if (m === 0xd9) { parts.push(b.subarray(i, i + 2)); i += 2; sawEoi = true; break; }
      if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { parts.push(b.subarray(i, i + 2)); i += 2; continue; }
      if (i + 4 > b.length) throw new Error('Corrupt JPEG (truncated segment header)');
      const len = (b[i + 2] << 8) | b[i + 3];
      const end = i + 2 + len;
      if (len < 2 || end > b.length) throw new Error('Corrupt JPEG (segment runs past end of file)');
      const payload = b.subarray(i + 4, end);
      const v = classifyJpeg(m, payload, opts);
      if (v.keep) {
        parts.push(b.subarray(i, end));
        if (v.keptName) kept.push(v.keptName);
      } else {
        removed.push({ name: v.name, bytes: end - i, hints: scanHints(payload) });
        if (v.orientation) orientation = v.orientation;
      }
      i = end;

      if (m === 0xda) {
        // Entropy-coded scan data: runs until a marker that is not a
        // stuffed 0xFF00, a restart marker or a fill byte.
        let j = i;
        while (j < b.length) {
          if (b[j] === 0xff && j + 1 < b.length) {
            const n = b[j + 1];
            if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { j += 2; continue; }
            if (n === 0xff) { j++; continue; }
            break;
          }
          j++;
        }
        parts.push(b.subarray(i, j));
        i = j;
      }
    }

    if (sawEoi && i < b.length) {
      const tail = b.subarray(i);
      removed.push({ name: 'Data after end of image', bytes: tail.length, hints: scanHints(tail) });
    }

    if (opts.keepOrientation && orientation > 1) {
      parts.splice(1, 0, makeOrientationExif(orientation));
      kept.push('Orientation (' + orientation + ')');
    }

    return { data: concat(parts), format: 'jpeg', removed, kept };
  }

  // ------------------------------------------------------------------ PNG

  const PNG_KEEP = new Set([
    'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'sBIT', 'bKGD',
    'pHYs', 'hIST', 'acTL', 'fcTL', 'fdAT', 'cICP', 'mDCV', 'cLLI', 'mDCv', 'cLLi',
  ]);

  function pngTextName(type, data) {
    let k = 0;
    while (k < data.length && k < 80 && data[k] !== 0) k++;
    const keyword = ascii(data, 0, k);
    if (keyword === 'XML:com.adobe.xmp') return 'XMP metadata';
    return 'Text "' + keyword + '"';
  }

  function stripPng(b, opts) {
    if (detectFormat(b) !== 'png') throw new Error('Not a valid PNG file');
    const parts = [b.subarray(0, 8)];
    const removed = [];
    const kept = [];
    let i = 8;
    let sawEnd = false;

    while (i + 12 <= b.length) {
      const len = ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
      const type = ascii(b, i + 4, 4);
      const end = i + 12 + len;
      if (end > b.length) throw new Error('Corrupt PNG (chunk "' + type + '" runs past end of file)');
      const data = b.subarray(i + 8, i + 8 + len);

      let keep = PNG_KEEP.has(type);
      if (type === 'iCCP') {
        keep = !!opts.keepIcc;
        if (keep) kept.push('ICC color profile');
      }
      if (keep) {
        parts.push(b.subarray(i, end));
      } else {
        let name;
        if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') name = pngTextName(type, data);
        else if (type === 'eXIf') name = 'EXIF metadata';
        else if (type === 'caBX') name = 'C2PA Content Credentials';
        else if (type === 'tIME') name = 'Modification time';
        else if (type === 'iCCP') name = 'ICC color profile';
        else name = 'Chunk "' + type + '"';
        removed.push({ name, bytes: end - i, hints: scanHints(data) });
      }
      i = end;
      if (type === 'IEND') { sawEnd = true; break; }
    }

    if (!sawEnd) throw new Error('Corrupt PNG (no IEND chunk)');
    if (i < b.length) {
      const tail = b.subarray(i);
      removed.push({ name: 'Data after end of image', bytes: tail.length, hints: scanHints(tail) });
    }
    return { data: concat(parts), format: 'png', removed, kept };
  }

  // ----------------------------------------------------------------- WebP

  const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF']);

  function stripWebp(b, opts) {
    if (detectFormat(b) !== 'webp') throw new Error('Not a valid WebP file');
    const riffEnd = Math.min(b.length, 8 + (((b[4]) | (b[5] << 8) | (b[6] << 16) | (b[7] << 24)) >>> 0));
    const chunks = [];
    const removed = [];
    const kept = [];
    let i = 12;
    let vp8xIndex = -1;
    let hasIcc = false;

    while (i + 8 <= riffEnd) {
      const type = ascii(b, i, 4);
      const size = (b[i + 4] | (b[i + 5] << 8) | (b[i + 6] << 16) | (b[i + 7] << 24)) >>> 0;
      let end = i + 8 + size + (size & 1);
      if (i + 8 + size > b.length) throw new Error('Corrupt WebP (chunk "' + type + '" runs past end of file)');
      if (end > b.length) end = b.length; // missing pad byte on the last chunk
      const data = b.subarray(i + 8, i + 8 + size);

      let keep = WEBP_KEEP.has(type);
      if (type === 'ICCP') {
        keep = !!opts.keepIcc;
        if (keep) { hasIcc = true; kept.push('ICC color profile'); }
      }
      if (keep) {
        if (type === 'VP8X') vp8xIndex = chunks.length;
        chunks.push(b.subarray(i, end));
      } else {
        let name;
        if (type === 'EXIF') name = 'EXIF metadata';
        else if (type === 'XMP ') name = 'XMP metadata';
        else if (type === 'C2PA') name = 'C2PA Content Credentials';
        else if (type === 'ICCP') name = 'ICC color profile';
        else name = 'Chunk "' + type.trim() + '"';
        removed.push({ name, bytes: end - i, hints: scanHints(data) });
      }
      i = end;
    }

    if (vp8xIndex >= 0) {
      // Clear the EXIF (0x08) and XMP (0x04) flags, and ICC (0x20) if the
      // profile was dropped, so decoders don't look for missing chunks.
      const c = chunks[vp8xIndex].slice();
      let flags = c[8] & ~0x0c;
      if (!hasIcc) flags &= ~0x20;
      c[8] = flags;
      chunks[vp8xIndex] = c;
    }

    if (riffEnd < b.length) {
      const tail = b.subarray(riffEnd);
      removed.push({ name: 'Data after end of image', bytes: tail.length, hints: scanHints(tail) });
    }

    const body = concat(chunks);
    const header = new Uint8Array(12);
    header.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    const riffSize = body.length + 4;
    header[4] = riffSize & 0xff;
    header[5] = (riffSize >>> 8) & 0xff;
    header[6] = (riffSize >>> 16) & 0xff;
    header[7] = (riffSize >>> 24) & 0xff;
    header.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    return { data: concat([header, body]), format: 'webp', removed, kept };
  }

  // ------------------------------------------------------------ public API

  // Merge repeated entries (e.g. C2PA split over many APP11 segments).
  function groupRemoved(list) {
    const map = new Map();
    for (const r of list) {
      const g = map.get(r.name);
      if (g) {
        g.bytes += r.bytes;
        g.count++;
        for (const h of r.hints) if (g.hints.indexOf(h) === -1) g.hints.push(h);
      } else {
        map.set(r.name, { name: r.name, bytes: r.bytes, count: 1, hints: r.hints.slice() });
      }
    }
    return Array.from(map.values());
  }

  /**
   * Strip metadata from an image.
   * @param {Uint8Array} bytes
   * @param {{keepIcc?: boolean, keepOrientation?: boolean}} [opts]
   * @returns {{data: Uint8Array, format: string, removed: Array, kept: string[], hints: string[]}}
   */
  function strip(bytes, opts) {
    // Default: remove everything. Both keep-options are opt-in.
    opts = Object.assign({ keepIcc: false, keepOrientation: false }, opts || {});
    const fmt = detectFormat(bytes);
    let r;
    if (fmt === 'jpeg') r = stripJpeg(bytes, opts);
    else if (fmt === 'png') r = stripPng(bytes, opts);
    else if (fmt === 'webp') r = stripWebp(bytes, opts);
    else throw new Error('Unsupported format');
    r.removed = groupRemoved(r.removed);
    const hints = [];
    for (const g of r.removed) for (const h of g.hints) if (hints.indexOf(h) === -1) hints.push(h);
    r.hints = hints;
    return r;
  }

  const api = { strip, detectFormat, scanHints };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MetaScrub = api;
})(typeof self !== 'undefined' ? self : this);
