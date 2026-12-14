// Template profile page: file panel, niivue viewer, layers, readout, shareable state.
import { confirmDialog, copyText, el, filesize, fileUrl, niftiInfo, shortName, wireButtons } from './util.js';
import { COLORMAPS, MESH_PREFERENCE, meshKey, pickGeometry, Viewer } from './viewer.js';

const MIME = 'application/x-tfgallery-file';
const VIEWABLE = new Set(['volume', 'mesh', 'meshdata']);
const PREVIEWABLE = new Set(['table', 'json', 'text']);
const PREVIEW_MAX = 2 * 1000 ** 2;

const root = document.getElementById('tfg-profile');
const stage = root.querySelector('.tfg-stage');
const stageMsg = root.querySelector('.tfg-stage__msg');
const listRoot = root.querySelector('.tfg-files__list');
const dataUrl = new URL(root.dataset.tfgData, window.location.href);
// Pages of the atlases and license texts (URLs relative to this page)
const pages = JSON.parse(root.dataset.tfgPages || '{}');
const CLIENT_KEY = 'tfgallery-client';
const state = {
  data: null, files: new Map(), viewer: null, restoring: false, busy: false, containers: [],
  // What the page shows: one cohort, one resolution and one density (null when not applicable)
  scope: { cohort: null, res: null, den: null, all: false },
  atlasCards: new Map(),
  // The python client the snippets are for: '26' or '25' (names before TemplateFlow 2.0)
  client: '26',
  // Earlier names of renamed files (TemplateFlow 2.0), for links shared before the renames
  renamed: new Map(),
};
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
  state.renamed = new Map(state.data.files.flatMap((f) => (f.formerly || []).map((old) => [old, f.path])));
  const saved = parseHash();
  for (const layer of saved?.layers || []) layer.path = state.renamed.get(layer.path) ?? layer.path;
  initClient();
  initScope(saved);
  renderScopeControls();
  buildFilePanel();
  buildAtlasPanel();
  wireTabs();
  wireClient();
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
  wireScope();
  wireAtlasPanel();
  wireDropzone();
  wireLayers();
  wireHover();

  if (saved && saved.layers.length) await restore(saved);
  else await loadDefault();
}

/** Run page-level changes (scope switches, atlas loads) one after another. */
let chain = Promise.resolve();

function serial(task) {
  const run = chain.then(async () => {
    state.busy = true;
    try {
      return await task();
    } finally {
      state.busy = false;
    }
  });
  chain = run.catch((error) => console.error(error));
  return run;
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

const headers = new Map();

/** Shape and in-memory size of a volume (cached; null when its header cannot be read). */
function volumeInfo(file) {
  if (file.kind !== 'volume' || !/\.nii(\.gz)?$/.test(file.path)) return Promise.resolve(null);
  if (!headers.has(file.path)) headers.set(file.path, niftiInfo(fileUrl(state.data.base, file.path)));
  return headers.get(file.path);
}

/**
 * Ask before loading files that are large to download, or large once decompressed (4D
 * maps such as DiFuMo's are small to download but take gigabytes of memory).
 */
async function allowed(files) {
  if (!files.length) return true;
  const size = files.reduce((sum, f) => sum + (f.size || 0), 0);
  const infos = await Promise.all(files.map(volumeInfo));
  const memory = infos.reduce((sum, info) => sum + (info?.bytes || 0), 0);
  const frames = Math.max(1, ...infos.map((info) => info?.frames || 1));
  const heavy = memory > (state.data.memory_guard ?? Infinity);
  if (size <= state.data.guard && !heavy) return true;
  const names = files.map((f) => shortName(f.name, state.data.id)).join(', ');
  const what = heavy
    ? `${names} is a ${filesize(size)} download, but takes about ${filesize(memory)} of memory once decompressed${
      frames > 1 ? ` (${frames} volumes)` : ''}. Loading it may make this page slow, unresponsive or crash it.`
    : `${names} is ${filesize(size)}. Loading it may take a while and use a lot of memory.`;
  return confirmDialog(document.getElementById('tfg-confirm'), what);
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

// --- Scope: cohort, resolution and density --------------------------------------------
// The cohort (next to the template name), the resolution and the density (on the right of
// the toolbar) select what the viewer shows and which files the panel lists. Changing one
// swaps the layers shown for their version in the new scope.

const sameValue = (a, b) => (a === undefined || a === null || b === undefined || b === null ? false
  : /^\d+$/.test(String(a)) && /^\d+$/.test(String(b)) ? Number(a) === Number(b) : String(a) === String(b));
const collator = new Intl.Collator(undefined, { numeric: true });

function unique(values) {
  const out = [];
  for (const v of values) {
    if (v !== undefined && v !== null && !out.some((o) => sameValue(o, v))) out.push(v);
  }
  return out;
}

/** Vertices per hemisphere of a ``den`` value (e.g. 32k), for sorting. */
function densityValue(den) {
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(String(den));
  if (!match) return Infinity;
  return Number(match[1]) * ({ k: 1e3, m: 1e6 }[match[2]?.toLowerCase()] || 1);
}

function resolution(res) {
  return (state.data.resolutions || []).find((r) => sameValue(r.id, res)) || null;
}

/** Voxel volume (mm^3) of a ``res`` value, when the metadata give its voxel size. */
function resVoxel(res) {
  const zooms = resolution(res)?.zooms;
  return zooms?.length ? zooms.slice(0, 3).reduce((a, b) => a * b, 1) : null;
}

function resLabel(res) {
  const label = resolution(res)?.label;
  return label && !label.startsWith('res-') ? `${label} (res-${res})` : `res-${res}`;
}

function cohortLabel(cohort) {
  return (state.data.cohorts || []).find((c) => sameValue(c.id, cohort))?.label || `cohort-${cohort}`;
}

const inCohort = (file, cohort = state.scope.cohort) => !cohort || !file.entities?.cohort
  || sameValue(file.entities.cohort, cohort);

/** The default image and its versions at other resolutions and cohorts. */
function backgroundVariants() {
  const view = state.data.default;
  if (!view || view.kind !== 'volume') return [];
  if (view.variants?.length) return view.variants;
  const file = state.files.get(view.layers[0]);
  return file ? [{ path: file.path, res: file.entities?.res ?? null, cohort: file.entities?.cohort ?? null }] : [];
}

/** The cohorts, resolutions and densities to choose from (within ``cohort``). */
function scopeOptions(cohort = state.scope.cohort) {
  const files = state.data.files.filter((f) => !f.missing);
  const cohorts = unique(files.map((f) => f.entities?.cohort)).sort(collator.compare);
  const res = unique(backgroundVariants()
    .filter((v) => !cohort || v.cohort === null || v.cohort === undefined || sameValue(v.cohort, cohort))
    .map((v) => v.res))
    .sort((a, b) => (resVoxel(a) ?? Infinity) - (resVoxel(b) ?? Infinity) || collator.compare(a, b));
  const den = unique(files.filter((f) => f.kind === 'mesh' && inCohort(f, cohort)).map((f) => f.entities?.den))
    .sort((a, b) => densityValue(a) - densityValue(b));
  return { cohorts, res: res.length > 1 ? res : [], den: den.length > 1 ? den : [] };
}

/** The resolution in ``options`` closest to ``res`` (by voxel size). */
function closestRes(options, res) {
  const exact = options.find((r) => sameValue(r, res));
  if (exact !== undefined) return exact;
  const target = resVoxel(res);
  if (target === null) return options[0];
  return options.slice().sort((a, b) => Math.abs(Math.log((resVoxel(a) ?? 1e9) / target))
    - Math.abs(Math.log((resVoxel(b) ?? 1e9) / target)))[0];
}

function initScope(saved) {
  const scope = state.scope;
  const view = state.data.default;
  const first = view && state.files.get(view.layers[0]);
  const e = first?.entities || {};
  const pick = (list, ...wanted) => wanted.map((w) => list.find((v) => sameValue(v, w))).find((v) => v !== undefined);
  // Shared links name the scope; older ones only their layers, which imply it
  const linked = (saved?.layers || []).map((l) => state.files.get(l.path)).filter(Boolean);
  const fromLinked = (key, kind) => linked.find((f) => (!kind || f.kind === kind) && f.entities?.[key])?.entities[key];
  const { cohorts } = scopeOptions(null);
  if (cohorts.length) scope.cohort = pick(cohorts, saved?.cohort, fromLinked('cohort'), e.cohort) ?? cohorts[0];
  const options = scopeOptions(scope.cohort);
  if (options.res.length) {
    scope.res = pick(options.res, saved?.res, fromLinked('res', 'volume'), e.res) ?? options.res[0];
  }
  if (options.den.length) {
    // Surface templates open at the density of their default surfaces; the others at the
    // finest one (where surface atlases usually are)
    scope.den = pick(options.den, saved?.den, fromLinked('den', 'mesh'), view?.kind === 'mesh' ? e.den : null)
      ?? options.den.at(-1);
  }
}

function renderScopeControls() {
  const options = scopeOptions();
  const cohortSelect = root.querySelector('select[data-scope="cohort"]');
  if (cohortSelect) {
    for (const option of cohortSelect.options) {
      option.disabled = !options.cohorts.some((c) => sameValue(c, option.value));
      if (sameValue(option.value, state.scope.cohort)) option.selected = true;
    }
    cohortSelect.disabled = false;
  }
  const fill = (key, values, label) => {
    const select = root.querySelector(`select[data-scope="${key}"]`);
    select.closest('label').hidden = !values.length;
    select.replaceChildren(...values.map((v) => el('option', { value: v, selected: sameValue(v, state.scope[key]) }, label(v))));
  };
  fill('res', options.res, resLabel);
  fill('den', options.den, (d) => `den-${d}`);
}

function wireScope() {
  for (const select of root.querySelectorAll('select[data-scope]')) {
    select.addEventListener('change', () => changeScope({ [select.dataset.scope]: select.value }));
  }
}

/** Two files are versions of each other when only ``changes`` tell them apart. */
function findTwin(file, changes) {
  const target = { ...(file.entities || {}) };
  for (const [key, value] of Object.entries(changes)) {
    if (value !== undefined && value !== null) target[key] = value;
  }
  const keys = Object.keys(target);
  return state.data.files.find((f) => {
    const e = f.entities || {};
    if (f === file || f.missing || f.kind !== file.kind || f.suffix !== file.suffix || f.ext !== file.ext) return false;
    if (Object.keys(e).length !== keys.length) return false;
    return keys.every((k) => sameValue(e[k], target[k]));
  }) || null;
}

function changeScope(changes) {
  return serial(() => applyScope(changes));
}

/** Update the scope and swap the layers shown. Returns false when the user cancelled. */
async function applyScope(changes) {
  const scope = state.scope;
  const before = { ...scope };
  if ('cohort' in changes) {
    scope.cohort = scopeOptions(null).cohorts.find((c) => sameValue(c, changes.cohort)) ?? scope.cohort;
    // The new cohort may not have the same resolutions or densities: keep the closest
    const options = scopeOptions(scope.cohort);
    scope.res = options.res.length ? closestRes(options.res, scope.res) : null;
    scope.den = options.den.length ? (options.den.find((d) => sameValue(d, scope.den)) ?? options.den.at(-1)) : null;
  }
  if ('res' in changes) scope.res = scopeOptions().res.find((r) => sameValue(r, changes.res)) ?? scope.res;
  if ('den' in changes) scope.den = scopeOptions().den.find((d) => sameValue(d, changes.den)) ?? scope.den;
  const ok = await reconcile(before);
  if (!ok) Object.assign(scope, before);
  renderScopeControls();
  buildFilePanel();
  buildAtlasPanel();
  refreshCompat();
  scheduleHash();
  return ok;
}

/** Replace the layers shown by their version in the current scope. */
async function reconcile(before) {
  const viewer = state.viewer;
  if (!viewer) return true; // no viewer (e.g. no WebGL): only the panel follows the scope
  const scope = state.scope;
  const swaps = [];
  const dropped = [];
  const resampled = [];
  for (const layer of viewer.layers) {
    if (!layer.file || layer.kind === 'meshdata') continue;
    const e = layer.file.entities || {};
    const want = {};
    if (scope.cohort && e.cohort && !sameValue(e.cohort, scope.cohort)) want.cohort = scope.cohort;
    if (layer.kind === 'volume' && scope.res && e.res && !sameValue(e.res, scope.res)
      && sameValue(e.res, before.res)) want.res = scope.res;
    if (layer.kind === 'mesh' && scope.den && e.den && !sameValue(e.den, scope.den)) want.den = scope.den;
    if (!Object.keys(want).length) continue;
    let twin = findTwin(layer.file, want);
    if (!twin && want.res && want.cohort) twin = findTwin(layer.file, { cohort: want.cohort });
    // Not every surface exists at every density (e.g. fsaverage's midthickness): use another
    if (!twin && layer.kind === 'mesh' && MESH_PREFERENCE.includes(layer.file.suffix)) twin = similarMesh(layer.file);
    if (twin && viewer.layers.some((l) => l !== layer && l.file?.path === twin.path)) twin = null;
    if (twin) swaps.push({ layer, twin, children: [] });
    else if (want.cohort || want.den) dropped.push({ layer, want });
    else resampled.push(layer);
  }
  // Surface data move with their surface
  for (const layer of viewer.layers) {
    if (layer.kind !== 'meshdata' || !layer.file) continue;
    const swap = swaps.find((s) => s.layer === layer.parent);
    if (!swap) continue;
    const want = {};
    for (const key of ['cohort', 'den']) {
      const value = swap.twin.entities?.[key];
      if (value !== undefined && !sameValue(value, layer.file.entities?.[key])) want[key] = value;
    }
    const twin = findTwin(layer.file, want);
    if (twin) swap.children.push(twin);
    else dropped.push({ layer, want });
  }
  const loads = swaps.flatMap((s) => [s.twin, ...s.children]).filter((f) => !viewer.has(f.path));
  if (!(await allowed(loads))) return false;
  if (loads.length) message(`Loading ${loads.map((f) => shortName(f.name, state.data.id)).join(', ')}…`);
  try {
    for (const { layer, twin, children } of swaps) {
      if (!viewer.layers.includes(layer)) continue;
      if (viewer.has(twin.path)) await viewer.remove(layer);
      else if (layer.kind === 'volume') await viewer.replace(layer, twin);
      else {
        const { opacity } = layer;
        await viewer.remove(layer);
        await viewer.add(twin, { opacity });
        for (const child of children) await viewer.add(child);
      }
    }
    for (const { layer } of dropped) {
      if (viewer.layers.includes(layer)) await viewer.remove(layer);
    }
    clearMessage();
  } catch (error) {
    console.error(error);
    message(`Could not load ${loads.map((f) => f.name).join(', ')}: ${error.message || error}`);
  }
  if (!viewer.layers.length) await loadDefault();
  const parts = [];
  if (dropped.length) {
    parts.push(`Removed ${dropped.map(({ layer, want }) => `${displayName(layer.file)} (no ${
      Object.entries(want).map(([k, v]) => `${k}-${v}`).join(', ')} version)`).join('; ')}.`);
  }
  if (resampled.length) {
    parts.push(`${resampled.map((l) => displayName(l.file)).join(', ')} ${resampled.length === 1 ? 'has' : 'have'
    } no res-${scope.res} version: shown resampled.`);
  }
  if (parts.length) notice(parts.join(' '));
  return true;
}

/** When the background changes resolution (e.g. after a removal), the scope follows it. */
function syncScopeFromLayers() {
  if (state.busy || state.restoring || !state.scope.res) return;
  const base = state.viewer.layers.find((l) => l.kind === 'volume' && l.file);
  const res = base?.file.entities?.res;
  if (!res || sameValue(res, state.scope.res)) return;
  const option = scopeOptions().res.find((r) => sameValue(r, res));
  if (option === undefined) return;
  state.scope.res = option;
  renderScopeControls();
  buildFilePanel();
  buildAtlasPanel();
}

// --- Default view ------------------------------------------------------------------------

/** The default image (or surfaces), in the current scope. */
function defaultFiles() {
  const view = state.data.default;
  if (!view) return [];
  const scope = state.scope;
  return view.layers.map((path) => state.files.get(path)).filter(Boolean).map((file) => {
    const e = file.entities || {};
    const want = {};
    if (scope.cohort && e.cohort && !sameValue(e.cohort, scope.cohort)) want.cohort = scope.cohort;
    if (file.kind === 'volume' && scope.res && e.res && !sameValue(e.res, scope.res)) want.res = scope.res;
    if (file.kind === 'mesh' && scope.den && e.den && !sameValue(e.den, scope.den)) want.den = scope.den;
    if (!Object.keys(want).length) return file;
    return findTwin(file, want)
      || (want.res && want.cohort ? findTwin(file, { cohort: want.cohort }) : null)
      || (file.kind === 'mesh' ? similarMesh(file) : null);
  }).filter(Boolean);
}

/** A surface of the same hemisphere in the current scope, when ``file`` has no twin there. */
function similarMesh(file) {
  const scope = state.scope;
  const order = ['veryinflated', 'inflated'].includes(file.suffix)
    ? ['veryinflated', 'inflated', ...MESH_PREFERENCE] : MESH_PREFERENCE;
  const hemi = file.entities?.hemi;
  const rank = (f) => [f.suffix === file.suffix ? 0 : 1, order.indexOf(f.suffix), f.entities?.desc ? 1 : 0];
  return state.data.files.filter((f) => f.kind === 'mesh' && !f.missing && inCohort(f)
    && (hemi ? sameValue(f.entities?.hemi, hemi) : !f.entities?.hemi)
    && (!scope.den || sameValue(f.entities?.den, scope.den)) && order.includes(f.suffix))
    .sort((a, b) => {
      const [ra, rb] = [rank(a), rank(b)];
      return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2];
    })[0] || null;
}

async function loadDefault() {
  const files = defaultFiles();
  if (!files.length) {
    message('This template has no default image. Add files from the panel.');
    return;
  }
  const size = files.reduce((sum, f) => sum + (f.size || 0), 0);
  if (size > state.data.guard) {
    const label = (f) => `${shortName(f.name, state.data.id)} (${filesize(f.size)})`;
    const actions = el('p', { class: 'tfg-stage__actions' });
    // The largest version (i.e. the finest resolution) that fits under the size guard
    const lighter = backgroundVariants()
      .map((v) => state.files.get(v.path))
      .filter((f) => f && !f.missing && f.size && f.size <= state.data.guard && inCohort(f))
      .sort((a, b) => b.size - a.size)[0];
    if (lighter) {
      const quick = el('button', { type: 'button', class: 'tfg-btn tfg-btn--primary' }, `Load ${label(lighter)}`);
      quick.addEventListener('click', () => (state.scope.res && lighter.entities?.res
        ? changeScope({ res: lighter.entities.res }) : show([lighter])));
      actions.append(quick, ' ');
    }
    const full = el('button', { type: 'button', class: `tfg-btn${lighter ? '' : ' tfg-btn--primary'}` },
      `Load ${files.map(label).join(' + ')}`);
    full.addEventListener('click', () => show(files));
    actions.append(full);
    message(`The finest image of ${state.data.id} is ${filesize(size)}.`, actions);
    return;
  }
  await show(files);
}

// --- Viewer events: layers, readout, URL --------------------------------------------

function onViewerEvent(type, payload) {
  if (type === 'layers') {
    renderLayers();
    markLoaded();
    syncScopeFromLayers();
    refreshCompat();
    refreshAtlasCards();
    updateLicense();
  }
  if (type === 'location') renderReadout(payload);
  if (type === 'state') syncToolbar();
  scheduleHash();
}

function syncToolbar() {
  root.querySelector('[data-view-select]').value = state.viewer.view;
}

function wireToolbar() {
  root.querySelector('[data-view-select]').addEventListener('change', (event) => {
    state.viewer.setView(event.target.value);
  });
  root.querySelector('.tfg-toolbar').addEventListener('click', (event) => {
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
  for (const key of ['cohort', 'res', 'den']) {
    if (state.scope[key]) params.set(key, state.scope[key]);
  }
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
  return {
    view: params.get('view'), xyz: xyz && xyz.length === 3 && xyz.every(Number.isFinite) ? xyz : null, layers,
    cohort: params.get('cohort'), res: params.get('res'), den: params.get('den'),
  };
}

async function restore(saved) {
  state.restoring = true;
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
  } finally {
    state.restoring = false;
  }
  // Links from before the scope was saved: follow the background's resolution
  syncScopeFromLayers();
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
// "dim" files can be added but change what you see (another resolution or density, a
// registration sphere, an extra surface); "off" files cannot be overlaid (another cohort,
// no surface to show them on).

const ALIGNED_SURFACES = new Set(['midthickness', 'pial', 'white', 'boundary']);

function reference() {
  const scope = state.scope;
  const layers = state.viewer ? state.viewer.layers.filter((l) => l.file) : [];
  const base = layers.find((l) => l.kind === 'volume');
  const mesh = layers.find((l) => l.kind === 'mesh' && l.file.entities?.den);
  const den = mesh?.file.entities?.den ?? scope.den;
  if (base) return { kind: 'volume', res: base.file.entities?.res ?? scope.res, den };
  if (mesh || layers.some((l) => l.kind === 'mesh')) return { kind: 'mesh', res: null, den };
  if (state.viewer?.layers.length) return null; // only local files: nothing to compare with
  // Nothing loaded yet: compare with what the default view is going to show
  const first = defaultFiles()[0];
  if (!first) return { kind: null, res: scope.res, den: scope.den };
  return { kind: first.kind, res: first.entities?.res ?? scope.res, den: first.entities?.den ?? scope.den };
}

function compat(file, ref) {
  if (!VIEWABLE.has(file.kind) || file.missing) return { state: 'ok' };
  const e = file.entities || {};
  const cohort = state.scope.cohort;
  if (cohort && e.cohort && !sameValue(e.cohort, cohort)) {
    return { state: 'off', reason: `Belongs to cohort-${e.cohort}, a different anatomy from the one shown (cohort-${cohort}). Choose that cohort next to the template name to view it.` };
  }
  if ((file.kind === 'mesh' || file.kind === 'meshdata') && ref?.den && e.den && !sameValue(e.den, ref.den)) {
    return { state: 'dim', reason: `den-${e.den}, while the density shown is den-${ref.den}: it ${
      file.kind === 'mesh' ? 'is a separate surface' : 'loads its own surface'}.` };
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
    const twin = findTwin(file, { res: ref.res });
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
  row.title = fileTitle(file, fit.reason);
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
  // Only the files listed in the scope (other cohorts are folded away)
  for (const file of state.data.files) {
    if (placement(file) !== 'main') continue;
    const fit = compat(file, ref);
    if (fit.state !== 'ok') counts[fit.state] += 1;
  }
  if (!counts.dim && !counts.off) {
    line.hidden = true;
    return;
  }
  line.hidden = false;
  // el() drops null children (replaceChildren would print "null")
  line.replaceChildren(el('span', {},
    counts.dim ? el('span', { class: 'tfg-legend-dim' }, `${counts.dim} dimmed`) : null,
    counts.dim && counts.off ? ', ' : null,
    counts.off ? el('span', { class: 'tfg-legend-off' }, `${counts.off} cannot be overlaid`) : null,
    ' on the image shown. Point at a file to see why.'));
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

/** Tooltip of a file: its path, earlier names and why it is dimmed. */
function fileTitle(file, reason) {
  return [file.path, file.formerly?.length ? `formerly ${file.formerly.join(', ')}` : null, reason]
    .filter(Boolean).join('\n');
}

function fileRow(file) {
  if (file.missing) {
    const label = state.data.missing_label || 'missing';
    const why = file.missing_reason || (label === 'missing' ? 'not available for direct download' : 'not in this preview');
    return el('li', { class: `tfg-file tfg-file--${file.kind} is-missing`, dataset: { path: file.path },
      title: fileTitle(file, why) },
    el('span', { class: 'tfg-file__name' }, displayName(file)),
    el('span', { class: 'tfg-file__size' }, label),
    el('span', { class: 'tfg-file__why' }, why),
    el('span', { class: 'tfg-file__actions' }, snippetButton(file)));
  }
  const viewable = VIEWABLE.has(file.kind);
  const previews = [];
  if (PREVIEWABLE.has(file.kind)) previews.push(['view', file.path]);
  if (file.tsv) previews.push(['tsv', file.tsv]);
  if (file.json) previews.push(['json', file.json]);
  const row = el('li', {
    class: `tfg-file tfg-file--${file.kind}${state.viewer?.has(file.path) ? ' is-loaded' : ''}`,
    draggable: viewable ? 'true' : null, title: fileTitle(file), dataset: { path: file.path },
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

/** The "py" button of a file, for the client chosen in "Get it". */
function snippetButton(file) {
  const legacy = state.client === '25';
  if (legacy && file.needs_26) {
    return el('span', { class: 'tfg-tag tfg-tag--na', tabindex: '0',
      title: 'New in TemplateFlow 2.0: the python client 25.x does not know this file. Choose 26.0 in "Get it".',
      'aria-label': `${displayName(file)} is new in TemplateFlow 2.0: no snippet for the client 25.x` }, '26.0');
  }
  const snippet = legacy ? file.legacy_snippet : file.snippet;
  if (!snippet) return null;
  const approximate = (legacy ? file.legacy_snippet_exact : file.snippet_exact) === false;
  const note = approximate ? '  # may also return similar files: the client cannot select this one by name' : '';
  const client = legacy ? ' (client 25.x)' : '';
  return el('button', { type: 'button', class: `tfg-tag${approximate ? ' tfg-tag--warn' : ''}`,
    title: `Copy${client}: ${snippet}${approximate ? ' (approximate)' : ''}`,
    'aria-label': `Copy the Python snippet${client} for ${displayName(file)}`,
    dataset: { copy: `from templateflow import api as tflow\n${snippet}${note}` } }, 'py');
}

// --- Python client -------------------------------------------------------------------
// The tabs of "Get it" choose the client every snippet is for; the choice is remembered.

function clientTabs() {
  return [...root.querySelectorAll('[data-tfg-client] [role="tab"]')];
}

function initClient() {
  let saved = null;
  try {
    saved = window.localStorage.getItem(CLIENT_KEY);
  } catch { /* storage disabled */ }
  const keys = clientTabs().map((t) => t.dataset.client);
  state.client = keys.includes(saved) ? saved : (keys[0] || '26');
  showClient();
}

function showClient() {
  for (const tab of clientTabs()) {
    const on = tab.dataset.client === state.client;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !on;
  }
}

function setClient(key, focus) {
  if (key === state.client) return;
  state.client = key;
  try {
    window.localStorage.setItem(CLIENT_KEY, key);
  } catch { /* storage disabled */ }
  showClient();
  if (focus) clientTabs().find((t) => t.dataset.client === key)?.focus();
  buildFilePanel();
  refreshCompat();
  refreshAtlasCards();
}

function wireClient() {
  const tabs = clientTabs();
  for (const tab of tabs) {
    tab.addEventListener('click', () => setClient(tab.dataset.client));
    tab.addEventListener('keydown', (event) => {
      const index = tabs.indexOf(tab);
      const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      setClient(tabs[(next + tabs.length) % tabs.length].dataset.client, true);
    });
  }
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

/** Where the Files tab lists a file: in the scope, under "Other cohorts", or not at all. */
function placement(file) {
  const e = file.entities || {};
  const scope = state.scope;
  if (scope.cohort && e.cohort && !sameValue(e.cohort, scope.cohort)) return 'other';
  if (!scope.all && scope.res && e.res && !sameValue(e.res, scope.res)) return 'hidden';
  if (!scope.all && scope.den && e.den && file.kind !== 'volume' && !sameValue(e.den, scope.den)) return 'hidden';
  return 'main';
}

function buildFilePanel() {
  const { data } = state;
  // Keep the sections the user opened or closed across rebuilds (scope changes)
  const remembered = new Map([...listRoot.querySelectorAll('details[data-key]')]
    .map((d) => [d.dataset.key, d.open]));
  const isOpen = (key, fallback) => (remembered.has(key) ? remembered.get(key) : fallback);
  state.containers = [];
  const main = [];
  const others = new Map();
  let hidden = 0;
  for (const file of data.files) {
    const where = placement(file);
    if (where === 'main') main.push(file);
    else if (where === 'hidden') hidden += 1;
    else {
      const cohort = file.entities.cohort;
      const key = [...others.keys()].find((c) => sameValue(c, cohort)) ?? cohort;
      if (!others.has(key)) others.set(key, []);
      others.get(key).push(file);
    }
  }
  const hasAtlasTab = Boolean(root.querySelector('.tfg-ptabs'));
  const sections = new Map(Object.keys(data.sections).map((k) => [k, []]));
  for (const file of main) (sections.get(file.section) || sections.get('other')).push(file);
  const nodes = [];
  for (const [key, files] of sections) {
    if (!files.length) continue;
    // With an Atlases tab, the atlas files here are the complete list: folded by default
    const open = key === 'atlases' ? !hasAtlasTab : files.length <= 40;
    const details = el('details', { class: `tfg-sec tfg-sec--${key}`, dataset: { section: key, key: `sec/${key}` },
      open: isOpen(`sec/${key}`, open) },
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
        const fam = el('details', { class: 'tfg-family', dataset: { family, key: `fam/${family}` },
          open: isOpen(`fam/${family}`, !hasAtlasTab) },
        el('summary', {}, el('b', {}, family), ' ', el('small', {},
          `${members.length} file${members.length === 1 ? '' : 's'}`),
        info?.Name && info.Name !== family ? el('span', { class: 'tfg-family__name' }, info.Name) : null),
        hasAtlasTab ? null : familyMeta(info), ul);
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
  if (others.size) {
    const count = [...others.values()].reduce((n, files) => n + files.length, 0);
    const group = el('details', { class: 'tfg-sec tfg-sec--others', dataset: { key: 'others' },
      open: isOpen('others', false) },
    el('summary', {}, 'Other cohorts ', el('small', {}, String(count))));
    for (const [cohort, files] of [...others].sort(([a], [b]) => collator.compare(a, b))) {
      const ul = el('ul', { class: 'tfg-file-list' });
      const sub = el('details', { class: 'tfg-family', dataset: { key: `others/${cohort}` },
        open: isOpen(`others/${cohort}`, false) },
      el('summary', {}, cohortLabel(cohort), ' ', el('small', {}, String(files.length))), ul);
      group.append(sub);
      container(sub, files, ul);
    }
    nodes.push(group);
  }
  if (!nodes.length) nodes.push(el('p', { class: 'tfg-hint' }, 'No files in this scope.'));
  listRoot.replaceChildren(...nodes);
  renderScopeLine(hidden);
  const query = root.querySelector('.tfg-files__filter').value;
  if (query.trim()) applyFilter(query);
}

/** "res-01 only: 120 files at other resolutions are hidden. Show them" */
function renderScopeLine(hidden) {
  const line = root.querySelector('[data-tfg-scope]');
  const scope = state.scope;
  const parts = [scope.res && resLabel(scope.res), scope.den && `den-${scope.den}`].filter(Boolean);
  const what = [scope.res && 'resolutions', scope.den && 'densities'].filter(Boolean).join(' or ');
  if (!parts.length || (!hidden && !scope.all)) {
    line.hidden = true;
    return;
  }
  line.hidden = false;
  const toggle = el('button', { type: 'button', class: 'tfg-link', dataset: { scopeAll: '' } },
    scope.all ? `Only ${parts.join(', ')}` : 'Show them');
  line.replaceChildren(el('span', {}, scope.all
    ? `Listing every ${what.replace('resolutions', 'resolution').replace('densities', 'density')}. `
    : `Listing ${parts.join(', ')}: ${hidden} file${hidden === 1 ? '' : 's'} at other ${what} ${hidden === 1 ? 'is' : 'are'} hidden. `),
  toggle);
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
  if (info.Authors) parts.push(el('p', {}, `Authors: ${[].concat(info.Authors).join(', ')}`));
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
    // Earlier names match too: searching "atlas-v3" finds the files renamed in TemplateFlow 2.0
    const rows = box.files.filter((f) => f.path.toLowerCase().includes(q)
      || (f.formerly || []).some((old) => old.toLowerCase().includes(q)));
    box.details.hidden = !rows.length;
    if (rows.length) {
      box.details.open = true;
      box.render(rows);
    }
  }
  // Sections made of groups (atlas families, other cohorts) follow their groups
  for (const section of listRoot.querySelectorAll('.tfg-sec--atlases, .tfg-sec--others')) {
    section.hidden = Boolean(q) && !section.querySelector('.tfg-family:not([hidden])');
    if (q && !section.hidden) section.open = true;
  }
}

function wireFilePanel() {
  root.querySelector('.tfg-files__filter').addEventListener('input', (event) => applyFilter(event.target.value));
  root.querySelector('[data-tfg-scope]').addEventListener('click', (event) => {
    if (!event.target.closest('[data-scope-all]')) return;
    state.scope.all = !state.scope.all;
    buildFilePanel();
    refreshCompat();
    root.querySelector('[data-tfg-scope] [data-scope-all]')?.focus();
  });
  listRoot.addEventListener('click', (event) => {
    const add = event.target.closest('[data-add]');
    if (add) addFromPanel(add.dataset.add);
    const preview = event.target.closest('[data-preview]');
    if (preview) openPreview(preview.dataset.preview);
  });
  listRoot.addEventListener('dblclick', (event) => {
    const row = event.target.closest('.tfg-file[draggable="true"]');
    if (row && !event.target.closest('button')) addFromPanel(row.dataset.path);
  });
  listRoot.addEventListener('dragstart', (event) => {
    const row = event.target.closest('.tfg-file[draggable="true"]');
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

// --- Panel tabs -----------------------------------------------------------------------

function wireTabs() {
  const tabs = [...root.querySelectorAll('.tfg-ptabs [role="tab"]')];
  if (!tabs.length) return;
  const select = (tab, focus) => {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
    }
    if (focus) tab.focus();
  };
  for (const tab of tabs) {
    tab.addEventListener('click', () => select(tab));
    tab.addEventListener('keydown', (event) => {
      const index = tabs.indexOf(tab);
      const next = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      select(tabs[(next + tabs.length) % tabs.length], true);
    });
  }
  state.selectTab = (name) => {
    const tab = tabs.find((t) => t.id === `tfg-tab-${name}`);
    if (tab) select(tab);
  };
}

// --- Atlases tab ----------------------------------------------------------------------
// One card per atlas family: pick a variant (desc, scale, dseg/probseg...) and load it.
// Variants follow the scope: the cohort shown, the closest resolution, both hemispheres
// of surface atlases. One variant per family is shown at a time.

const VARIANT_FIXED = new Set(['tpl', 'atlas', 'res', 'den', 'hemi', 'cohort']);
const VARIANT_CLASSES = { volume: 'Volumes', surface: 'Surfaces', region: 'Region surfaces' };

/** The variants of an atlas family in the current cohort, labelled by what tells them apart. */
function atlasGroups(family) {
  const groups = new Map();
  for (const file of state.data.files) {
    if (file.family !== family || !VIEWABLE.has(file.kind) || file.missing || !inCohort(file)) continue;
    // In file-name order (e.g. seg before scale), for the labels
    const rest = Object.entries(file.entities || {}).filter(([k]) => !VARIANT_FIXED.has(k));
    const cls = file.kind === 'volume' ? 'volume' : file.kind === 'mesh' ? 'region' : 'surface';
    const key = JSON.stringify([cls, file.suffix || '', rest.slice().sort(([a], [b]) => a.localeCompare(b))]);
    if (!groups.has(key)) groups.set(key, { key, cls, suffix: file.suffix, rest: Object.fromEntries(rest), files: [] });
    groups.get(key).files.push(file);
  }
  const list = [...groups.values()];
  const keys = [...new Set(list.flatMap((g) => Object.keys(g.rest)))]
    .filter((k) => new Set(list.map((g) => g.rest[k] ?? '')).size > 1);
  const suffixVaries = new Set(list.map((g) => g.suffix)).size > 1;
  for (const group of list) {
    const parts = keys.filter((k) => group.rest[k] !== undefined)
      .map((k) => (k === 'desc' ? group.rest[k] : `${k}-${group.rest[k]}`));
    if (suffixVaries || !parts.length) parts.push(group.suffix || group.cls);
    group.label = parts.join(' · ');
  }
  // Discrete parcellations first (the card opens on one), then probabilistic maps, masks...
  const order = Object.keys(VARIANT_CLASSES);
  const suffixes = ['dseg', 'probseg', 'mask'];
  const rank = (g) => (suffixes.includes(g.suffix) ? suffixes.indexOf(g.suffix) : suffixes.length);
  return list.sort((a, b) => order.indexOf(a.cls) - order.indexOf(b.cls) || rank(a) - rank(b)
    || collator.compare(a.label, b.label));
}

/** The files a variant loads in the current view, and how they differ from it. */
function pickFiles(group) {
  const ref = reference();
  let files = group.files;
  if (group.cls === 'volume') {
    const wanted = ref?.res ?? state.scope.res;
    if (files.some((f) => f.entities?.res)) {
      const exact = wanted ? files.filter((f) => sameValue(f.entities?.res, wanted)) : [];
      if (exact.length) return { files: exact.slice(0, 1) };
      const res = closestRes(unique(files.map((f) => f.entities?.res)), wanted);
      return { files: files.filter((f) => sameValue(f.entities?.res, res)).slice(0, 1), res, resampled: Boolean(wanted) };
    }
    return { files: files.slice(0, 1) };
  }
  if (group.cls === 'surface') {
    const densities = unique(files.map((f) => f.entities?.den)).sort((a, b) => densityValue(b) - densityValue(a));
    if (densities.length) {
      const wanted = ref?.den ?? state.scope.den;
      const den = densities.find((d) => sameValue(d, wanted)) ?? densities[0];
      files = files.filter((f) => sameValue(f.entities?.den, den));
      return { files, den, switchDen: Boolean(wanted) && !sameValue(den, wanted) };
    }
    return { files };
  }
  return { files: files.slice(0, 1) };
}

function familyLicense(family) {
  const found = state.data.files.find((f) => f.family === family && f.asset_license)?.asset_license;
  if (found?.status === 'different') {
    const badge = el('span', { class: `tfg-lic tfg-lic--${found.family || 'unreviewed'}`, title: found.raw || found.label }, found.label);
    // The text of the atlas license, when the Archive holds it
    const texts = state.data.atlases.find((a) => a.family === family)?.license?.texts || [];
    const url = texts.map((t) => pages.licenses?.[`${t.scope}:${t.id}`]).find(Boolean);
    return url ? el('a', { href: url, class: 'tfg-atlas__lictext', title: `Read the text of ${texts[0].id}` }, badge) : badge;
  }
  if (found?.status === 'unrecorded') {
    return el('span', { class: 'tfg-atlas__lic is-unrecorded', title: 'TemplateFlow does not record a license for this atlas: check its publications.' },
      'License not recorded');
  }
  return el('span', { class: 'tfg-atlas__lic' }, 'Template license');
}

function buildAtlasPanel() {
  const list = root.querySelector('.tfg-atlases');
  if (!list) return;
  const selected = new Map([...state.atlasCards].map(([family, c]) => [family, c.select?.value]));
  state.atlasCards = new Map();
  list.replaceChildren(...state.data.atlases.map((atlas) => atlasCard(atlas, selected.get(atlas.family))));
  const scope = state.scope;
  const where = [scope.cohort && `cohort-${scope.cohort}`, scope.res && resLabel(scope.res), scope.den && `den-${scope.den}`]
    .filter(Boolean);
  root.querySelector('[data-tfg-atlas-scope]').textContent = where.length
    ? `Variants for ${where.join(', ')}. One variant of each atlas is shown at a time.`
    : 'One variant of each atlas is shown at a time.';
}

function atlasCard(atlas, previous) {
  const { family } = atlas;
  const meta = atlas.meta || {};
  const groups = atlasGroups(family);
  const card = el('li', { class: 'tfg-atlas', dataset: { family } },
    el('div', { class: 'tfg-atlas__head' },
      pages.atlases?.[family]
        ? el('a', { class: 'tfg-atlas__id', href: pages.atlases[family], title: `The page of ${family}` }, family)
        : el('b', { class: 'tfg-atlas__id' }, family),
      el('small', {}, `${groups.length} variant${groups.length === 1 ? '' : 's'}`),
      familyLicense(family)),
    meta.Name && meta.Name !== family ? el('p', { class: 'tfg-atlas__name' }, String(meta.Name)) : null);
  const about = familyMeta(meta);
  if (!groups.length) {
    card.classList.add('is-off');
    card.append(el('p', { class: 'tfg-hint' }, state.scope.cohort
      ? `Not available for cohort-${state.scope.cohort}.` : 'None of its files can be shown in the viewer.'));
  } else {
    const classes = new Set(groups.map((g) => g.cls));
    const option = (g) => el('option', { value: g.key }, g.label);
    const options = classes.size > 1
      ? Object.entries(VARIANT_CLASSES).filter(([cls]) => classes.has(cls)).map(([cls, label]) =>
        el('optgroup', { label }, groups.filter((g) => g.cls === cls).map(option)))
      : groups.map(option);
    const select = el('select', { class: 'tfg-atlas__select', 'aria-label': `Variant of ${family}` }, options);
    if (previous && groups.some((g) => g.key === previous)) select.value = previous;
    else {
      // Open on a variant that matches the view (not resampled, same density) when there is one
      const fits = groups.find((g) => {
        const pick = pickFiles(g);
        return !pick.resampled && !pick.switchDen;
      });
      if (fits) select.value = fits.key;
    }
    const load = el('button', { type: 'button', class: 'tfg-btn tfg-btn--primary tfg-atlas__load',
      dataset: { atlasLoad: family } }, 'Load');
    const tools = el('span', { class: 'tfg-atlas__tools' });
    card.append(el('div', { class: 'tfg-atlas__pick' }, select, load), tools,
      el('p', { class: 'tfg-atlas__note', hidden: true }));
    state.atlasCards.set(family, { card, groups, select, load, tools });
  }
  if (about) card.append(el('details', { class: 'tfg-atlas__about' }, el('summary', {}, 'About'), about));
  if (groups.length) updateAtlasCard(family);
  return card;
}

function atlasLayers(family) {
  return state.viewer ? state.viewer.layers.filter((l) => l.file?.family === family) : [];
}

function updateAtlasCard(family) {
  const card = state.atlasCards.get(family);
  if (!card) return;
  const loaded = atlasLayers(family);
  const shown = loaded.length
    ? card.groups.find((g) => g.files.some((f) => loaded.some((l) => l.file.path === f.path))) : null;
  if (shown && !state.busy) card.select.value = shown.key;
  card.card.classList.toggle('is-loaded', Boolean(loaded.length));
  card.load.textContent = loaded.length ? 'Remove' : 'Load';
  card.load.classList.toggle('tfg-btn--primary', !loaded.length);
  card.load.setAttribute('aria-label', `${loaded.length ? 'Remove' : 'Load'} ${family}`);
  card.load.disabled = !state.viewer;
  const group = card.groups.find((g) => g.key === card.select.value) || card.groups[0];
  const pick = pickFiles(group);
  const size = pick.files.reduce((sum, f) => sum + (f.size || 0), 0);
  const single = pick.files.length === 1 ? pick.files[0] : null;
  card.tools.replaceChildren(...[
    el('span', { class: 'tfg-file__size' }, `${pick.files.length > 1 ? `${pick.files.length} files, ` : ''}${filesize(size)}`),
    single?.tsv ? el('button', { type: 'button', class: 'tfg-tag', title: `Preview ${single.tsv}`,
      'aria-label': `Preview the labels of ${family}`, dataset: { preview: single.tsv } }, 'labels') : null,
    single?.json ? el('button', { type: 'button', class: 'tfg-tag', title: `Preview ${single.json}`,
      'aria-label': `Preview the metadata of ${family}`, dataset: { preview: single.json } }, 'json') : null,
    single ? snippetButton(single) : null].filter(Boolean));
  const note = card.card.querySelector('.tfg-atlas__note');
  const ref = reference();
  const text = pick.resampled
    ? `Not available at ${resLabel(ref?.res ?? state.scope.res)}: the ${resLabel(pick.res)} version is shown resampled.`
    : pick.switchDen ? `Only at den-${pick.den}: loading it switches the density to den-${pick.den}.` : '';
  note.textContent = text;
  note.hidden = !text;
}

function refreshAtlasCards() {
  for (const family of state.atlasCards.keys()) updateAtlasCard(family);
}

function wireAtlasPanel() {
  const list = root.querySelector('.tfg-atlases');
  if (!list) return;
  refreshAtlasCards(); // the viewer is ready: enable the buttons
  list.addEventListener('click', (event) => {
    const load = event.target.closest('[data-atlas-load]');
    if (load) {
      const family = load.dataset.atlasLoad;
      if (atlasLayers(family).length) removeAtlas(family);
      else loadAtlas(family);
    }
    const preview = event.target.closest('[data-preview]');
    if (preview) openPreview(preview.dataset.preview);
  });
  list.addEventListener('change', (event) => {
    const card = event.target.closest('.tfg-atlas');
    if (!card || !event.target.matches('.tfg-atlas__select')) return;
    const { family } = card.dataset;
    // Once an atlas is shown, its variant selector switches what is shown
    if (atlasLayers(family).length) loadAtlas(family);
    else updateAtlasCard(family);
  });
}

function loadAtlas(family) {
  return serial(async () => {
    const viewer = state.viewer;
    let card = state.atlasCards.get(family);
    if (!viewer || !card) return;
    const key = card.select.value;
    let pick = pickFiles(card.groups.find((g) => g.key === key) || card.groups[0]);
    if (pick.switchDen) {
      // Surface atlases are drawn on surfaces of their own density: switch to it
      if (!(await applyScope({ den: pick.den }))) return;
      card = state.atlasCards.get(family);
      card.select.value = key;
      pick = pickFiles(card.groups.find((g) => g.key === key) || card.groups[0]);
    }
    const paths = new Set(pick.files.map((f) => f.path));
    const previous = atlasLayers(family).filter((l) => !paths.has(l.file.path));
    const files = pick.files.filter((f) => !viewer.has(f.path));
    if (!(await allowed(files))) {
      updateAtlasCard(family);
      return;
    }
    for (const layer of previous) {
      if (viewer.layers.includes(layer)) await viewer.remove(layer);
    }
    await show(files);
    if (pick.resampled) {
      notice(`${family} is not available at ${resLabel(reference()?.res ?? state.scope.res)}: its ${resLabel(pick.res)} version is shown resampled.`);
    }
  });
}

function removeAtlas(family) {
  return serial(async () => {
    for (const layer of atlasLayers(family)) {
      if (state.viewer.layers.includes(layer)) await state.viewer.remove(layer);
    }
  });
}

function wireOverview() {
  root.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-focus-family]');
    if (!chip) return;
    const family = chip.dataset.focusFamily;
    const card = root.querySelector(`.tfg-atlas[data-family="${CSS.escape(family)}"]`);
    let node = card;
    if (card && state.selectTab) {
      state.selectTab('atlases');
    } else {
      applyFilter('');
      root.querySelector('.tfg-files__filter').value = '';
      const section = listRoot.querySelector('.tfg-sec--atlases');
      node = [...listRoot.querySelectorAll('.tfg-family')].find((d) => d.dataset.family === family);
      if (!section || !node) return;
      section.open = true;
      node.open = true;
    }
    if (!node) return;
    root.querySelector('.tfg-files').scrollIntoView({ behavior: 'smooth', block: 'start' });
    node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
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
