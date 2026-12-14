// niivue wrapper for template profile pages: layers, label tables, view state.
import { fileUrl } from './util.js';

const ANAT = new Set(['T1w', 'T2w', 'T2star', 'T2starw', 'T1map', 'PD', 'PDw', 'T2map', 'T2starmap',
  'FLAIR', 'PDT2', 'T1rho', 'R1map', 'R2map', 'R2starmap', 'PDmap', 'MTsat', 'UNIT1', 'angio']);
const VIEWS = {
  mpr: 'sliceTypeMultiplanar',
  ax: 'sliceTypeAxial',
  cor: 'sliceTypeCoronal',
  sag: 'sliceTypeSagittal',
  '3d': 'sliceTypeRender',
};
export const MESH_PREFERENCE = ['midthickness', 'inflated', 'veryinflated', 'pial', 'white', 'sphere', 'flat'];
export const COLORMAPS = ['gray', 'bone', 'hot', 'warm', 'cool', 'plasma', 'viridis', 'inferno',
  'red', 'green', 'blue', 'winter'];

let nextUid = 1;

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
  return response.json();
}

function volumeStyle(file, isBase) {
  if (file.suffix === 'dseg') return { colormap: 'gray', opacity: 0.6 };
  if (file.suffix === 'probseg') return { colormap: 'warm', opacity: 0.75 };
  if (file.suffix === 'mask') return { colormap: 'green', opacity: 0.4 };
  if (file.suffix === 'statmap') return { colormap: 'warm', opacity: 0.75 };
  if (isBase) return { colormap: 'gray', opacity: 1 };
  return { colormap: ANAT.has(file.suffix) ? 'gray' : 'plasma', opacity: 0.5 };
}

/** Surface data and geometry belong together when hemi, den, cohort and space agree. */
/**
 * The surface a surface-data file is shown on: same hemi/den/cohort/space, preferring
 * anatomical shapes (MESH_PREFERENCE) and plain files over desc- variants.
 */
export function pickGeometry(files, file) {
  const key = meshKey(file);
  return files
    .filter((f) => f.kind === 'mesh' && !f.missing && meshKey(f) === key && MESH_PREFERENCE.includes(f.suffix))
    .sort((a, b) => MESH_PREFERENCE.indexOf(a.suffix) - MESH_PREFERENCE.indexOf(b.suffix)
      || Boolean(a.entities?.desc) - Boolean(b.entities?.desc))[0] || null;
}

export function meshKey(file) {
  const e = file.entities || {};
  return [e.hemi, e.den, e.cohort, e.space].join('|');
}

/**
 * Upload only the data a 3D texture needs.
 *
 * For the first frame of a 4D image, niivue passes the whole 4D array to texSubImage3D
 * (later frames are sliced). WebGL reads only the first frame, but Firefox refuses any
 * array over 2 GB (e.g. DiFuMo's 1024 maps, 5.4 GB): hand it a view of the first frame.
 */
function trimUploads(gl) {
  const upload = gl.texSubImage3D.bind(gl);
  const components = new Map([
    [gl.RED, 1], [gl.RED_INTEGER, 1], [gl.RG, 2], [gl.RG_INTEGER, 2],
    [gl.RGB, 3], [gl.RGB_INTEGER, 3], [gl.RGBA, 4], [gl.RGBA_INTEGER, 4],
  ]);
  const unpackDefaults = () => [gl.UNPACK_ROW_LENGTH, gl.UNPACK_IMAGE_HEIGHT, gl.UNPACK_SKIP_PIXELS,
    gl.UNPACK_SKIP_ROWS, gl.UNPACK_SKIP_IMAGES].every((p) => !gl.getParameter(p));
  gl.texSubImage3D = (...args) => {
    const [, , , , , width, height, depth, format, , data] = args;
    const n = components.get(format);
    if (args.length === 11 && n && ArrayBuffer.isView(data) && !(data instanceof DataView)
      && data.length > width * height * depth * n && unpackDefaults()) {
      // Rows are padded to UNPACK_ALIGNMENT, except the last one
      const row = width * n * data.BYTES_PER_ELEMENT;
      const align = gl.getParameter(gl.UNPACK_ALIGNMENT) || 1;
      const bytes = Math.ceil(row / align) * align * (height * depth - 1) + row;
      args[10] = data.subarray(0, Math.min(data.length, Math.ceil(bytes / data.BYTES_PER_ELEMENT)));
    }
    return upload(...args);
  };
}

/** A distinct colour per integer label, for segmentations without a lookup table. */
function paletteColormap(max) {
  const n = Math.max(1, Math.min(Math.round(max), 5000));
  const cmap = { R: [0], G: [0], B: [0], A: [0], I: [0], labels: ['0'] };
  for (let i = 1; i <= n; i++) {
    const h = (i * 0.618033988749895) % 1;
    const [r, g, b] = hsv(h, 0.65, 0.95);
    cmap.R.push(r); cmap.G.push(g); cmap.B.push(b); cmap.A.push(255); cmap.I.push(i);
    cmap.labels.push(String(i));
  }
  return cmap;
}

/**
 * Route a label image through niivue's integer atlas shader.
 *
 * niivue's generic shader rounds any value above cal_min up to 2/256 of the colour table
 * (its "issue1139"), so with label tables longer than ~128 entries the background (0)
 * and the first labels are drawn with the colour of label 2 or 3. The atlas shader,
 * used for uint8/int16/uint16 images with the NIfTI label intent, indexes the table
 * exactly and keeps 0 transparent. Integral images of other types are converted.
 */
function useAtlasShader(vol) {
  const hdr = vol.hdr;
  if (hdr.scl_slope && hdr.scl_slope !== 1) return;
  if (hdr.scl_inter) return;
  if (![2, 4, 512].includes(hdr.datatypeCode)) {
    let min = Infinity;
    let max = -Infinity;
    for (const value of vol.img) {
      if (!Number.isInteger(value)) return;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    if (min >= 0 && max <= 65535) {
      vol.img = Uint16Array.from(vol.img);
      hdr.datatypeCode = 512;
    } else if (min >= -32768 && max <= 32767) {
      vol.img = Int16Array.from(vol.img);
      hdr.datatypeCode = 4;
    } else {
      return;
    }
    hdr.numBitsPerVoxel = 16;
  }
  hdr.intent_code = 1002; // NIFTI_INTENT_LABEL
}

function hsv(h, s, v) {
  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
  const [r, g, b] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

export class Viewer {
  /** ``mod`` is the niivue ES module (Niivue, NVImage, NVMesh...). */
  constructor(mod, canvas, data, dataUrl) {
    this.mod = mod;
    this.data = data;
    this.dataUrl = dataUrl;
    this.canvas = canvas;
    this.layers = [];
    this.view = 'mpr';
    this.location = null;
    this.listeners = new Set();
    // Scene changes run one at a time (niivue's lists are not safe under overlapping
    // loads/removals); ``pending`` holds the paths still loading.
    this.queue = Promise.resolve();
    this.pending = new Set();
    this.nv = new mod.Niivue({
      backColor: [0, 0, 0, 1],
      crosshairColor: [1, 0.3, 0.3, 1],
      show3Dcrosshair: true,
      // niivue's own drop handler replaces the whole scene: the page adds local files instead
      dragAndDropEnabled: false,
      isResizeCanvas: true,
      multiplanarLayout: 2, // MULTIPLANAR_TYPE.GRID: 2x2, fills a wide canvas
      multiplanarShowRender: 1, // SHOW_RENDER.ALWAYS: 3D render in the fourth panel
      loadingText: '', // the page shows its own messages over the canvas
      // niivue lists every label of a surface atlas beside the scene (hundreds, overlapping)
      showLegend: false,
    });
  }

  async init() {
    await this.nv.attachToCanvas(this.canvas);
    trimUploads(this.nv.gl);
    this.nv.onLocationChange = (location) => {
      this.location = location;
      this.emit('location', location);
    };
  }

  /** Run a scene change after the previous ones; returns its result. */
  run(task) {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  on(listener) {
    this.listeners.add(listener);
  }

  emit(type, payload) {
    for (const listener of this.listeners) listener(type, payload);
  }

  url(file) {
    return fileUrl(this.data.base, file.path);
  }

  /** Whether a template file is shown or being loaded. */
  has(path) {
    return this.pending.has(path) || this.layers.some((l) => l.file && l.file.path === path);
  }

  add(file, options = {}) {
    if (this.has(file.path)) return Promise.resolve(null);
    this.pending.add(file.path);
    return this.run(async () => {
      try {
        if (file.kind === 'volume') return await this.addVolume(file, options);
        if (file.kind === 'mesh') return await this.addMesh(file, options);
        if (file.kind === 'meshdata') return await this.addMeshData(file, options);
        throw new Error(`${file.name} cannot be shown in the viewer`);
      } finally {
        this.pending.delete(file.path);
      }
    });
  }

  /** Add files from the user's computer on top of the scene. */
  addLocal(files) {
    return this.run(async () => {
      const { NVImage, NVMesh, isMeshExt } = this.mod;
      for (const file of files) {
        const isMesh = typeof isMeshExt === 'function'
          ? isMeshExt(file.name)
          : /\.(gii|mz3|obj|stl|vtk|ply|off)$/i.test(file.name);
        const overlay = this.layers.some((l) => l.kind === 'volume');
        let obj;
        if (isMesh) {
          obj = await NVMesh.loadFromFile({ file, gl: this.nv.gl, name: file.name });
          this.nv.addMesh(obj);
        } else {
          obj = await NVImage.loadFromFile({ file, name: file.name });
          this.nv.addVolume(obj);
          if (overlay) this.nv.setOpacity(this.nv.getVolumeIndexByID(obj.id), 0.5);
        }
        this.layers.push({
          uid: nextUid++, file: null, local: true, kind: isMesh ? 'mesh' : 'volume', obj,
          name: file.name, opacity: !isMesh && overlay ? 0.5 : 1,
          colormap: isMesh ? null : (obj.colormap || 'gray'), children: [],
          nFrames: obj.nFrame4D || 1, frame: 0,
        });
      }
      if (!this.layers.some((l) => l.kind === 'volume')) this.setView('3d');
      this.emit('layers');
    });
  }

  /**
   * Undo a failed load: niivue may already hold the new volume or mesh. Left there, it
   * would be uploaded again (and fail again) every time another layer is added.
   */
  discardSince(volumes, meshes) {
    const added = new Set([...this.nv.volumes.filter((v) => !volumes.has(v)),
      ...this.nv.meshes.filter((m) => !meshes.has(m))]);
    const before = this.layers.length;
    this.layers = this.layers.filter((l) => !added.has(l.obj));
    for (const vol of this.nv.volumes.filter((v) => !volumes.has(v))) {
      try {
        this.nv.removeVolume(vol);
      } catch (error) {
        // removeVolume redraws: drop the volume even if that fails
        const index = this.nv.volumes.indexOf(vol);
        if (index >= 0) this.nv.volumes.splice(index, 1);
        console.warn(error);
      }
    }
    for (const mesh of this.nv.meshes.filter((m) => !meshes.has(m))) {
      try {
        this.nv.removeMesh(mesh);
      } catch (error) {
        console.warn(error);
      }
    }
    if (this.layers.length !== before) this.emit('layers');
  }

  async addVolume(file, options = {}) {
    const volumes = new Set(this.nv.volumes);
    const meshes = new Set(this.nv.meshes);
    try {
      return await this.loadVolume(file, options);
    } catch (error) {
      this.discardSince(volumes, meshes);
      try {
        this.nv.updateGLVolume();
      } catch (redraw) {
        console.warn(redraw);
      }
      throw error;
    }
  }

  async loadVolume(file, options) {
    const isBase = !this.layers.some((l) => l.kind === 'volume');
    const style = { ...volumeStyle(file, isBase), ...options };
    const vol = await this.nv.addVolumeFromUrl({
      url: this.url(file), name: file.name, colormap: style.colormap, opacity: style.opacity,
    });
    const layer = {
      uid: nextUid++, file, kind: 'volume', obj: vol, name: file.name,
      opacity: style.opacity, colormap: style.colormap, labels: null, frames: null,
      nFrames: vol.nFrame4D || 1, frame: 0,
    };
    if (file.lut) {
      try {
        const cmap = await fetchJson(new URL(file.lut, this.dataUrl));
        vol.setColormapLabel(cmap);
        layer.labels = new Map(cmap.I.map((index, k) => [index, cmap.labels[k]]));
        layer.colormap = 'labels';
      } catch (error) {
        console.warn(`Lookup table of ${file.name}:`, error);
      }
    }
    if (file.suffix === 'dseg' && !layer.labels) {
      vol.setColormapLabel(paletteColormap(vol.global_max ?? vol.cal_max ?? 1));
      layer.colormap = 'labels';
    }
    if (layer.colormap === 'labels') useAtlasShader(vol);
    if (file.frames) {
      try {
        layer.frames = (await fetchJson(new URL(file.frames, this.dataUrl))).frames;
      } catch (error) {
        console.warn(`Frame names of ${file.name}:`, error);
      }
    }
    if (file.suffix === 'probseg' || file.suffix === 'mask') {
      const max = vol.global_max ?? vol.cal_max ?? 1;
      vol.cal_min = file.suffix === 'mask' ? 0.5 : 0.05 * max;
      vol.cal_max = file.suffix === 'mask' ? Math.max(1, max) : max;
    }
    // Statistical maps without negative values (e.g. confidence): the zeros stay transparent
    if (file.suffix === 'statmap' && (vol.global_min ?? 0) >= 0) {
      const max = vol.global_max ?? vol.cal_max ?? 1;
      vol.cal_min = 0.05 * max;
      vol.cal_max = max;
    }
    if (options.cal_min !== undefined) vol.cal_min = options.cal_min;
    if (options.cal_max !== undefined) vol.cal_max = options.cal_max;
    this.nv.updateGLVolume();
    this.layers.push(layer);
    if (options.index !== undefined) this.moveTo(layer, options.index);
    this.emit('layers');
    return layer;
  }

  async addMesh(file, options = {}) {
    const record = {
      uid: nextUid++, file, kind: 'mesh', obj: null, name: file.name,
      opacity: options.opacity ?? 1, colormap: null, children: [],
    };
    const volumes = new Set(this.nv.volumes);
    const meshes = new Set(this.nv.meshes);
    try {
      await this.loadMesh(record);
    } catch (error) {
      this.discardSince(volumes, meshes);
      throw error;
    }
    this.layers.push(record);
    if (!this.layers.some((l) => l.kind === 'volume')) this.setView('3d');
    this.emit('layers');
    return record;
  }

  async loadMesh(record) {
    const layers = record.children.map((child) => ({
      url: this.url(child.file),
      opacity: child.opacity,
      showLegend: false,
      ...(child.file.ext === '.label.gii' ? {} : { colormap: child.colormap }),
    }));
    if (record.obj && this.nv.meshes.includes(record.obj)) this.nv.removeMesh(record.obj);
    record.obj = await this.nv.addMeshFromUrl({
      url: this.url(record.file), name: record.name, rgba255: [215, 215, 215, 255],
      opacity: record.opacity, layers,
    });
  }

  /** Surface data go on a mesh with the same hemi/den/cohort (loaded first if needed). */
  async addMeshData(file, options = {}) {
    const key = meshKey(file);
    let parent = this.layers.find((l) => l.kind === 'mesh' && l.file && meshKey(l.file) === key);
    if (!parent) {
      const geometry = pickGeometry(this.data.files, file);
      if (!geometry) throw new Error(`No surface in this template matches ${file.name}`);
      parent = await this.addMesh(geometry);
    }
    const child = {
      uid: nextUid++, file, kind: 'meshdata', obj: null, parent, name: file.name,
      opacity: options.opacity ?? 0.9,
      colormap: file.ext === '.label.gii' ? 'labels' : (file.suffix === 'sulc' ? 'gray' : 'warm'),
    };
    parent.children.push(child);
    await this.loadMesh(parent);
    this.layers.push(child);
    this.emit('layers');
    return child;
  }

  remove(layer) {
    return this.run(() => this.removeNow(layer));
  }

  async removeNow(layer) {
    if (!this.layers.includes(layer)) return;
    // niivue splices with indexOf(): removing an object it no longer holds drops another one
    if (layer.kind === 'volume') {
      if (this.nv.volumes.includes(layer.obj)) this.nv.removeVolume(layer.obj);
    } else if (layer.kind === 'mesh') {
      if (this.nv.meshes.includes(layer.obj)) this.nv.removeMesh(layer.obj);
      this.layers = this.layers.filter((l) => l.parent !== layer);
    } else if (layer.kind === 'meshdata') {
      const parent = layer.parent;
      parent.children = parent.children.filter((c) => c !== layer);
      await this.loadMesh(parent);
    }
    this.layers = this.layers.filter((l) => l !== layer);
    this.emit('layers');
  }

  setOpacity(layer, value) {
    layer.opacity = value;
    if (layer.kind === 'volume') {
      this.nv.setOpacity(this.nv.getVolumeIndexByID(layer.obj.id), value);
    } else if (layer.kind === 'mesh') {
      this.nv.setMeshProperty(layer.obj.id, 'opacity', value);
    } else if (layer.kind === 'meshdata') {
      const index = layer.parent.children.indexOf(layer);
      this.nv.setMeshLayerProperty(layer.parent.obj.id, index, 'opacity', value);
    }
    this.emit('state');
  }

  setColormap(layer, name) {
    if (layer.kind !== 'volume' || layer.colormap === 'labels') return;
    layer.colormap = name;
    layer.obj.colormap = name;
    this.nv.updateGLVolume();
    this.emit('state');
  }

  setRange(layer, min, max) {
    if (layer.kind !== 'volume') return;
    if (Number.isFinite(min)) layer.obj.cal_min = min;
    if (Number.isFinite(max)) layer.obj.cal_max = max;
    this.nv.updateGLVolume();
    this.emit('state');
  }

  setFrame(layer, frame) {
    layer.frame = frame;
    this.nv.setFrame4D(layer.obj.id, frame);
    this.emit('state');
  }

  /** Move a volume within the stack (0 is the background). */
  moveTo(layer, index) {
    if (layer.kind !== 'volume') return;
    const volumes = this.layers.filter((l) => l.kind === 'volume');
    const target = Math.max(0, Math.min(index, volumes.length - 1));
    this.nv.setVolume(layer.obj, target);
    const ordered = volumes.filter((l) => l !== layer);
    ordered.splice(target, 0, layer);
    const others = this.layers.filter((l) => l.kind !== 'volume');
    this.layers = [...ordered, ...others];
    this.emit('layers');
  }

  move(layer, step) {
    const volumes = this.layers.filter((l) => l.kind === 'volume');
    this.moveTo(layer, volumes.indexOf(layer) + step);
  }

  /** Swap a volume for another file (e.g. another resolution), in the same position. */
  replace(layer, file) {
    if (this.has(file.path)) return Promise.resolve(null);
    this.pending.add(file.path);
    return this.run(async () => {
      try {
        if (!this.layers.includes(layer)) return null;
        const index = this.layers.filter((l) => l.kind === 'volume').indexOf(layer);
        const { opacity, colormap } = layer;
        await this.removeNow(layer);
        return await this.addVolume(file, {
          opacity, ...(colormap === 'labels' ? {} : { colormap }), index,
        });
      } finally {
        this.pending.delete(file.path);
      }
    });
  }

  setView(view) {
    if (!Object.hasOwn(VIEWS, view)) return;
    this.view = view;
    this.nv.setSliceType(this.nv[VIEWS[view]]);
    this.emit('state');
  }

  /** Place the crosshair at world coordinates (mm). */
  setCrosshair(mm) {
    if (!this.nv.volumes.length) return;
    this.nv.scene.crosshairPos = this.nv.mm2frac(mm);
    this.nv.drawScene();
    this.nv.createOnLocationChange?.();
  }

  /**
   * World coordinates and layer values under the pointer, or null outside a 2D slice.
   * Mirrors niivue's own pointer handling (canvas position x device pixel ratio).
   */
  probe(event) {
    const nv = this.nv;
    if (!nv.volumes.length || this.view === '3d') return null;
    const pos = nv.getNoPaddingNoBorderCanvasRelativeMousePosition?.(event, this.canvas)
      || { x: event.offsetX, y: event.offsetY };
    const dpr = nv.uiData?.dpr || window.devicePixelRatio || 1;
    const frac = nv.canvasPos2frac([pos.x * dpr, pos.y * dpr]);
    if (!frac || frac[0] < 0 || frac[1] < 0 || frac[2] < 0) return null;
    const mm = nv.frac2mm(frac);
    const values = [];
    for (const vol of nv.volumes) {
      const vox = Array.from(vol.mm2vox([mm[0], mm[1], mm[2]])).map(Math.round);
      const dims = vol.hdr.dims;
      if (vox.some((v, i) => v < 0 || v >= dims[i + 1])) continue;
      const layer = this.layers.find((l) => l.obj === vol);
      values.push({ id: vol.id, value: vol.getValue(vox[0], vox[1], vox[2], layer?.frame || 0), vox });
    }
    return { mm, vox: values[0]?.vox, values, pointer: true };
  }

  /** Values under the crosshair, with label names for segmentations. */
  values(location) {
    const out = [];
    for (const item of location?.values || []) {
      const layer = this.layers.find((l) => l.kind === 'volume' && l.obj.id === item.id);
      if (!layer) continue;
      let label = null;
      if (layer.labels) {
        label = layer.labels.get(Math.round(item.value)) ?? null;
      } else if (layer.frames && layer.nFrames > 1) {
        label = layer.frames[layer.frame] ?? null;
      }
      out.push({ layer, value: item.value, label });
    }
    return out;
  }
}
