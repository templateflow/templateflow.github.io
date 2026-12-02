// Shared helpers for the TemplateFlow gallery pages.
// Nodes are always built through the DOM (never innerHTML): template metadata and
// file names are untrusted on the intake site.

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2), value);
    } else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** Same format as the Python side (decimal units). */
export function filesize(bytes) {
  if (bytes === null || bytes === undefined) return '';
  let size = Number(bytes);
  for (const unit of ['B', 'kB', 'MB', 'GB']) {
    if (size < 1000 || unit === 'GB') {
      return unit === 'B' ? `${size.toFixed(0)} ${unit}` : `${size.toFixed(1)} ${unit}`;
    }
    size /= 1000;
  }
  return '';
}

export async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Fallback for browsers without the async clipboard (or without permission)
    const area = el('textarea', { class: 'tfg-offscreen' }, text);
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  if (button) {
    const label = button.textContent;
    button.textContent = 'Copied';
    button.classList.add('is-done');
    setTimeout(() => {
      button.textContent = label;
      button.classList.remove('is-done');
    }, 1400);
  }
}

/** Buttons with data-copy copy their value; buttons with data-dialog open a <dialog>. */
export function wireButtons(root) {
  root.addEventListener('click', (event) => {
    const copy = event.target.closest('[data-copy]');
    if (copy) {
      copyText(copy.dataset.copy, copy);
      return;
    }
    const opener = event.target.closest('[data-dialog]');
    if (opener) {
      document.getElementById(opener.dataset.dialog)?.showModal();
    }
  });
  // Close dialogs when clicking on the backdrop
  for (const dialog of root.querySelectorAll('dialog')) {
    // Only clicks outside the box (the backdrop) close it: clicks in its padding, or a
    // text selection ending there, also target the <dialog> element itself
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog || event.detail === 0) return;
      const box = dialog.getBoundingClientRect();
      const inside = event.clientX >= box.left && event.clientX <= box.right
        && event.clientY >= box.top && event.clientY <= box.bottom;
      if (!inside) dialog.close();
    });
  }
}

/** Ask for confirmation with a <dialog> (no window.confirm). Resolves to true or false. */
export function confirmDialog(dialog, message) {
  return new Promise((resolve) => {
    dialog.querySelector('.tfg-confirm__text').textContent = message;
    dialog.returnValue = '';
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'load'), {
      once: true,
    });
    dialog.showModal();
  });
}

/** URL of a template file (path segments encoded, so '+' survives on S3). */
export function fileUrl(base, path) {
  return base + path.split('/').map(encodeURIComponent).join('/');
}

/** File name without the template prefix, for compact display. */
export function shortName(name, id) {
  const prefix = `tpl-${id}_`;
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/**
 * Shape and in-memory size of a NIfTI image, read from its header with a ranged request
 * (a compressed 27 MB file may hold 5 GB of 4D data). Null when it cannot be read.
 */
export async function niftiInfo(url, timeout = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, { headers: { Range: 'bytes=0-16383' }, signal: controller.signal });
    if (response.status !== 206) {
      // The server ignored the range: do not download the whole file to read its header
      response.body?.cancel().catch(() => {});
      return null;
    }
    let bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await gunzipStart(bytes, 544);
    return parseNiftiHeader(bytes);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The first ``wanted`` bytes of a (truncated) gzip stream. */
async function gunzipStart(bytes, wanted) {
  if (typeof DecompressionStream === 'undefined') return new Uint8Array(0);
  const stream = new DecompressionStream('gzip');
  const writer = stream.writable.getWriter();
  writer.write(bytes).catch(() => {});
  writer.close().catch(() => {});
  const reader = stream.readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (total < wanted) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } catch {
    // The input is truncated on purpose: keep what was decoded
  }
  reader.cancel().catch(() => {});
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function parseNiftiHeader(bytes) {
  if (bytes.length < 348) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const little of [true, false]) {
    const size = view.getInt32(0, little);
    let dims;
    let bitpix;
    if (size === 348) {
      dims = Array.from({ length: 8 }, (_, i) => view.getInt16(40 + 2 * i, little));
      bitpix = view.getInt16(72, little);
    } else if (size === 540 && bytes.length >= 540) {
      dims = Array.from({ length: 8 }, (_, i) => Number(view.getBigInt64(16 + 8 * i, little)));
      bitpix = view.getInt16(14, little);
    } else {
      continue;
    }
    const shape = dims.slice(1, Math.min(Math.max(dims[0], 1), 7) + 1).map((d) => Math.max(1, d));
    const voxels = shape.reduce((a, b) => a * b, 1);
    return { shape, frames: shape.slice(3).reduce((a, b) => a * b, 1), bytes: voxels * Math.max(1, bitpix / 8) };
  }
  return null;
}
