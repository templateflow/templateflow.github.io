// Template profile page: file panel, niivue viewer, layers, readout, shareable state.
import { confirmDialog, copyText, el, filesize, fileUrl, shortName, wireButtons } from './util.js';
import { COLORMAPS, meshKey, pickGeometry, Viewer } from './viewer.js';

const MIME = 'application/x-tfgallery-file';
const VIEWABLE = new Set(['volume', 'mesh', 'meshdata']);
const PREVIEWABLE = new Set(['table', 'json', 'text']);
const PREVIEW_MAX = 2 * 1000 ** 2;

const root = document.getElementById('tfg-profile');
const stage = root.querySelector('.tfg-stage');
const stageMsg = root.querySelector('.tfg-stage__msg');
const listRoot = root.querySelector('.tfg-files__list');
const dataUrl = new URL(root.dataset.tfgData, window.location.href);
const state = { data: null, files: new Map(), viewer: null, restoring: false, containers: [] };
// Exposed for debugging and automated tests
window.tfg = state;

wireButtons(root);
main();

async function main() {
  try {
    const response = await fetch(dataUrl);
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    state.data = await response.json();
  } catch (error) {
    listRoot.replaceChildren(el('p', { class: 'tfg-error' }, `Could not load the file list (${error.message}).`));
    message('The viewer has no data to show.');
    return;
  }
  state.files = new Map(state.data.files.map((f) => [f.path, f]));
  buildFilePanel();
  wireFilePanel();
  wireOverview();

  let niivue;
  try {
    niivue = await import(root.dataset.tfgNiivue);
  } catch (error) {
    message(`The viewer could not be loaded (${error.message}).`);
    return;
  }
  const viewer = new Viewer(niivue, root.querySelector('.tfg-canvas'), state.data, dataUrl);
  state.viewer = viewer;
  try {
    await viewer.init();
  } catch (error) {
    message(`The viewer could not start: WebGL2 may be unavailable (${error.message}).`);
    return;
  }
  viewer.on(onViewerEvent);
  wireToolbar();
  wireDropzone();
  wireLayers();
  wireHover();

  const saved = parseHash();
  if (saved && saved.layers.length) await restore(saved);
  else await loadDefault();
}

// --- Messages and the size guard ------------------------------------------------------

function message(text, action) {
  stageMsg.replaceChildren(el('p', {}, text));
  if (action) stageMsg.append(action);
  stageMsg.hidden = false;
}

function clearMessage() {
  stageMsg.hidden = true;
  stageMsg.replaceChildren();
}

async function allowed(files) {
  const size = files.reduce((sum, f) => sum + (f.size || 0), 0);
  if (size <= state.data.guard) return true;
  const names = files.map((f) => f.name).join(', ');
  return confirmDialog(
    document.getElementById('tfg-confirm'),
    `${names} is ${filesize(size)}. Loading it may take a while and use a lot of memory.`,
  );
}

async function show(files, options = {}) {
  const viewer = state.viewer;
  message(`Loading ${files.map((f) => shortName(f.name, state.data.id)).join(', ')}…`);
  try {
    for (const file of files) {
      if (!viewer.has(file.path)) await viewer.add(file, options);
    }
    clearMessage();
  } catch (error) {
    console.error(error);
    message(`Could not load ${files.map((f) => f.name).join(', ')}: ${error.message || error}`);
  }
}

async function addFromPanel(path) {
  const file = state.files.get(path);
  if (!file || file.missing || !VIEWABLE.has(file.kind)) return;
  if (state.viewer.has(path)) return;
  const fit = compat(file, reference());
  if (fit.state === 'off') {
    notice(fit.reason);
    return;
  }
  if (!(await allowed([file]))) return;
  await show([file]);
  if (fit.state === 'dim') notice(fit.notice || fit.reason);
}

// --- Default view and variants --------------------------------------------------------

async function loadDefault() {
  const view = state.data.default;
  if (!view) {
    message('This template has no default image. Add files from the panel.');
    return;
  }
  const files = view.layers.map((p) => state.files.get(p)).filter(Boolean);
  setupVariants(view);
  const size = files.reduce((sum, f) => sum + (f.size || 0), 0);
  if (size > state.data.guard) {
    const label = (f, bytes) => `${shortName(f.name, state.data.id)} (${filesize(bytes)})`;
    const actions = el('p', { class: 'tfg-stage__actions' });
    // The largest variant (i.e. the finest resolution) that fits under the size guard
    const lighter = (view.variants || [])
      .map((v) => state.files.get(v.path))
      .filter((f) => f && !f.missing && f.size && f.size <= state.data.guard
        && f.entities?.cohort === files[0].entities?.cohort)
      .sort((a, b) => b.size - a.size)[0];
    if (lighter) {
      const quick = el('button', { type: 'button', class: 'tfg-btn tfg-btn--primary' }, `Load ${label(lighter, lighter.size)}`);
      quick.addEventListener('click', async () => {
        await show([lighter]);
        selectVariant(lighter);
      });
      actions.append(quick, ' ');
    }
    const full = el('button', { type: 'button', class: `tfg-btn${lighter ? '' : ' tfg-btn--primary'}` },
      `Load ${files.map((f) => label(f, f.size)).join(' + ')}`);
    full.addEventListener('click', () => show(files));
    actions.append(full);
    message(`The finest image of ${state.data.id} is ${filesize(size)}.`, actions);
    return;
  }
  await show(files);
}

/** Keep the selectors on the variant shown (unless a newer switch is still pending). */
function syncVariantSelects() {
  const variants = new Set((state.data.default?.variants || []).map((v) => v.path));
  const shown = state.viewer.layers.find((l) => l.file && variants.has(l.file.path));
  const wanted = state.viewer.wantedVariant;
  if (shown && (!wanted || wanted === shown.file.path)) selectVariant(shown.file);
}

/** Reflect a loaded variant in the resolution/cohort selectors. */
function selectVariant(file) {
  for (const key of ['res', 'cohort']) {
    const select = root.querySelector(`select[data-variant="${key}"]`);
    const value = file.entities?.[key];
    if (select && value !== undefined) select.value = value;
  }
}

function setupVariants(view) {
  const variants = view.variants || [];
  if (variants.length < 2 || state.variantsReady) return;
  state.variantsReady = true;
  const base = variants.find((v) => v.path === view.layers[0]) || variants[0];
  for (const key of ['res', 'cohort']) {
    const values = [...new Set(variants.map((v) => v[key]).filter((v) => v !== null))];
    if (values.length < 2) continue;
    const select = root.querySelector(`select[data-variant="${key}"]`);
    select.replaceChildren(...values.map((v) => el('option', { value: v, selected: v === base[key] },
      key === 'res' ? `res-${v}` : `cohort-${v}`)));
    select.closest('label').hidden = false;
    select.addEventListener('change', () => switchVariant());
  }
}

async function switchVariant() {
  const pick = (key) => root.querySelector(`select[data-variant="${key}"]`);
  const res = pick('res').closest('label').hidden ? null : pick('res').value;
  const cohort = pick('cohort').closest('label').hidden ? null : pick('cohort').value;
  const variants = state.data.default.variants;
  const target = variants.find((v) => (res === null || v.res === res) && (cohort === null || v.cohort === cohort))
    || variants.find((v) => cohort === null || v.cohort === cohort);
  if (!target) return;
  const paths = new Set(variants.map((v) => v.path));
  const file = state.files.get(target.path);
  if (!file || file.missing) return;
  if (!(await allowed([file]))) return;
  message(`Loading ${shortName(file.name, state.data.id)}…`);
  try {
    // Decided inside the viewer's queue: quick successive changes cannot interleave
    await state.viewer.showVariant(paths, file);
    if (state.viewer.wantedVariant === file.path) clearMessage();
  } catch (error) {
    message(`Could not load ${file.name}: ${error.message || error}`);
  }
}

// --- Viewer events: layers, readout, URL --------------------------------------------

function onViewerEvent(type, payload) {
  if (type === 'layers') {
    renderLayers();
    markLoaded();
    syncVariantSelects();
    refreshCompat();
    updateLicense();
  }
  if (type === 'location') renderReadout(payload);
  if (type === 'state') syncToolbar();
  scheduleHash();
}

function syncToolbar() {
  for (const button of root.querySelectorAll('[data-view]')) {
    button.setAttribute('aria-pressed', String(button.dataset.view === state.viewer.view));
  }
}

function wireToolbar() {
  root.querySelector('.tfg-toolbar').addEventListener('click', (event) => {
    const viewButton = event.target.closest('[data-view]');
    if (viewButton) state.viewer.setView(viewButton.dataset.view);
    const share = event.target.closest('[data-action="share"]');
    if (share) {
      writeHash();
      copyText(window.location.href, share);
    }
  });
  root.querySelector('[data-action="copy-coords"]').addEventListener('click', (event) => {
    const mm = state.viewer.location?.mm;
    if (mm) copyText(`${mm[0].toFixed(1)} ${mm[1].toFixed(1)} ${mm[2].toFixed(1)}`, event.currentTarget);
  });
}

const READOUT_PROMPT = root.querySelector('.tfg-readout__coords').textContent;

function renderReadout(location) {
  const coords = root.querySelector('.tfg-readout__coords');
  const values = root.querySelector('.tfg-readout__values');
  if (!location || !location.mm) {
    // No crosshair placed yet: back to the prompt
    coords.textContent = READOUT_PROMPT;
    values.replaceChildren();
    root.querySelector('[data-action="copy-coords"]').hidden = true;
    return;
  }
  const [x, y, z] = location.mm;
  const vox = location.vox ? ` · voxel ${Array.from(location.vox).join(', ')}` : '';
  coords.replaceChildren(
    el('span', { class: 'tfg-readout__kind' }, location.pointer ? 'Pointer' : 'Crosshair'),
    ` x ${x.toFixed(1)}, y ${y.toFixed(1)}, z ${z.toFixed(1)} mm${vox}`);
  root.querySelector('[data-action="copy-coords"]').hidden = Boolean(location.pointer);
  values.replaceChildren(...state.viewer.values(location).map(({ layer, value, label }) => {
    const shown = Number.isInteger(value) ? String(value) : Number(value).toPrecision(4);
    return el('li', {},
      el('span', { class: 'tfg-readout__layer' }, shortName(layer.name, state.data.id)),
      ' ', el('b', {}, shown), label ? el('span', { class: 'tfg-readout__label' }, ` ${label}`) : null);
  }));
}

function renderLayers() {
  const list = root.querySelector('.tfg-layers__list');
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset : null;
  const focusIndex = focused ? state.viewer.layers.findIndex((l) => String(l.uid) === focused.uid) : -1;
  buildLayers(list);
  if (!focused) return;
  // Put the keyboard focus back where it was (or on a neighbouring layer after a removal)
  const key = focused.act ? `[data-act="${focused.act}"]` : `[data-ctl="${focused.ctl}"]`;
  const same = list.querySelector(`[data-uid="${focused.uid}"]${key}:not(:disabled)`)
    || list.querySelector(`li[data-uid="${focused.uid}"] button:not(:disabled), li[data-uid="${focused.uid}"] input`);
  const items = list.querySelectorAll('li');
  const neighbour = items[Math.min(Math.max(focusIndex, 0), items.length - 1)];
  (same || neighbour?.querySelector('button, input, select') || root.querySelector('.tfg-layers .tfg-h3'))?.focus();
}

function buildLayers(list) {
  const layers = state.viewer.layers;
  const volumes = layers.filter((l) => l.kind === 'volume');
  list.replaceChildren(...layers.map((layer) => {
    const name = layer.file ? shortName(layer.name, state.data.id) : `${layer.name} (your file)`;
    const index = volumes.indexOf(layer);
    const controls = [];
    controls.push(el('label', { class: 'tfg-ctl' }, 'Opacity ',
      el('input', { type: 'range', min: '0', max: '1', step: '0.05', value: String(layer.opacity),
        dataset: { uid: layer.uid, ctl: 'opacity' } })));
    if (layer.kind === 'volume' && layer.colormap !== 'labels') {
      const cmaps = COLORMAPS.includes(layer.colormap) ? COLORMAPS : [layer.colormap, ...COLORMAPS];
      controls.push(el('label', { class: 'tfg-ctl' }, 'Colormap ',
        el('select', { dataset: { uid: layer.uid, ctl: 'colormap' } },
          cmaps.map((c) => el('option', { value: c, selected: c === layer.colormap }, c)))));
      controls.push(el('span', { class: 'tfg-ctl' }, 'Range ',
        el('input', { type: 'number', step: 'any', value: fmt(layer.obj.cal_min), 'aria-label': 'Minimum',
          dataset: { uid: layer.uid, ctl: 'min' } }),
        el('input', { type: 'number', step: 'any', value: fmt(layer.obj.cal_max), 'aria-label': 'Maximum',
          dataset: { uid: layer.uid, ctl: 'max' } })));
    }
    if (layer.kind === 'volume' && layer.nFrames > 1) {
      controls.push(el('label', { class: 'tfg-ctl tfg-ctl--wide' }, 'Frame ',
        el('input', { type: 'range', min: '0', max: String(layer.nFrames - 1), step: '1', value: String(layer.frame),
          dataset: { uid: layer.uid, ctl: 'frame' } }),
        el('output', { class: 'tfg-frame-name' }, frameLabel(layer))));
    }
    const tools = [];
    if (layer.kind === 'volume' && volumes.length > 1) {
      tools.push(el('button', { type: 'button', class: 'tfg-icon', title: 'Move down (towards the background)',
        'aria-label': `Move ${name} down`, disabled: index === 0,
        dataset: { uid: layer.uid, act: 'down' } }, '↓'));
      tools.push(el('button', { type: 'button', class: 'tfg-icon', title: 'Move up (on top)',
        'aria-label': `Move ${name} up`, disabled: index === volumes.length - 1,
        dataset: { uid: layer.uid, act: 'up' } }, '↑'));
    }
    tools.push(el('button', { type: 'button', class: 'tfg-icon', title: 'Remove this layer',
      'aria-label': `Remove ${name}`, dataset: { uid: layer.uid, act: 'remove' } }, '✕'));
    const role = layer.kind === 'volume' ? (index === 0 ? 'background' : layer.colormap === 'labels' ? 'labels' : 'overlay')
      : layer.kind === 'mesh' ? 'surface' : 'surface data';
    return el('li', { class: `tfg-layer tfg-layer--${layer.kind}`, dataset: { uid: layer.uid } },
      el('div', { class: 'tfg-layer__head' },
        el('span', { class: 'tfg-layer__name', title: layer.name }, name),
        el('span', { class: 'tfg-layer__role' }, role),
        el('span', { class: 'tfg-layer__tools' }, tools)),
      el('div', { class: 'tfg-layer__controls' }, controls));
  }));
}

function fmt(value) {
  if (value === undefined || value === null || !Number.isFinite(value)) return '';
  return String(Number(value.toPrecision(4)));
}

function frameLabel(layer) {
  const name = layer.frames?.[layer.frame];
  return `${layer.frame + 1}/${layer.nFrames}${name ? `: ${name}` : ''}`;
}

function wireLayers() {
  const list = root.querySelector('.tfg-layers__list');
  const find = (node) => state.viewer.layers.find((l) => String(l.uid) === node.dataset.uid);
  list.addEventListener('input', (event) => {
    const layer = find(event.target);
    if (!layer) return;
    const { ctl } = event.target.dataset;
    const value = Number(event.target.value);
    if (ctl === 'opacity') state.viewer.setOpacity(layer, value);
    if (ctl === 'frame') {
      state.viewer.setFrame(layer, value);
      event.target.parentElement.querySelector('output').textContent = frameLabel(layer);
    }
  });
  list.addEventListener('change', (event) => {
    const layer = find(event.target);
    if (!layer) return;
    const { ctl } = event.target.dataset;
    if (ctl === 'colormap') state.viewer.setColormap(layer, event.target.value);
    if (ctl === 'min') state.viewer.setRange(layer, Number(event.target.value), NaN);
    if (ctl === 'max') state.viewer.setRange(layer, NaN, Number(event.target.value));
  });
  list.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-act]');
    if (!button) return;
    const layer = find(button);
    if (!layer) return;
    if (button.dataset.act === 'remove') await state.viewer.remove(layer);
    if (button.dataset.act === 'up') state.viewer.move(layer, 1);
    if (button.dataset.act === 'down') state.viewer.move(layer, -1);
  });
}

// --- Shareable view (URL hash) --------------------------------------------------------

let hashTimer = null;

function scheduleHash() {
  if (state.restoring) return;
  clearTimeout(hashTimer);
  hashTimer = setTimeout(writeHash, 400);
}

function writeHash() {
  const viewer = state.viewer;
  if (!viewer) return;
  const layers = viewer.layers.filter((l) => l.file).map((l) => {
    // encodeURIComponent leaves '~' alone: escape it, it separates the fields
    const parts = [encodeURIComponent(l.file.path).replace(/~/g, '%7E'), Number(l.opacity.toFixed(2))];
    if (l.kind === 'volume' && l.colormap !== 'labels') parts.push(l.colormap);
    else parts.push('');
    if (l.nFrames > 1 && l.frame) parts.push(l.frame);
    return parts.join('~').replace(/~+$/, '');
  });
  const params = new URLSearchParams();
  params.set('view', viewer.view);
  const mm = viewer.location?.mm;
  if (mm && viewer.nv.volumes.length) {
    params.set('xyz', [mm[0], mm[1], mm[2]].map((v) => v.toFixed(1)).join(','));
  }
  // Paths are percent-encoded, so ',' and '~' are safe separators
  const hash = `${params.toString()}&layers=${layers.join(',')}`;
  history.replaceState(null, '', `#${hash}`);
}

function parseHash() {
  const hash = window.location.hash.slice(1);
  if (!hash.includes('layers=')) return null;
  const params = new URLSearchParams(hash.replace(/&layers=.*$/, ''));
  const raw = hash.match(/(?:^|&)layers=([^&]*)/)?.[1] || '';
  const layers = raw.split(',').filter(Boolean).flatMap((item) => {
    const [path, opacity, colormap, frame] = item.split('~');
    let decoded;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return []; // malformed link (e.g. truncated when pasted): skip that layer
    }
    return [{ path: decoded, opacity: opacity === undefined ? undefined : Number(opacity),
      colormap: colormap || undefined, frame: frame ? Number(frame) : 0 }];
  });
  const xyz = params.get('xyz')?.split(',').map(Number);
  return { view: params.get('view'), xyz: xyz && xyz.length === 3 && xyz.every(Number.isFinite) ? xyz : null, layers };
}

async function restore(saved) {
  state.restoring = true;
  if (state.data.default) setupVariants(state.data.default);
  try {
    for (const spec of saved.layers) {
      const file = state.files.get(spec.path);
      if (!file || !VIEWABLE.has(file.kind) || state.viewer.has(file.path)) continue;
      if (compat(file, reference()).state === 'off') continue;
      if (!(await allowed([file]))) continue;
      const options = {};
      if (Number.isFinite(spec.opacity)) options.opacity = spec.opacity;
      if (spec.colormap && file.kind === 'volume') options.colormap = spec.colormap;
      await show([file], options);
      const layer = state.viewer.layers.find((l) => l.file && l.file.path === file.path);
      if (layer && spec.frame && layer.nFrames > spec.frame) state.viewer.setFrame(layer, spec.frame);
    }
    if (saved.view) state.viewer.setView(saved.view);
    if (saved.xyz) state.viewer.setCrosshair(saved.xyz);
    const variants = new Set((state.data.default?.variants || []).map((v) => v.path));
    const shown = state.viewer.layers.find((l) => l.file && variants.has(l.file.path));
    if (shown) selectVariant(shown.file);
  } finally {
    state.restoring = false;
  }
  if (!state.viewer.layers.length) await loadDefault();
}

// --- Drag and drop -------------------------------------------------------------------

// --- Hover: readout and label tooltip -------------------------------------------------

function wireHover() {
  const canvas = root.querySelector('.tfg-canvas');
  const tip = root.querySelector('.tfg-stage__tip');
  let frame = 0;
  canvas.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch') return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const info = state.viewer.probe(event);
      if (!info) {
        tip.hidden = true;
        renderReadout(state.viewer.location);
        return;
      }
      renderReadout(info);
      const labels = state.viewer.values(info).filter((v) => v.label && v.layer.colormap === 'labels');
      if (!labels.length) {
        tip.hidden = true;
        return;
      }
      tip.replaceChildren(...labels.map((v) => el('div', {}, v.label)));
      const box = stage.getBoundingClientRect();
      const left = Math.min(event.clientX - box.left + 14, box.width - 220);
      tip.style.left = `${Math.max(4, left)}px`;
      tip.style.top = `${Math.max(4, event.clientY - box.top + 14)}px`;
      tip.hidden = false;
    });
  });
  canvas.addEventListener('pointerleave', () => {
    cancelAnimationFrame(frame);
    tip.hidden = true;
    renderReadout(state.viewer.location);
  });
}

function wireDropzone() {
  const types = (event) => Array.from(event.dataTransfer?.types || []);
  const ours = (event) => types(event).includes(MIME);
  const local = (event) => !ours(event) && types(event).includes('Files');
  stage.addEventListener('dragover', (event) => {
    if (!ours(event) && !local(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    stage.classList.add('is-over');
  }, true);
  stage.addEventListener('dragleave', (event) => {
    if (!stage.contains(event.relatedTarget)) stage.classList.remove('is-over');
  });
  // Capture phase: our drops never reach niivue's own (local file) drop handler
  stage.addEventListener('drop', (event) => {
    stage.classList.remove('is-over');
    if (ours(event)) {
      event.preventDefault();
      event.stopPropagation();
      addFromPanel(event.dataTransfer.getData(MIME));
    } else if (local(event)) {
      event.preventDefault();
      event.stopPropagation();
      addLocalFiles([...event.dataTransfer.files]);
    }
  }, true);
}

async function addLocalFiles(files) {
  if (!files.length) return;
  message(`Loading ${files.map((f) => f.name).join(', ')}\u2026`);
  try {
    await state.viewer.addLocal(files);
    clearMessage();
  } catch (error) {
    console.error(error);
    message(`Could not open ${files.map((f) => f.name).join(', ')}: ${error.message || error}`);
  }
}

// --- What can be added to the current view --------------------------------------------
// Files are compared with the image shown (the background volume, else the surfaces):
// "dim" files can be added but change what you see (another resolution, a registration
// sphere, an extra surface); "off" files cannot be overlaid (another cohort, no surface).

const ALIGNED_SURFACES = new Set(['midthickness', 'pial', 'white']);

function reference() {
  const layers = state.viewer ? state.viewer.layers.filter((l) => l.file) : [];
  const base = layers.find((l) => l.kind === 'volume');
  if (base) return { kind: 'volume', res: base.file.entities?.res, cohort: base.file.entities?.cohort };
  const mesh = layers.find((l) => l.kind === 'mesh');
  if (mesh) return { kind: 'mesh', res: null, cohort: mesh.file.entities?.cohort };
  if (state.viewer?.layers.length) return null; // only local files: nothing to compare with
  // Nothing loaded yet: compare with what the default view is going to show
  const view = state.data.default;
  const first = view && state.files.get(view.layers[0]);
  if (!first) return null;
  return { kind: view.kind, res: first.entities?.res, cohort: first.entities?.cohort };
}

const sameValue = (a, b) => (/^\d+$/.test(a) && /^\d+$/.test(b) ? Number(a) === Number(b) : a === b);

function compat(file, ref) {
  if (!VIEWABLE.has(file.kind) || file.missing) return { state: 'ok' };
  const e = file.entities || {};
  if (ref?.cohort && e.cohort && !sameValue(e.cohort, ref.cohort)) {
    return { state: 'off', reason: `Belongs to cohort-${e.cohort}, a different anatomy from the one shown (cohort-${ref.cohort}). Switch the cohort above to view it.` };
  }
  if (file.kind === 'meshdata') {
    const key = meshKey(file);
    if (state.viewer?.layers.some((l) => l.kind === 'mesh' && l.file && meshKey(l.file) === key)) {
      return { state: 'ok' };
    }
    const geometry = pickGeometry(state.data.files, file);
    if (!geometry) {
      return { state: 'off', reason: 'No surface of this template matches it (hemisphere, density): it cannot be shown.' };
    }
    return { state: 'dim', reason: `Also loads the surface it belongs to (${displayName(geometry)}).` };
  }
  if (e.space) {
    return { state: 'dim', reason: `Registered to ${e.space}: it does not overlay this template's anatomy.` };
  }
  if (file.kind === 'mesh' && ref?.kind === 'volume' && file.suffix && !ALIGNED_SURFACES.has(file.suffix)) {
    return { state: 'dim', reason: `An ${file.suffix} surface: it does not align with the volume shown.` };
  }
  if (file.kind === 'volume' && ref?.kind === 'volume' && ref.res && e.res && !sameValue(e.res, ref.res)) {
    const twin = state.data.files.find((f) => f.kind === 'volume' && !f.missing && f.suffix === file.suffix
      && f.ext === file.ext && sameValue(f.entities?.res, ref.res)
      && Object.keys({ ...e, ...f.entities }).every((k) => k === 'res' || e[k] === f.entities?.[k]));
    return {
      state: 'dim',
      reason: `res-${e.res}, while the image shown is res-${ref.res}: it is resampled onto it.${
        twin ? ` Its res-${ref.res} version is ${displayName(twin)}.` : ''}`,
      notice: `${displayName(file)} (res-${e.res}) is shown resampled onto the res-${ref.res} image.${
        twin ? ` For a matching overlay, use ${displayName(twin)}.` : ''}`,
    };
  }
  return { state: 'ok' };
}

function applyCompat(row, file, ref) {
  const fit = compat(file, ref);
  row.classList.toggle('is-dim', fit.state === 'dim');
  row.classList.toggle('is-off', fit.state === 'off');
  if (fit.state === 'off') row.setAttribute('aria-disabled', 'true');
  else row.removeAttribute('aria-disabled');
  row.title = fit.reason ? `${file.path}\n${fit.reason}` : file.path;
  row.setAttribute('draggable', fit.state === 'off' ? 'false' : 'true');
  const add = row.querySelector('[data-add]');
  if (add) add.disabled = fit.state === 'off';
  const why = row.querySelector('.tfg-file__why');
  if (why) why.textContent = fit.reason || '';
}

function refreshCompat() {
  const ref = reference();
  for (const row of listRoot.querySelectorAll('.tfg-file:not(.is-missing)')) {
    const file = state.files.get(row.dataset.path);
    if (file && VIEWABLE.has(file.kind)) applyCompat(row, file, ref);
  }
  const line = root.querySelector('[data-tfg-ref]');
  const counts = { dim: 0, off: 0 };
  for (const file of state.data.files) {
    const fit = compat(file, ref);
    if (fit.state !== 'ok') counts[fit.state] += 1;
  }
  const shown = ref ? [ref.res && `res-${ref.res}`, ref.cohort && `cohort-${ref.cohort}`].filter(Boolean) : [];
  if (!counts.dim && !counts.off) {
    line.hidden = true;
    return;
  }
  line.hidden = false;
  // el() drops null children (replaceChildren would print "null")
  line.replaceChildren(el('span', {},
    shown.length ? `Compared with the image shown (${shown.join(', ')}): ` : 'Compared with the view: ',
    counts.dim ? el('span', { class: 'tfg-legend-dim' }, `${counts.dim} dimmed`) : null,
    counts.dim && counts.off ? ', ' : null,
    counts.off ? el('span', { class: 'tfg-legend-off' }, `${counts.off} cannot be overlaid`) : null,
    '. Point at a file to see why.'));
}

let noticeTimer = null;

/** A short message over the viewer (e.g. why a file was resampled or refused). */
function notice(text) {
  const box = root.querySelector('.tfg-stage__notice');
  box.textContent = text;
  box.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { box.hidden = true; }, 7000);
}

// --- License of what is shown --------------------------------------------------------
// The badge is the template's license. When files in view carry a different license
// (recorded in their metadata, or curated), it becomes "Licenses in view"; when an atlas
// in view has no recorded license, an amber note says so.

let licenseOriginal = null;
let licenseState = '';

function permissionList(entries) {
  const values = (key) => entries.map((e) => e[key]);
  const all = (key) => (values(key).some((v) => v === false) ? false
    : values(key).some((v) => v === null || v === undefined) ? null : true);
  const item = (ok, text) => el('li', { class: ok === true ? 'is-yes' : ok === false ? 'is-no' : 'is-unknown' },
    `${ok === true ? '✓' : ok === false ? '✗' : '?'} ${text}`);
  return el('ul', { class: 'tfg-perms', 'aria-label': 'What the licenses in view allow' },
    item(all('derivatives'), 'Modify & share'),
    item(all('commercial'), 'Commercial use'),
    values('attribution').some(Boolean) ? el('li', { class: 'is-req' }, 'Attribution required') : null,
    values('share_alike').some(Boolean) ? el('li', { class: 'is-req' }, 'Share-alike') : null);
}

function updateLicense() {
  const box = root.querySelector('[data-tfg-license]');
  const badge = box.querySelector('[data-tfg-license-badge]');
  const perms = box.querySelector('[data-tfg-license-perms]');
  const list = box.querySelector('[data-tfg-license-assets]');
  const inview = document.querySelector('[data-tfg-license-inview]');
  if (!licenseOriginal) {
    licenseOriginal = { badge: [...badge.childNodes].map((n) => n.cloneNode(true)),
      perms: [...perms.childNodes].map((n) => n.cloneNode(true)) };
  }
  const assets = new Map();
  for (const layer of state.viewer.layers) {
    const found = layer.file?.asset_license;
    if (!found || found.status === 'same') continue;
    const name = layer.file.family || found.scope || displayName(layer.file);
    if (!assets.has(name)) assets.set(name, found);
  }
  const different = [...assets].filter(([, a]) => a.status === 'different');
  const unrecorded = [...assets].filter(([, a]) => a.status === 'unrecorded');
  const mode = different.length ? 'mixed' : unrecorded.length ? 'unrecorded' : 'template';
  const key = `${mode}|${[...assets.keys()].join('|')}`;
  if (key === licenseState) return;
  licenseState = key;

  const tpl = state.data.license;
  const restore = (target, nodes) => target.replaceChildren(...nodes.map((n) => n.cloneNode(true)));
  box.dataset.mode = mode;
  box.querySelector('[data-tfg-license-k]').textContent = mode === 'mixed' ? 'Licenses in view' : 'Template license';
  if (mode === 'mixed') {
    badge.replaceChildren(el('span', { class: 'tfg-lic tfg-lic--mixed' }, 'Mixed licenses'));
    perms.replaceChildren(permissionList([tpl, ...different.map(([, a]) => a),
      ...unrecorded.map(() => ({ commercial: null, derivatives: null }))]));
  } else {
    restore(badge, licenseOriginal.badge);
    restore(perms, licenseOriginal.perms);
  }
  const rows = [];
  if (mode !== 'template') {
    rows.push(el('li', {}, el('span', { class: 'tfg-k' }, 'Template'), ' ', tpl.label));
    for (const [name, a] of different) {
      rows.push(el('li', {}, el('b', {}, name), ': ',
        a.url ? el('a', { href: a.url, rel: 'noopener' }, a.label) : a.label,
        a.source === 'curated' ? ' (curated)' : ''));
    }
    for (const [name] of unrecorded) {
      rows.push(el('li', { class: 'is-unrecorded' }, el('b', {}, name), ': license not recorded in TemplateFlow'));
    }
  }
  list.replaceChildren(...rows);
  list.hidden = !rows.length;
  if (inview) {
    inview.hidden = mode === 'template';
    inview.replaceChildren(
      el('p', {}, el('b', {}, 'Files in view with their own license')),
      el('ul', {}, ...different.map(([name, a]) => el('li', {}, el('b', {}, name), `: ${a.label}`,
        a.raw && a.raw !== a.label ? el('div', { class: 'tfg-pre' }, a.raw) : null)),
      ...unrecorded.map(([name]) => el('li', {}, el('b', {}, name), ': license not recorded in TemplateFlow; check its publications.'))),
      el('p', { class: 'tfg-muted' }, 'The text below is the template’s license.'));
  }
  box.querySelector('[data-tfg-license-live]').textContent = mode === 'template'
    ? `Template license: ${tpl.label}.`
    : `Licenses in view: ${tpl.label} (template)${different.map(([n, a]) => `, ${a.label} (${n})`).join('')}${
      unrecorded.length ? `; not recorded for ${unrecorded.map(([n]) => n).join(', ')}` : ''}.`;
}

// --- File panel ----------------------------------------------------------------------

function displayName(file) {
  const name = shortName(file.name, state.data.id);
  // Inside an atlas family, the family is already in the heading
  return file.family ? name.replace(`atlas-${file.family}_`, '') : name;
}

function fileRow(file) {
  if (file.missing) {
    return el('li', { class: `tfg-file tfg-file--${file.kind} is-missing`, dataset: { path: file.path },
      title: `${file.path}: not available for direct download` },
    el('span', { class: 'tfg-file__name' }, displayName(file)),
    el('span', { class: 'tfg-file__size' }, 'missing'),
    el('span', { class: 'tfg-file__actions' }, snippetButton(file)));
  }
  const viewable = VIEWABLE.has(file.kind);
  const previews = [];
  if (PREVIEWABLE.has(file.kind)) previews.push(['view', file.path]);
  if (file.tsv) previews.push(['tsv', file.tsv]);
  if (file.json) previews.push(['json', file.json]);
  const row = el('li', {
    class: `tfg-file tfg-file--${file.kind}${state.viewer?.has(file.path) ? ' is-loaded' : ''}`,
    draggable: viewable ? 'true' : null, title: file.path, dataset: { path: file.path },
  },
  el('span', { class: 'tfg-file__name' }, displayName(file)),
  el('span', { class: 'tfg-file__size' }, filesize(file.size)),
  el('span', { class: 'tfg-file__actions' },
    viewable ? el('button', { type: 'button', class: 'tfg-icon tfg-icon--add', title: 'Add to the viewer',
      'aria-label': `Add ${displayName(file)} to the viewer`, dataset: { add: file.path } }, '+') : null,
    previews.map(([label, path]) => el('button', { type: 'button', class: 'tfg-tag',
      title: `Preview ${path}`, 'aria-label': `Preview ${path}`, dataset: { preview: path } }, label)),
    snippetButton(file)),
  viewable ? el('span', { class: 'tfg-file__why' }) : null);
  if (viewable) applyCompat(row, file, reference());
  return row;
}

function snippetButton(file) {
  if (!file.snippet) return null;
  const approximate = file.snippet_exact === false;
  const note = approximate ? '  # may also return similar files: the client cannot select this one by name' : '';
  return el('button', { type: 'button', class: `tfg-tag${approximate ? ' tfg-tag--warn' : ''}`,
    title: `Copy: ${file.snippet}${approximate ? ' (approximate)' : ''}`,
    'aria-label': `Copy the Python snippet for ${displayName(file)}`,
    dataset: { copy: `from templateflow import api as tflow\n${file.snippet}${note}` } }, 'py');
}

function container(details, files, ul) {
  const box = { details, files, ul, rendered: false, defaultOpen: details.open };
  box.render = (rows = files) => {
    ul.replaceChildren(...rows.map(fileRow));
    box.rendered = true;
  };
  details.addEventListener('toggle', () => {
    if (details.open && !box.rendered) box.render();
  });
  if (details.open) box.render();
  state.containers.push(box);
  return box;
}

function buildFilePanel() {
  const { data } = state;
  const sections = new Map(Object.keys(data.sections).map((k) => [k, []]));
  for (const file of data.files) (sections.get(file.section) || sections.get('other')).push(file);
  const nodes = [];
  for (const [key, files] of sections) {
    if (!files.length) continue;
    const details = el('details', { class: `tfg-sec tfg-sec--${key}`, dataset: { section: key },
      open: key === 'atlases' || files.length <= 40 },
    el('summary', {}, data.sections[key], ' ', el('small', {}, String(files.length))));
    if (key === 'atlases') {
      const byFamily = new Map();
      for (const f of files) {
        const family = f.family || 'Other';
        if (!byFamily.has(family)) byFamily.set(family, []);
        byFamily.get(family).push(f);
      }
      const meta = new Map(data.atlases.map((a) => [a.family, a.meta]));
      for (const [family, members] of byFamily) {
        const info = meta.get(family);
        const ul = el('ul', { class: 'tfg-file-list' });
        const fam = el('details', { class: 'tfg-family', dataset: { family } },
          el('summary', {}, el('b', {}, family), ' ', el('small', {},
            `${members.length} file${members.length === 1 ? '' : 's'}`),
          info?.Name && info.Name !== family ? el('span', { class: 'tfg-family__name' }, info.Name) : null),
          familyMeta(info), ul);
        details.append(fam);
        container(fam, members, ul);
      }
    } else {
      const ul = el('ul', { class: 'tfg-file-list' });
      details.append(ul);
      container(details, files, ul);
    }
    nodes.push(details);
  }
  listRoot.replaceChildren(...nodes);
}

function familyMeta(info) {
  if (!info) return null;
  const parts = [];
  if (info.Description) parts.push(el('p', {}, String(info.Description)));
  const refs = [].concat(info.ReferencesAndLinks || info.References || []).filter((r) => typeof r === 'string');
  if (refs.length) {
    parts.push(el('p', { class: 'tfg-family__refs' }, 'References: ', refs.flatMap((r, i) => {
      const url = r.startsWith('http') ? r : (r.startsWith('10.') ? `https://doi.org/${r}` : null);
      const node = url ? el('a', { href: url, rel: 'noopener' }, r) : r;
      return i ? [', ', node] : [node];
    })));
  }
  if (info.License) parts.push(el('p', {}, `License: ${info.License}`));
  return parts.length ? el('div', { class: 'tfg-family__meta' }, parts) : null;
}

function applyFilter(query) {
  const q = query.trim().toLowerCase();
  for (const box of state.containers) {
    if (!q) {
      box.details.hidden = false;
      box.details.open = box.defaultOpen;
      if (box.details.open) box.render();
      else box.rendered = false;
      continue;
    }
    const rows = box.files.filter((f) => f.path.toLowerCase().includes(q));
    box.details.hidden = !rows.length;
    if (rows.length) {
      box.details.open = true;
      box.render(rows);
    }
  }
  for (const section of listRoot.querySelectorAll('.tfg-sec--atlases')) {
    section.hidden = q && !section.querySelector('.tfg-family:not([hidden])');
    if (q && !section.hidden) section.open = true;
  }
}

function wireFilePanel() {
  root.querySelector('.tfg-files__filter').addEventListener('input', (event) => applyFilter(event.target.value));
  listRoot.addEventListener('click', (event) => {
    const add = event.target.closest('[data-add]');
    if (add) addFromPanel(add.dataset.add);
    const preview = event.target.closest('[data-preview]');
    if (preview) openPreview(preview.dataset.preview);
  });
  listRoot.addEventListener('dblclick', (event) => {
    const row = event.target.closest('.tfg-file[draggable]');
    if (row && !event.target.closest('button')) addFromPanel(row.dataset.path);
  });
  listRoot.addEventListener('dragstart', (event) => {
    const row = event.target.closest('.tfg-file[draggable]');
    if (!row) return;
    const file = state.files.get(row.dataset.path);
    event.dataTransfer.setData(MIME, file.path);
    event.dataTransfer.setData('text/uri-list', fileUrl(state.data.base, file.path));
    event.dataTransfer.setData('text/plain', fileUrl(state.data.base, file.path));
    event.dataTransfer.effectAllowed = 'copy';
  });
}

function markLoaded() {
  for (const row of listRoot.querySelectorAll('.tfg-file')) {
    row.classList.toggle('is-loaded', state.viewer.has(row.dataset.path));
  }
}

function wireOverview() {
  root.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-focus-family]');
    if (!chip) return;
    const family = chip.dataset.focusFamily;
    applyFilter('');
    root.querySelector('.tfg-files__filter').value = '';
    const section = listRoot.querySelector('.tfg-sec--atlases');
    const node = [...listRoot.querySelectorAll('.tfg-family')].find((d) => d.dataset.family === family);
    if (!section || !node) return;
    section.open = true;
    node.open = true;
    node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    root.querySelector('.tfg-files').scrollIntoView({ behavior: 'smooth', block: 'start' });
    node.classList.add('is-flash');
    setTimeout(() => node.classList.remove('is-flash'), 1600);
  });
}

// --- Previews of text files ----------------------------------------------------------

let previewToken = 0;

async function openPreview(path) {
  const token = ++previewToken;
  const dialog = document.getElementById('tfg-preview');
  const body = dialog.querySelector('.tfg-preview__body');
  dialog.querySelector('.tfg-dialog__title').textContent = path;
  body.replaceChildren(el('p', { class: 'tfg-hint' }, 'Loading…'));
  dialog.showModal();
  const file = state.files.get(path);
  if (file?.size > PREVIEW_MAX) {
    body.replaceChildren(el('p', {}, `This file is too large to preview (${filesize(file.size)}).`));
    return;
  }
  try {
    const response = await fetch(fileUrl(state.data.base, path));
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    const text = await response.text();
    if (token !== previewToken) return; // another preview was opened meanwhile
    if (path.endsWith('.tsv')) body.replaceChildren(tsvTable(text));
    else if (path.endsWith('.json')) {
      let pretty = text;
      try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch { /* keep raw */ }
      body.replaceChildren(el('pre', { class: 'tfg-pre' }, pretty));
    } else body.replaceChildren(el('pre', { class: 'tfg-pre' }, text));
  } catch (error) {
    if (token !== previewToken) return;
    body.replaceChildren(el('p', { class: 'tfg-error' }, `Could not load ${path} (${error.message}).`));
  }
}

function tsvTable(text) {
  const rows = text.split(/\r?\n/).filter((line) => line.length).map((line) => line.split('\t'));
  const limit = 500;
  const [head, ...body] = rows;
  const table = el('table', { class: 'tfg-table' },
    el('thead', {}, el('tr', {}, (head || []).map((h) => el('th', { scope: 'col' }, h)))),
    el('tbody', {}, body.slice(0, limit).map((r) => el('tr', {}, r.map((c) => el('td', {}, c))))));
  const wrap = el('div', { class: 'tfg-table-wrap' }, table);
  if (body.length > limit) wrap.append(el('p', { class: 'tfg-hint' }, `Showing ${limit} of ${body.length} rows.`));
  return wrap;
}
