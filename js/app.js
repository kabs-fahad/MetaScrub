/* MetaScrub UI. All processing is local; nothing is persisted. */
(function () {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const drop = $('#drop');
  const input = $('#file');
  const results = $('#results');
  const toolbar = $('#toolbar');
  const summary = $('#summary');
  const tpl = $('#card-tpl');

  const MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
  const EXT = { jpeg: 'jpg', png: 'png', webp: 'webp' };

  /** @type {{id:number, file:File, el:HTMLElement, out?:{blob:Blob,name:string,url:string}}[]} */
  let items = [];
  let nextId = 1;
  let queue = Promise.resolve();

  function options() {
    return {
      naming: $('#opt-name').value,
      reencode: $('#opt-reencode').checked,
      keepOrientation: $('#opt-orient').checked,
      keepIcc: $('#opt-icc').checked,
    };
  }

  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }

  function randomId(len) {
    const a = new Uint8Array(len);
    crypto.getRandomValues(a);
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    return Array.from(a, (x) => chars[x % chars.length]).join('');
  }

  function outputName(original, format, naming) {
    const ext = EXT[format];
    const base = original.replace(/\.[^.]+$/, '') || 'image';
    if (naming === 'original') return base + '.' + ext;
    if (naming === 'suffix') return base + '-clean.' + ext;
    return 'image-' + randomId(6) + '.' + ext;
  }

  function uniqueNames(names) {
    const seen = new Map();
    return names.map((n) => {
      const c = seen.get(n) || 0;
      seen.set(n, c + 1);
      return c ? n.replace(/(\.[^.]+)$/, '-' + (c + 1) + '$1') : n;
    });
  }

  async function reencode(blob, format) {
    let bmp;
    try {
      bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch (e) {
      throw new Error("Your browser can't decode this image format");
    }
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext('2d').drawImage(bmp, 0, 0);
    bmp.close();
    const out = await new Promise((resolve) => canvas.toBlob(resolve, MIME[format], 0.95));
    canvas.width = canvas.height = 0;
    if (!out) throw new Error('Re-encoding failed');
    return new Uint8Array(await out.arrayBuffer());
  }

  async function processItem(item) {
    const opts = options();
    setStatus(item, 'Working…', '');
    const input = new Uint8Array(await item.file.arrayBuffer());
    const srcFormat = MetaScrub.detectFormat(input);

    // Report of what the original contained (lossless parse).
    let report = null;
    if (srcFormat) report = MetaScrub.strip(input, opts);

    let data;
    let format;
    if (srcFormat && !opts.reencode) {
      data = report.data;
      format = srcFormat;
    } else {
      format = srcFormat || 'png';
      data = await reencode(item.file, format);
      // Browsers don't add metadata when encoding a canvas, but run the
      // stripper anyway so the result is guaranteed clean.
      data = MetaScrub.strip(data, { keepIcc: false, keepOrientation: false }).data;
      if (!report) {
        report = {
          removed: [{ name: 'All embedded data (re-encoded to PNG)', bytes: 0, count: 1, hints: MetaScrub.scanHints(input) }],
          hints: MetaScrub.scanHints(input),
        };
      }
    }

    // Verify: a second pass must find nothing left to remove.
    const check = MetaScrub.strip(data, opts);
    // (The only allowed exception is the 36-byte orientation-only EXIF we add on request.)
    const leftovers = check.removed.filter(
      (r) => r.bytes > 0 && !(opts.keepOrientation && r.name === 'EXIF metadata' && r.bytes === 36 && r.count === 1)
    );
    if (leftovers.length) throw new Error('Verification failed: ' + leftovers.map((r) => r.name).join(', '));

    const blob = new Blob([data], { type: MIME[format] });
    if (item.out) URL.revokeObjectURL(item.out.url);
    item.out = { blob, name: outputName(item.file.name, format, opts.naming), url: URL.createObjectURL(blob) };
    renderDone(item, report, input.length, data.length, format, opts);
  }

  // ------------------------------------------------------------ rendering

  function setStatus(item, text, cls) {
    const s = item.el.querySelector('.status');
    s.textContent = text;
    s.className = 'status' + (cls ? ' ' + cls : '');
  }

  function renderDone(item, report, before, after, format, opts) {
    const el = item.el;
    el.querySelector('.thumb img').src = item.out.url;
    el.querySelector('.meta').textContent =
      format.toUpperCase() + ' · ' + fmtBytes(before) + ' → ' + fmtBytes(after) +
      (opts.reencode ? ' · re-encoded' : ' · lossless') + ' · saves as ' + item.out.name;

    const hints = el.querySelector('.hints');
    hints.replaceChildren();
    for (const h of report.hints) {
      const b = document.createElement('span');
      b.className = 'hint';
      b.textContent = h;
      hints.appendChild(b);
    }

    const list = el.querySelector('.removed');
    list.replaceChildren();
    if (!report.removed.length) {
      const li = document.createElement('li');
      li.className = 'none';
      li.textContent = 'No metadata found: the file was already clean.';
      list.appendChild(li);
    }
    for (const r of report.removed) {
      const li = document.createElement('li');
      li.textContent = r.name + (r.count > 1 ? ' ×' + r.count : '') + (r.bytes ? ' (' + fmtBytes(r.bytes) + ')' : '');
      list.appendChild(li);
    }

    setStatus(item, report.hints.length ? 'AI markers removed' : 'Clean', 'ok');
    const btn = el.querySelector('.dl');
    btn.disabled = false;
    updateSummary();
  }

  function renderError(item, err) {
    setStatus(item, 'Error', 'err');
    item.el.querySelector('.meta').textContent = err.message || String(err);
    item.el.querySelector('.dl').disabled = true;
    updateSummary();
  }

  function updateSummary() {
    toolbar.hidden = items.length === 0;
    const done = items.filter((i) => i.out).length;
    summary.textContent = done + ' of ' + items.length + ' image' + (items.length === 1 ? '' : 's') + ' cleaned';
    $('#zip').disabled = done === 0;
  }

  function download(blob, name) {
    const a = document.createElement('a');
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // ---------------------------------------------------------------- input

  function addFiles(fileList) {
    const files = Array.from(fileList).filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|avif|gif|bmp|heic)$/i.test(f.name));
    for (const file of files) {
      const el = tpl.content.firstElementChild.cloneNode(true);
      el.querySelector('.fname').textContent = file.name;
      const item = { id: nextId++, file, el };
      el.querySelector('.dl').addEventListener('click', () => item.out && download(item.out.blob, item.out.name));
      items.push(item);
      results.appendChild(el);
      enqueue(item);
    }
    updateSummary();
  }

  function enqueue(item) {
    queue = queue.then(() => (items.includes(item) ? processItem(item) : null)).catch((e) => renderError(item, e));
  }

  input.addEventListener('change', () => { addFiles(input.files); input.value = ''; });
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => addFiles(e.dataTransfer.files));
  // Don't navigate away when a file is dropped outside the zone.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => { e.preventDefault(); if (!drop.contains(e.target)) addFiles(e.dataTransfer.files); });
  document.addEventListener('paste', (e) => {
    const files = Array.from(e.clipboardData.items).filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
    if (files.length) addFiles(files);
  });

  // Changing an option re-processes everything with the new settings.
  document.querySelectorAll('.options select, .options input').forEach((el) =>
    el.addEventListener('change', () => {
      for (const item of items) {
        item.el.querySelector('.dl').disabled = true;
        enqueue(item);
      }
    })
  );

  $('#clear').addEventListener('click', () => {
    for (const item of items) if (item.out) URL.revokeObjectURL(item.out.url);
    items = [];
    results.replaceChildren();
    updateSummary();
  });

  $('#zip').addEventListener('click', async () => {
    const done = items.filter((i) => i.out);
    const names = uniqueNames(done.map((i) => i.out.name));
    const files = await Promise.all(done.map(async (i, k) => ({ name: names[k], data: new Uint8Array(await i.out.blob.arrayBuffer()) })));
    download(MiniZip.makeZip(files), 'images-' + randomId(6) + '.zip');
  });
})();
