/* DOM manipulation and misc code */

var bomsplit;
var canvassplit;
var initDone = false;
var bomSortFunction = null;
var currentSortColumn = null;
var currentSortOrder = null;
var currentHighlightedRowId;
var highlightHandlers = [];
var footprintIndexToHandler = {};
var netsToHandler = {};
var markedFootprints = new Set();
var highlightedFootprints = [];
var highlightedNet = null;
var lastClicked;
const highlightColors = ['#FFA500', '#FF0000', '#00FF80', '#0000FF', '#FF3EFF'];
const COMMERCIAL_NAME_LABEL = 'Nombre Comercial';
/* === Exportar imágenes (Auto-batches + Render + Guardado) === */
// Configuración centralizada
const EXPORT_CONFIG = Object.freeze({
  MAX_GROUPS_PER_CAPTURE: 5,
  LARGE_GROUP_THRESHOLD: 15,
  BATCH_SIZE_FOR_LARGE: 2,
  EXPORT_SCALE: 2,
  FILE_BASE: 'ibom',
  OUTPUT_DIR_NAME: 'board_images',
  UI: Object.freeze({
    CONTROL_CONTAINER_SELECTORS: ['#bomcontrols', '#controls', '.controls', '#toolbar', '.toolbar'],
    BUTTON_ID: 'ibom-export-images-btn',
    BUTTON_LABEL: 'Exportar imágenes',
    BUTTON_TITLE: 'Exportar Front/Bottom con resaltado automático'
  })
});

// Filtros de componentes a excluir de los lotes
const EXPORT_FILTERS = Object.freeze({
  EXCLUDE_REF_PREFIXES: ['TP'], // TestPoints típicos
  EXCLUDE_FOOTPRINT_SUBSTRINGS: ['testpoint', 'logo', 'fiducial', 'mountinghole', 'mounting_hole', 'mounting hole'],
  EXCLUDE_VALUE_SUBSTRINGS: ['testpoint', 'logo']
});

function findControlContainer() {
  for (const sel of EXPORT_CONFIG.UI.CONTROL_CONTAINER_SELECTORS) {
    const el = document.querySelector(sel);
    if (el) return el;
  }
  return null;
}

function injectExportImagesButton() {
  if (document.getElementById(EXPORT_CONFIG.UI.BUTTON_ID)) return;
  const container = findControlContainer();
  if (!container) {
    console.warn('iBOM: no se encontró contenedor de controles para insertar el botón de exportación.');
    return;
  }
  const btn = document.createElement('button');
  btn.id = EXPORT_CONFIG.UI.BUTTON_ID;
  btn.type = 'button';
  btn.textContent = 'IMG';
  btn.title = EXPORT_CONFIG.UI.BUTTON_TITLE;
  
  btn.disabled = true;
  btn.addEventListener('click', handleExportImagesClick);
  container.appendChild(btn);
}

function setExportImagesButtonEnabled(enabled) {
  const btn = document.getElementById(EXPORT_CONFIG.UI.BUTTON_ID);
  if (btn) btn.disabled = !enabled;
}

function setButtonBusy(isBusy) {
  const btn = document.getElementById(EXPORT_CONFIG.UI.BUTTON_ID);
  if (!btn) return;
  btn.disabled = isBusy;
  btn.textContent = isBusy ? 'Exportando…' : EXPORT_CONFIG.UI.BUTTON_LABEL;
  btn.setAttribute('aria-busy', isBusy ? 'true' : 'false');
}

// Utilidades
function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }
function pad2(n) { return String(n).padStart(2, '0'); }
function timestampCompact() {
  const d = new Date();
  return (
    d.getFullYear().toString() +
    pad2(d.getMonth() + 1) + pad2(d.getDate()) + '_' +
    pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds())
  );
}

// Extracción de grupos desde pcbdata (modo agrupado por layout actual)
function extractAllGroupsForBatching() {
  try {
    // Siempre considerar ambos lados para la selección automática
    let groupsRaw = (pcbdata?.bom?.both || []).slice();
    // groupsRaw es arreglo de referencias: [[ref, idx], ...] por grupo
    const groups = [];
    for (let gi = 0; gi < groupsRaw.length; gi++) {
      const refs = groupsRaw[gi] || [];
      const indices = [];
      for (const r of refs) {
        const idx = r[1];
        if (!isExcludedFootprintIndex(idx)) {
          indices.push(idx);
        }
      }
      if (indices.length === 0) continue; // excluir grupo vacío tras filtros
      const label = buildGroupLabel(indices);
      const type = classifyGroupType({ indices });
      const valueNum = getGroupNumericValue({ indices });
      groups.push({
        key: `auto-group-${gi}`,
        count: indices.length,
        indices,
        label,
        type,
        valueNum
      });
    }
    return { adapter: 'pcbdata.bom', groups };
  } catch (e) {
    console.warn('iBOM: fallo extrayendo grupos de pcbdata.bom', e);
    return { adapter: 'none', groups: [] };
  }
}

function isExcludedFootprintIndex(idx) {
  try {
    const fp = pcbdata?.footprints?.[idx];
    if (!fp) return false;
    const ref = (fp.ref || '').toString();
    const fpn = (fp.footprint || '').toString().toLowerCase();
    const val = (fp.val || fp.value || '').toString().toLowerCase();
    // Por referencia: TP*, etc.
    if (EXPORT_FILTERS.EXCLUDE_REF_PREFIXES.some(p => ref.startsWith(p))) return true;
    // Por footprint/value contiene palabras clave
    if (EXPORT_FILTERS.EXCLUDE_FOOTPRINT_SUBSTRINGS.some(s => fpn.includes(s))) return true;
    if (EXPORT_FILTERS.EXCLUDE_VALUE_SUBSTRINGS.some(s => val.includes(s))) return true;
    return false;
  } catch (_) { return false; }
}

function buildGroupLabel(indices) {
  try {
    const fields = (typeof config !== 'undefined' && Array.isArray(config.fields)) ? config.fields : [];
    const iVal = Math.max(0, fields.indexOf('Value'));
    const iFp = Math.max(0, fields.indexOf('Footprint'));
    const vals = new Set();
    const fps = new Set();
    indices.forEach(id => {
      const row = pcbdata?.bom?.fields?.[id];
      if (row) {
        if (row[iVal]) vals.add(String(row[iVal]));
        if (row[iFp]) fps.add(String(row[iFp]));
      }
    });
    const valStr = [...vals].slice(0, 2).join(' / ') || 'Group';
    const fpStr = [...fps].slice(0, 1).join(', ');
    return fpStr ? `${valStr} (${fpStr})` : valStr;
  } catch (_) {
    return `${COMMERCIAL_NAME_LABEL} (${indices.length})`;
  }
}

// Clasificación de grupos por tipo de componente para ordenar la exportación
function classifyGroupType(group) {
  try {
    if (!Array.isArray(group.indices) || group.indices.length === 0) {
      return 'other';
    }
    const idx = group.indices[0];
    const fp = (pcbdata && pcbdata.footprints && pcbdata.footprints[idx]) || null;
    if (!fp) return 'other';

    const ref = (fp.ref || '').toString().toUpperCase();
    const m = ref.match(/^[A-Z]+/);
    const prefix = m ? m[0] : '';
    const val = (fp.val || fp.value || '').toString().toLowerCase();
    const fpn = (fp.footprint || '').toString().toLowerCase();

    const MCU_HINTS = ['stm32', 'esp32', 'esp8266', 'atmega', 'attiny', 'pic32', 'lpc', 'samd', 'nrf52', 'mcu', 'micro', 'controller', 'cpu', 'soc'];
    const isMcu = prefix.startsWith('U') && MCU_HINTS.some(h => val.includes(h) || fpn.includes(h));
    if (isMcu) return 'micro';

    if (prefix.startsWith('U')) return 'U';
    if (prefix.startsWith('Q')) return 'Q';
    if (prefix.startsWith('D')) return 'D';
    if (prefix.startsWith('R')) return 'R';
    if (prefix.startsWith('C')) return 'C';
    if (prefix.startsWith('L')) return 'L';
    if (prefix.startsWith('J') || prefix.startsWith('P') || prefix.startsWith('X') || prefix.startsWith('K')) return 'conn';

    return 'other';
  } catch (_) {
    return 'other';
  }
}
 // Valor num?rico para ordenar por Value (independiente del s?mbolo en el esquem?tico)
function parseComponentValueToNumber(rawVal, prefixHint) {
  if (!rawVal) return NaN;
  // Normalizar: mayúsculas, punto decimal, remover símbolo Ω/Ohm
  let v = rawVal.toString().toUpperCase().replace(',', '.').trim();
  v = v.replace(/[µμ]/g, 'U');
  v = v.replace(/Ω|Ω|OHMS?/g, '');
  v = v.replace(/%.*$/, ''); // eliminar tolerancia u otros sufijos con %
  v = v.split(/\s+/)[0]; // tomar el primer token numérico/unidad

  function parseResistor(val) {
    if (val === '0R' || val === '0') return 0;
    if (val.includes('R')) {
      const parts = val.split('R');
      const intPart = parts[0] || '0';
      const fracPart = parts[1] || '';
      const num = parseFloat(intPart + (fracPart ? '.' + fracPart : ''));
      if (!isNaN(num)) return num;
    }
    if (/K$/.test(val)) {
      const num = parseFloat(val.replace(/K$/, ''));
      if (!isNaN(num)) return num * 1e3;
    }
    if (/M$/.test(val)) {
      const num = parseFloat(val.replace(/M$/, ''));
      if (!isNaN(num)) return num * 1e6;
    }
    if (/G$/.test(val)) {
      const num = parseFloat(val.replace(/G$/, ''));
      if (!isNaN(num)) return num * 1e9;
    }
    const num = parseFloat(val);
    return isNaN(num) ? NaN : num;
  }

  function parseUnit(val) {
    const m = val.match(/([\d.]+)\s*([PMUNmKkG]?)/);
    if (!m) return NaN;
    const n = parseFloat(m[1]);
    if (isNaN(n)) return NaN;
    const prefix = (m[2] || '').toUpperCase();
    let scale = 1;
    if (prefix === 'P') scale = 1e-12;
    else if (prefix === 'N') scale = 1e-9;
    else if (prefix === 'U') scale = 1e-6;
    else if (prefix === 'M') scale = 1e-3;
    else if (prefix === 'K') scale = 1e3;
    else if (prefix === 'G') scale = 1e9;
    return n * scale;
  }

  function parseCapacitor(val) {
    const m = val.match(/([\d.]+)\s*([PMUNm]?)[ ]*F/);
    if (m) {
      const base = parseUnit(`${m[1]}${m[2]}`);
      if (!isNaN(base)) return base;
    }
    return parseUnit(val);
  }

  function parseInductor(val) {
    const m = val.match(/([\d.]+)\s*([PMUNm]?)[ ]*H/);
    if (m) {
      const base = parseUnit(`${m[1]}${m[2]}`);
      if (!isNaN(base)) return base;
    }
    return parseUnit(val);
  }

  if (prefixHint === 'R') return parseResistor(v);
  if (prefixHint === 'C') return parseCapacitor(v);
  if (prefixHint === 'L') return parseInductor(v);

  const num = parseFloat(v);
  return isNaN(num) ? NaN : num;
}

function getGroupNumericValue(group) {
  try {
    if (!Array.isArray(group.indices) || group.indices.length === 0) {
      return NaN;
    }
    const idx = group.indices[0];
    const fp = (pcbdata && pcbdata.footprints && pcbdata.footprints[idx]) || null;
    if (!fp) return NaN;

    const ref = (fp.ref || '').toString().toUpperCase();
    const m = ref.match(/^[A-Z]+/);
    const prefix = m ? m[0] : '';
    const rawVal = (fp.val || fp.value || '').toString();
    return parseComponentValueToNumber(rawVal, prefix);
  } catch (_) {
    return NaN;
  }
}

// Particionado en lotes cumpliendo reglas (?5 o 2 si hay grupo >15 por captura)
function buildBatchesFromGroups(groups) {
  const batches = [];
  const maxGroups = EXPORT_CONFIG.MAX_GROUPS_PER_CAPTURE;

  const micros = [];
  const rest = [];
  for (const g of groups) {
    const type = g.type || classifyGroupType(g);
    g.type = type;
    g.valueNum = (typeof g.valueNum === 'number') ? g.valueNum : getGroupNumericValue(g);
    if (type === 'micro') {
      g.isMicro = true;
      micros.push(g);
    } else {
      rest.push(g);
    }
  }

  // 1) Cada microcontrolador en su propia captura
  micros.forEach(g => batches.push([g]));

  // 2) Resto por tipo en orden definido
  const order = ['U', 'Q', 'D', 'R', 'C', 'L', 'conn', 'other'];
  const restSorted = [...rest].sort((a, b) => {
    const ta = a.type || classifyGroupType(a);
    const tb = b.type || classifyGroupType(b);
    const ia = order.indexOf(ta);
    const ib = order.indexOf(tb);
    if (ia !== ib) return ia - ib;

    // Dentro del mismo tipo: ordenar por Value num?rico ascendente si es posible
    const va = isFinite(a.valueNum) ? a.valueNum : getGroupNumericValue(a);
    const vb = isFinite(b.valueNum) ? b.valueNum : getGroupNumericValue(b);
    if (isFinite(va) && isFinite(vb) && va !== vb) {
      return va - vb; // menor valor primero
    }
    return b.count - a.count;
  });

  for (let i = 0; i < restSorted.length;) {
    const g = restSorted[i];
    const type = g.type || classifyGroupType(g);
    if (g.count > EXPORT_CONFIG.LARGE_GROUP_THRESHOLD) {
      g.isLarge = true;
      batches.push([g]);
      i++;
      continue;
    }
    const batch = [g];
    i++;
    while (batch.length < maxGroups && i < restSorted.length) {
      const next = restSorted[i];
      const nextType = next.type || classifyGroupType(next);
      if (next.count > EXPORT_CONFIG.LARGE_GROUP_THRESHOLD || nextType !== type) break;
      batch.push(next);
      i++;
    }
    batches.push(batch);
  }

  const merged = mergeSmallBatches(batches, maxGroups);
  const hasLarge = merged.some(batch => batch.some(x => x.count > EXPORT_CONFIG.LARGE_GROUP_THRESHOLD));
  return { batches: merged, batchSize: null, hasLarge };
}

// Fusionar lotes peque?os (<5 uds) con vecinos para evitar diapositivas casi vac?as
function mergeSmallBatches(batches, maxGroups) {
  const out = [];
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const isAllSmall = batch.length > 0 && batch.every(g => !g.isMicro && !g.isLarge && g.count < 5);
    if (isAllSmall && i + 1 < batches.length) {
      const next = batches[i + 1];
      const nextHasGuard = next.some(g => g.isMicro || g.isLarge);
      if (!nextHasGuard && (batch.length + next.length) <= maxGroups) {
        out.push([...batch, ...next]);
        i++; // saltar el siguiente ya fusionado
        continue;
      }
    }
    if (isAllSmall && out.length > 0) {
      const prev = out[out.length - 1];
      const prevHasGuard = prev.some(g => g.isMicro || g.isLarge);
      if (!prevHasGuard && (prev.length + batch.length) <= maxGroups) {
        out[out.length - 1] = [...prev, ...batch];
        continue;
      }
    }
    out.push(batch);
  }
  return out;
}

function computeAutoSelectionBatches() {
  const { adapter, groups } = extractAllGroupsForBatching();
  if (!groups.length) {
    return { adapter, groups: [], batches: [], batchSize: 0, hasLarge: false, timestamp: Date.now() };
  }
  let { batches, batchSize, hasLarge } = buildBatchesFromGroups(groups);

  // Reordenar y separar micros a nivel de footprint: primera(s) imagen(es) solo micro(s)
  const MCU_HINTS = [
    'stm32', 'esp32', 'esp8266', 'atmega', 'attiny',
    'pic32', 'lpc', 'samd', 'nrf52', 'mcu', 'micro',
    'controller', 'cpu', 'soc'
  ];
  const microIdxSet = new Set();
  if (pcbdata && Array.isArray(pcbdata.footprints)) {
    pcbdata.footprints.forEach((fp, idx) => {
      if (!fp) return;
      const ref = (fp.ref || '').toString().toUpperCase();
      const m = ref.match(/^[A-Z]+/);
      const prefix = m ? m[0] : '';
      if (!prefix.startsWith('U')) return;

      const val = (fp.val || fp.value || '').toString().toLowerCase();
      const fpn = (fp.footprint || '').toString().toLowerCase();
      let text = val + ' ' + fpn;

      // Incluir también campos extra de BOM en la búsqueda (por ejemplo, PN del micro)
      try {
        const row = pcbdata && pcbdata.bom && pcbdata.bom.fields && pcbdata.bom.fields[idx];
        if (Array.isArray(row)) {
          row.forEach(cell => {
            if (cell != null) {
              text += ' ' + String(cell).toLowerCase();
            }
          });
        }
      } catch (_) { /* noop */ }

      if (MCU_HINTS.some(h => text.includes(h))) {
        microIdxSet.add(idx);
      }
    });
  }

  const microBatches = [];
  const restBatches = [];

  for (const batch of batches) {
    const newBatch = [];
    for (const g of batch) {
      const allIdx = Array.isArray(g.indices) ? g.indices : [];
      const microIndices = allIdx.filter(i => microIdxSet.has(i));
      const otherIndices = allIdx.filter(i => !microIdxSet.has(i));

      // Crear lotes individuales de solo micro(s)
      for (const idx of microIndices) {
        const fp = pcbdata.footprints[idx];
        const ref = fp && fp.ref ? fp.ref.toString() : 'MCU';
        microBatches.push([{
          key: (g.key || 'group') + '-mcu-' + idx,
          count: 1,
          indices: [idx],
          label: ref
        }]);
      }

      // Mantener el grupo original sin los micros
      if (otherIndices.length > 0) {
        newBatch.push({
          key: g.key,
          count: otherIndices.length,
          indices: otherIndices,
          label: g.label
        });
      }
    }
    if (newBatch.length) {
      restBatches.push(newBatch);
    }
  }

  batches = [...microBatches, ...restBatches];

  return { adapter, groups, batches, batchSize, hasLarge, timestamp: Date.now() };
}

// Selección automática por lote usando estructuras internas (sin clicks DOM)
const EXPORT_SELECTION_CONFIG = Object.freeze({
  SELECT_STEP_DELAY_MS: 50
});

async function clearProgrammaticSelection() {
  selectedFootprintGroups = {};
  rowIdToColorIndex = {};
  usedColorIndices = new Set();
  highlightedFootprints = [];
  highlightedNet = null;
  await sleepMs(10);
  drawHighlights();
}

async function applySelectionForBatch(batch) {
  await clearProgrammaticSelection();
  // Asignar colores según paleta en orden
  batch.forEach((g, idx) => {
    const colorIndex = idx % highlightColors.length;
    rowIdToColorIndex[g.key] = colorIndex;
    usedColorIndices.add(colorIndex);
    selectedFootprintGroups[g.key] = g.indices || [];
  });
  // Sincronizar highlightedFootprints para que drawHighlightsOnLayer pinte
  if (typeof updatePersistentHighlights === 'function') {
    updatePersistentHighlights();
  } else {
    highlightedFootprints = [];
    Object.values(selectedFootprintGroups).forEach(indices => {
      highlightedFootprints.push(...indices);
    });
  }
  // Actualizar el overlay
  await sleepMs(EXPORT_SELECTION_CONFIG.SELECT_STEP_DELAY_MS);
  drawHighlights();
  await sleepMs(EXPORT_SELECTION_CONFIG.SELECT_STEP_DELAY_MS);
}

// Render: usar canvases visibles por lado y recorte por alfa
const EXPORT_RENDER_CONFIG = Object.freeze({
  CANVAS_SELECTORS: Object.freeze({
    frontLayers: ['#F_bg', '#F_fab', '#F_slk', '#F_hl'],
    bottomLayers: ['#B_bg', '#B_fab', '#B_slk', '#B_hl']
  }),
  CROP_ALPHA_THRESHOLD: 5
});

const EXPORT_OUTPUT_SIZE = Object.freeze({ WIDTH: 2000, HEIGHT: 2000 });

async function renderSideHighResToBlob(layerChar) {
  // Render de alta resolución usando la misma ruta que util.saveImage
  const width = EXPORT_OUTPUT_SIZE.WIDTH;
  const height = EXPORT_OUTPUT_SIZE.HEIGHT;
  const canvas = document.createElement('canvas');
  const layerdict = {
    transform: { x: 0, y: 0, s: 1, panx: 0, pany: 0, zoom: 1 },
    bg: canvas,
    fab: canvas,
    silk: canvas,
    highlight: canvas,
    layer: layerChar,
  };
  recalcLayerScale(layerdict, width, height);
  prepareLayer(layerdict);
  // Fondo transparente real
  clearCanvas(canvas, null);
  drawBackground(layerdict, false);
  drawHighlightsOnLayer(layerdict, false);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('No se pudo generar Blob PNG (alta resolución)');
  return blob;
}

async function renderBothSidesForBatch(batchIndex, ts) {
  const results = [];
  // Front ('F') y Bottom ('B')
  const frontBlob = await renderSideHighResToBlob('F');
  results.push({ side: 'front', blob: frontBlob, fileName: `${EXPORT_CONFIG.FILE_BASE}_${ts}_front_b${pad2(batchIndex + 1)}.png` });
  const backBlob = await renderSideHighResToBlob('B');
  results.push({ side: 'bottom', blob: backBlob, fileName: `${EXPORT_CONFIG.FILE_BASE}_${ts}_bottom_b${pad2(batchIndex + 1)}.png` });
  return results;
}

// Guardado: File System Access (Chrome) + fallback descargas
const EXPORT_SAVE_CONFIG = Object.freeze({
  MIME: 'image/png',
  FS_ENABLED: true,
  DOWNLOAD_FALLBACK: true,
  DOWNLOAD_ANCHOR_ID: 'ibom-hidden-download-anchor'
});

let __ibomDirHandle = null;
let __ibomImagesDirHandle = null;

function isFsApiAvailable() {
  return typeof window.showDirectoryPicker === 'function';
}

function ensureHiddenDownloadAnchor() {
  let a = document.getElementById(EXPORT_SAVE_CONFIG.DOWNLOAD_ANCHOR_ID);
  if (!a) {
    a = document.createElement('a');
    a.id = EXPORT_SAVE_CONFIG.DOWNLOAD_ANCHOR_ID;
    a.style.display = 'none';
    document.body.appendChild(a);
  }
  return a;
}

async function ensureImagesDirectory() {
  if (!isFsApiAvailable() || !EXPORT_SAVE_CONFIG.FS_ENABLED) {
    throw new Error('File System Access API no disponible.');
  }
  if (!__ibomDirHandle) {
    alert('Selecciona la carpeta donde está el HTML de iBOM. Se creará/usar\u00e0 "board_images" dentro.');
    __ibomDirHandle = await window.showDirectoryPicker({ mode: 'readwrite' }).catch((e) => {
      throw new Error('No se seleccionó carpeta o no hay permisos.');
    });
  }
  __ibomImagesDirHandle = await __ibomDirHandle.getDirectoryHandle(EXPORT_CONFIG.OUTPUT_DIR_NAME, { create: true });
  return __ibomImagesDirHandle;
}

async function saveBlobToFs(dirHandle, fileName, blob) {
  const fileHandle = await dirHandle.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(blob);
  await writable.close();
}

async function downloadBlobs(outputs) {
  const a = ensureHiddenDownloadAnchor();
  for (const out of outputs) {
    const url = URL.createObjectURL(out.blob);
    a.href = url;
    a.download = out.fileName;
    a.click();
    URL.revokeObjectURL(url);
    await sleepMs(15);
  }
}

async function saveOutputs(outputs) {
  if (isFsApiAvailable() && EXPORT_SAVE_CONFIG.FS_ENABLED) {
    try {
      const dir = await ensureImagesDirectory();
      for (const out of outputs) {
        await saveBlobToFs(dir, out.fileName, out.blob);
      }
      return { method: 'fs', count: outputs.length };
    } catch (e) {
      console.warn('iBOM: fallo guardando por FS Access, se probará descarga:', e);
      if (!EXPORT_SAVE_CONFIG.DOWNLOAD_FALLBACK) throw e;
    }
  }
  await downloadBlobs(outputs);
  return { method: 'download', count: outputs.length };
}

function getExtraFieldValue(idx, fieldName) {
  const target = (fieldName || '').toString().toLowerCase();
  // Intentar en las columnas activas del BOM
  if (Array.isArray(config?.fields) && Array.isArray(pcbdata?.bom?.fields?.[idx])) {
    const fieldIndex = config.fields.findIndex(f => f.toString().toLowerCase() === target);
    if (fieldIndex >= 0) {
      const val = pcbdata.bom.fields[idx][fieldIndex];
      if (val) return val;
    }
  }
  // Intentar en el volcado completo de extra fields
  const extras = pcbdata?.extra_fields_by_component || pcbdata?.extra_fields || [];
  if (Array.isArray(extras) && extras[idx]) {
    const extra = extras[idx] || {};
    for (const [k, v] of Object.entries(extra)) {
      if (k && k.toString().toLowerCase() === target && v) {
        return v;
      }
    }
  }
  return null;
}

function getMoralesCodesForGroup(group) {
  const codes = new Set();
  const indices = Array.isArray(group.indices) ? group.indices : [];
  indices.forEach(idx => {
    const val = getExtraFieldValue(idx, '2_código morales') ||
      getExtraFieldValue(idx, '2_codigo morales') ||
      getExtraFieldValue(idx, '2_código morales'.toLowerCase()) ||
      getExtraFieldValue(idx, '2_codigo morales'.toLowerCase());
    if (val) codes.add(String(val));
  });
  return [...codes];
}

function getColorNameByIndex(idx) {
  // Paleta: ['#FFA500', '#FF0000', '#00FF80', '#0000FF', '#FF3EFF']
  const names = ['Naranja', 'Rojo', 'Lima', 'Azul', 'Violeta'];
  return names[idx % names.length] || `Color ${idx}`;
}

async function saveSummaryText(ts, batches) {
  const lines = [];
  lines.push(`iBOM export ${ts}`);
  lines.push(`Reglas: max ${EXPORT_CONFIG.MAX_GROUPS_PER_CAPTURE} grupos por captura; si un grupo tiene >${EXPORT_CONFIG.LARGE_GROUP_THRESHOLD} uds va solo; lotes <5 uds se fusionan con vecinos.`);
  lines.push('');
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i];
    const front = `${EXPORT_CONFIG.FILE_BASE}_${ts}_front_b${pad2(i + 1)}.png`;
    const back = `${EXPORT_CONFIG.FILE_BASE}_${ts}_bottom_b${pad2(i + 1)}.png`;
    lines.push(`b${pad2(i + 1)} -> ${front}, ${back}`);
    batch.forEach((g, idxInBatch) => {
      const name = g.label || COMMERCIAL_NAME_LABEL;
      const codes = getMoralesCodesForGroup(g);
      const morales = codes.length ? codes.join(', ') : 'N/A';
      const colorName = getColorNameByIndex(idxInBatch);
      const moralesWithQty = `${morales}  ${g.count}`;
      lines.push(`  - Color ${colorName} | Código Morales: ${moralesWithQty} | Value: ${name}`);
    });
    lines.push('');
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/plain' });
  const fname = `${EXPORT_CONFIG.FILE_BASE}_${ts}_summary.txt`;
  if (isFsApiAvailable() && EXPORT_SAVE_CONFIG.FS_ENABLED && __ibomDirHandle) {
    try {
      const dir = await ensureImagesDirectory();
      await saveBlobToFs(dir, fname, blob);
      return { method: 'fs' };
    } catch (e) {
      console.warn('iBOM: no se pudo guardar summary por FS Access, se descargará:', e);
    }
  }
  // fallback descarga
  const a = ensureHiddenDownloadAnchor();
  const url = URL.createObjectURL(blob);
  a.href = url; a.download = fname; a.click();
  URL.revokeObjectURL(url);
  return { method: 'download' };
}

// Handler principal
async function handleExportImagesClick() {
  try {
    setButtonBusy(true);
    // Intentar seleccionar carpeta destino antes de procesar (evita bloqueos de descargas múltiples)
    let fsReady = false;
    if (isFsApiAvailable()) {
      try {
        await ensureImagesDirectory();
        fsReady = true;
      } catch (e) {
        console.warn('No se pudo preparar carpeta por FS Access:', e);
      }
    }
    const res = computeAutoSelectionBatches();
    if (!res.groups.length) {
      alert('No se detectaron grupos para exportar.');
      return;
    }

    // Activar modo export con marcadores de pin1/polaridad
    window.ibomExport = window.ibomExport || {};
    window.ibomExport.exportActive = true;
    window.ibomExport.markersEnabled = false; // se habilita por footprint seg�n selecci�n/polaridad
    window.ibomExport.markerConfig = {
      pin1DotRadiusPx: 8,
      icHints: ['soic','sop','ssop','qsop','tssop','qfn','lqfp','tqfp','qfp','dip','dfn','dil','so','msop','qfp','tfqfp','bga','lga'],
      polarizedHints: ['cp','polar','tantal','tantalum','elec','electroly','electrolytic']
    };

    const ts = timestampCompact();

    const outputs = [];
    for (let i = 0; i < res.batches.length; i++) {
      const batch = res.batches[i];
      await applySelectionForBatch(batch);
      const rendered = await renderBothSidesForBatch(i, ts);
      outputs.push(...rendered);
      await sleepMs(50);
    }

    const result = await saveOutputs(outputs);
    await saveSummaryText(ts, res.batches);
    alert(`Listo: ${result.count} imágenes (${result.method === 'fs' ? 'guardadas en board_images' : 'descargadas'}).`);
  } catch (err) {
    console.error('iBOM: error durante exportación', err);
    alert(`Error durante la exportación: ${err?.message || err}`);
  } finally {
    if (window.ibomExport) {
      window.ibomExport.markersEnabled = false;
    }
    setButtonBusy(false);
  }
}

// Inyección al cargar
document.addEventListener('DOMContentLoaded', () => {
  try {
    injectExportImagesButton();
    const res = computeAutoSelectionBatches();
    if (res.groups.length > 0) setExportImagesButtonEnabled(true);
  } catch (err) {
    console.error('iBOM: error al inicializar exportación', err);
  }
});
/* === Fin exportar imágenes === */
let highlightColorIndex = 0;
let currentHighlightColor = highlightColors[highlightColorIndex];
let selectedFootprintGroups = {}; // {rowId: [footprint indices]}
let rowIdToColorIndex = {}; // {rowId: colorIndex}
let usedColorIndices = new Set(); // Índices actualmente usados



function dbg(html) {
  dbgdiv.innerHTML = html;
}

function redrawIfInitDone() {
  if (initDone) {
    redrawCanvas(allcanvas.front);
    redrawCanvas(allcanvas.back);
  }
}

function padsVisible(value) {
  writeStorage("padsVisible", value);
  settings.renderPads = value;
  redrawIfInitDone();
}

function referencesVisible(value) {
  writeStorage("referencesVisible", value);
  settings.renderReferences = value;
  redrawIfInitDone();
}

function valuesVisible(value) {
  writeStorage("valuesVisible", value);
  settings.renderValues = value;
  redrawIfInitDone();
}

function tracksVisible(value) {
  writeStorage("tracksVisible", value);
  settings.renderTracks = value;
  redrawIfInitDone();
}

function zonesVisible(value) {
  writeStorage("zonesVisible", value);
  settings.renderZones = value;
  redrawIfInitDone();
}

function dnpOutline(value) {
  writeStorage("dnpOutline", value);
  settings.renderDnpOutline = value;
  redrawIfInitDone();
}

function setDarkMode(value) {
  if (value) {
    topmostdiv.classList.add("dark");
  } else {
    topmostdiv.classList.remove("dark");
  }
  writeStorage("darkmode", value);
  settings.darkMode = value;
  redrawIfInitDone();
  if (initDone) {
    populateBomTable();
  }
}

function setShowBOMColumn(field, value) {
  if (field === "references") {
    var rl = document.getElementById("reflookup");
    rl.disabled = !value;
    if (!value) {
      rl.value = "";
      updateRefLookup("");
    }
  }

  var n = settings.hiddenColumns.indexOf(field);
  if (value) {
    if (n != -1) {
      settings.hiddenColumns.splice(n, 1);
    }
  } else {
    if (n == -1) {
      settings.hiddenColumns.push(field);
    }
  }

  writeStorage("hiddenColumns", JSON.stringify(settings.hiddenColumns));

  if (initDone) {
    populateBomTable();
  }

  redrawIfInitDone();
}


function setFullscreen(value) {
  if (value) {
    document.documentElement.requestFullscreen();
  } else {
    document.exitFullscreen();
  }
}

function fabricationVisible(value) {
  writeStorage("fabricationVisible", value);
  settings.renderFabrication = value;
  redrawIfInitDone();
}

function silkscreenVisible(value) {
  writeStorage("silkscreenVisible", value);
  settings.renderSilkscreen = value;
  redrawIfInitDone();
}

function setHighlightPin1(value) {
  writeStorage("highlightpin1", value);
  settings.highlightpin1 = value;
  redrawIfInitDone();
}

function setHighlightRowOnClick(value) {
  settings.highlightRowOnClick = value;
  writeStorage("highlightRowOnClick", value);
  if (initDone) {
    populateBomTable();
  }
}

function getStoredCheckboxRefs(checkbox) {
  function convert(ref) {
    var intref = parseInt(ref);
    if (isNaN(intref)) {
      for (var i = 0; i < pcbdata.footprints.length; i++) {
        if (pcbdata.footprints[i].ref == ref) {
          return i;
        }
      }
      return -1;
    } else {
      return intref;
    }
  }
  if (!(checkbox in settings.checkboxStoredRefs)) {
    var val = readStorage("checkbox_" + checkbox);
    settings.checkboxStoredRefs[checkbox] = val ? val : "";
  }
  if (!settings.checkboxStoredRefs[checkbox]) {
    return new Set();
  } else {
    return new Set(settings.checkboxStoredRefs[checkbox].split(",").map(r => convert(r)).filter(a => a >= 0));
  }
}

function getCheckboxState(checkbox, references) {
  var storedRefsSet = getStoredCheckboxRefs(checkbox);
  var currentRefsSet = new Set(references.map(r => r[1]));
  // Get difference of current - stored
  var difference = new Set(currentRefsSet);
  for (ref of storedRefsSet) {
    difference.delete(ref);
  }
  if (difference.size == 0) {
    // All the current refs are stored
    return "checked";
  } else if (difference.size == currentRefsSet.size) {
    // None of the current refs are stored
    return "unchecked";
  } else {
    // Some of the refs are stored
    return "indeterminate";
  }
}

function setBomCheckboxState(checkbox, element, references) {
  var state = getCheckboxState(checkbox, references);
  element.checked = (state == "checked");
  element.indeterminate = (state == "indeterminate");
}

function createCheckboxHandlers(input, checkbox, references, row) {
  var clickHandler = () => {
    refsSet = getStoredCheckboxRefs(checkbox);
    var markWhenChecked = settings.markWhenChecked == checkbox;
    eventArgs = {
      checkbox: checkbox,
      refs: references,
    }
    if (input.checked) {
      // checkbox ticked
      for (var ref of references) {
        refsSet.add(ref[1]);
      }
      if (markWhenChecked) {
        row.classList.add("checked");
        for (var ref of references) {
          markedFootprints.add(ref[1]);
        }
        drawHighlights();
      }
      eventArgs.state = 'checked';
    } else {
      // checkbox unticked
      for (var ref of references) {
        refsSet.delete(ref[1]);
      }
      if (markWhenChecked) {
        row.classList.remove("checked");
        for (var ref of references) {
          markedFootprints.delete(ref[1]);
        }
        drawHighlights();
      }
      eventArgs.state = 'unchecked';
    }
    settings.checkboxStoredRefs[checkbox] = [...refsSet].join(",");
    writeStorage("checkbox_" + checkbox, settings.checkboxStoredRefs[checkbox]);
    updateCheckboxStats(checkbox);
    EventHandler.emitEvent(IBOM_EVENT_TYPES.CHECKBOX_CHANGE_EVENT, eventArgs);
  }

  return [
    (e) => {
      clickHandler();
    },
    (e) => {
      e.preventDefault();
      if (row.onmousemove) row.onmousemove();
    },
    (e) => {
      e.preventDefault();
      input.checked = !input.checked;
      input.indeterminate = false;
      clickHandler();
    }
  ];
}

function clearHighlightedFootprints() {
  if (currentHighlightedRowId) {
    document.getElementById(currentHighlightedRowId).classList.remove("highlighted");
    currentHighlightedRowId = null;
    highlightedFootprints = [];
    highlightedNet = null;
  }
}

function createRowHighlightHandler(rowid, refs, net) {
  return function () {
    const rowElement = document.getElementById(rowid);
    const indices = refs ? refs.map(r => r[1]) : [];

    if (selectedFootprintGroups[rowid]) {
      // Deselección
      delete selectedFootprintGroups[rowid];
      const colorIndex = rowIdToColorIndex[rowid];
delete rowIdToColorIndex[rowid];

// Opcional: limpiar índice usado si no está en uso por otro rowId
if (!Object.values(rowIdToColorIndex).includes(colorIndex)) {
  usedColorIndices.delete(colorIndex);
}
      rowElement.classList.remove("selected-persistent");
    } else {
      // Selección nueva
      selectedFootprintGroups[rowid] = indices;
      if (!(rowid in rowIdToColorIndex)) {
      let freeIndex = -1;
for (let i = 0; i < highlightColors.length; i++) {
  if (![...Object.values(rowIdToColorIndex)].includes(i)) {
    freeIndex = i;
    break;
  }
}

// Si todos los colores están usados, hacer fallback al siguiente secuencial
if (freeIndex === -1) {
  freeIndex = highlightColorIndex % highlightColors.length;
  highlightColorIndex++;
}

rowIdToColorIndex[rowid] = freeIndex;
      }
      rowElement.classList.add("selected-persistent");
    }

    updatePersistentHighlights(); // Recalcula y redibuja
  }
}


function updatePersistentHighlights() {
  highlightedFootprints = [];

  Object.values(selectedFootprintGroups).forEach(indices => {
    highlightedFootprints.push(...indices);
  });

  drawHighlights(); // función existente que actualiza el canvas
}


function updateNetColors() {
  writeStorage("netColors", JSON.stringify(settings.netColors));
  redrawIfInitDone();
}

function netColorChangeHandler(net) {
  return (event) => {
    settings.netColors[net] = event.target.value;
    updateNetColors();
  }
}

function netColorRightClick(net) {
  return (event) => {
    if (event.button == 2) {
      event.preventDefault();
      event.stopPropagation();

      var style = getComputedStyle(topmostdiv);
      var defaultNetColor = style.getPropertyValue('--track-color').trim();
      event.target.value = defaultNetColor;
      delete settings.netColors[net];
      updateNetColors();
    }
  }
}

function entryMatches(entry) {
  if (settings.bommode == "netlist") {
    // entry is just a net name
    return entry.toLowerCase().indexOf(filter) >= 0;
  }
  // check refs
  if (!settings.hiddenColumns.includes("References")) {
    for (var ref of entry) {
      if (ref[0].toLowerCase().indexOf(filter) >= 0) {
        return true;
      }
    }
  }
  // check fields
  for (var i in config.fields) {
    var f = config.fields[i];
    if (!settings.hiddenColumns.includes(f)) {
      for (var ref of entry) {
        if (String(pcbdata.bom.fields[ref[1]][i]).toLowerCase().indexOf(filter) >= 0) {
          return true;
        }
      }
    }
  }
  return false;
}

function findRefInEntry(entry) {
  return entry.filter(r => r[0].toLowerCase() == reflookup);
}

function highlightFilter(s) {
  if (!filter) {
    return s;
  }
  var parts = s.toLowerCase().split(filter);
  if (parts.length == 1) {
    return s;
  }
  var r = "";
  var pos = 0;
  for (var i in parts) {
    if (i > 0) {
      r += '<mark class="highlight">' +
        s.substring(pos, pos + filter.length) +
        '</mark>';
      pos += filter.length;
    }
    r += s.substring(pos, pos + parts[i].length);
    pos += parts[i].length;
  }
  return r;
}

function getBomListByLayer(layer) {
  switch (layer) {
    case 'F': return pcbdata.bom.F.slice();
    case 'B': return pcbdata.bom.B.slice();
    case 'FB': return pcbdata.bom.both.slice();
  }
  return [];
}

function getSelectedBomList() {
  if (settings.bommode == "netlist") {
    return pcbdata.nets.slice();
  }
  var out = getBomListByLayer(settings.canvaslayout);

  if (settings.bommode == "ungrouped") {
    // expand bom table
    var expandedTable = [];
    for (var bomentry of out) {
      for (var ref of bomentry) {
        expandedTable.push([ref]);
      }
    }
    return expandedTable;
  }

  return out;
}

function checkboxSetUnsetAllHandler(checkboxname) {
  return function () {
    var checkboxnum = 0;
    while (checkboxnum < settings.checkboxes.length &&
      settings.checkboxes[checkboxnum].toLowerCase() != checkboxname.toLowerCase()) {
      checkboxnum++;
    }
    if (checkboxnum >= settings.checkboxes.length) {
      return;
    }
    var allset = true;
    var checkbox;
    var row;
    for (row of bombody.childNodes) {
      checkbox = row.childNodes[checkboxnum + 1].childNodes[0];
      if (!checkbox.checked || checkbox.indeterminate) {
        allset = false;
        break;
      }
    }
    for (row of bombody.childNodes) {
      checkbox = row.childNodes[checkboxnum + 1].childNodes[0];
      checkbox.checked = !allset;
      checkbox.indeterminate = false;
      checkbox.onchange();
    }
  }
}

function createColumnHeader(name, cls, comparator, is_checkbox = false) {
  var th = document.createElement("TH");
  th.innerHTML = name;
  th.classList.add(cls);
  if (is_checkbox)
    th.setAttribute("col_name", "bom-checkbox");
  else
    th.setAttribute("col_name", name);
  var span = document.createElement("SPAN");
  span.classList.add("sortmark");
  span.classList.add("none");
  th.appendChild(span);
  var spacer = document.createElement("div");
  spacer.className = "column-spacer";
  th.appendChild(spacer);
  spacer.onclick = function () {
    if (currentSortColumn && th !== currentSortColumn) {
      // Currently sorted by another column
      currentSortColumn.childNodes[1].classList.remove(currentSortOrder);
      currentSortColumn.childNodes[1].classList.add("none");
      currentSortColumn = null;
      currentSortOrder = null;
    }
    if (currentSortColumn && th === currentSortColumn) {
      // Already sorted by this column
      if (currentSortOrder == "asc") {
        // Sort by this column, descending order
        bomSortFunction = function (a, b) {
          return -comparator(a, b);
        }
        currentSortColumn.childNodes[1].classList.remove("asc");
        currentSortColumn.childNodes[1].classList.add("desc");
        currentSortOrder = "desc";
      } else {
        // Unsort
        bomSortFunction = null;
        currentSortColumn.childNodes[1].classList.remove("desc");
        currentSortColumn.childNodes[1].classList.add("none");
        currentSortColumn = null;
        currentSortOrder = null;
      }
    } else {
      // Sort by this column, ascending order
      bomSortFunction = comparator;
      currentSortColumn = th;
      currentSortColumn.childNodes[1].classList.remove("none");
      currentSortColumn.childNodes[1].classList.add("asc");
      currentSortOrder = "asc";
    }
    populateBomBody();
  }
  if (is_checkbox) {
    spacer.onclick = fancyDblClickHandler(
      spacer, spacer.onclick, checkboxSetUnsetAllHandler(name));
  }
  return th;
}

function populateBomHeader(placeHolderColumn = null, placeHolderElements = null) {
  while (bomhead.firstChild) {
    bomhead.removeChild(bomhead.firstChild);
  }
  var tr = document.createElement("TR");
  var th = document.createElement("TH");
  th.classList.add("numCol");

  var vismenu = document.createElement("div");
  vismenu.id = "vismenu";
  vismenu.classList.add("menu");

  var visbutton = document.createElement("div");
  visbutton.classList.add("visbtn");
  visbutton.classList.add("hideonprint");

  var viscontent = document.createElement("div");
  viscontent.classList.add("menu-content");
  viscontent.id = "vismenu-content";

  settings.columnOrder.forEach(column => {
    if (typeof column !== "string")
      return;

    // Skip empty columns
    if (column === "checkboxes" && settings.checkboxes.length == 0)
      return;
    else if (column === "Quantity" && settings.bommode == "ungrouped")
      return;

    var label = document.createElement("label");
    label.classList.add("menu-label");

    var input = document.createElement("input");
    input.classList.add("visibility_checkbox");
    input.type = "checkbox";
    input.onchange = function (e) {
      setShowBOMColumn(column, e.target.checked)
    };
    input.checked = !(settings.hiddenColumns.includes(column));

    label.appendChild(input);
    if (column.length > 0)
      label.append(column[0].toUpperCase() + column.slice(1));

    viscontent.appendChild(label);
  });

  viscontent.childNodes[0].classList.add("menu-label-top");

  vismenu.appendChild(visbutton);
  if (settings.bommode != "netlist") {
    vismenu.appendChild(viscontent);
    th.appendChild(vismenu);
  }
  tr.appendChild(th);

  var checkboxCompareClosure = function (checkbox) {
    return (a, b) => {
      var stateA = getCheckboxState(checkbox, a);
      var stateB = getCheckboxState(checkbox, b);
      if (stateA > stateB) return -1;
      if (stateA < stateB) return 1;
      return 0;
    }
  }
  var stringFieldCompareClosure = function (fieldIndex) {
    return (a, b) => {
      var fa = pcbdata.bom.fields[a[0][1]][fieldIndex];
      var fb = pcbdata.bom.fields[b[0][1]][fieldIndex];
      if (fa != fb) return fa > fb ? 1 : -1;
      else return 0;
    }
  }
  var referenceRegex = /(?<prefix>[^0-9]+)(?<number>[0-9]+)/;
  var compareRefs = (a, b) => {
    var ra = referenceRegex.exec(a);
    var rb = referenceRegex.exec(b);
    if (ra === null || rb === null) {
      if (a != b) return a > b ? 1 : -1;
      return 0;
    } else {
      if (ra.groups.prefix != rb.groups.prefix) {
        return ra.groups.prefix > rb.groups.prefix ? 1 : -1;
      }
      if (ra.groups.number != rb.groups.number) {
        return parseInt(ra.groups.number) > parseInt(rb.groups.number) ? 1 : -1;
      }
      return 0;
    }
  }
  if (settings.bommode == "netlist") {
    tr.appendChild(createColumnHeader("Net name", "bom-netname", (a, b) => {
      if (a > b) return -1;
      if (a < b) return 1;
      return 0;
    }));
    tr.appendChild(createColumnHeader("Color", "bom-color", (a, b) => {
      return 0;
    }));
  } else {
    // Filter hidden columns
    var columns = settings.columnOrder.filter(e => !settings.hiddenColumns.includes(e));
    var valueIndex = config.fields.indexOf("Value");
    var footprintIndex = config.fields.indexOf("Footprint");
    columns.forEach((column) => {
      if (column === placeHolderColumn) {
        var n = 1;
        if (column === "checkboxes")
          n = settings.checkboxes.length;
        for (i = 0; i < n; i++) {
          td = placeHolderElements.shift();
          tr.appendChild(td);
        }
        return;
      } else if (column === "checkboxes") {
        for (var checkbox of settings.checkboxes) {
          th = createColumnHeader(
            checkbox, "bom-checkbox", checkboxCompareClosure(checkbox), true);
          tr.appendChild(th);
        }
      } else if (column === "References") {
        tr.appendChild(createColumnHeader("References", "references", (a, b) => {
          var i = 0;
          while (i < a.length && i < b.length) {
            if (a[i][0] != b[i][0]) return compareRefs(a[i][0], b[i][0]);
            i++;
          }
          return a.length - b.length;
        }));
      } else if (column === "Value") {
        tr.appendChild(createColumnHeader("Value", "value", (a, b) => {
          var ra = a[0][1], rb = b[0][1];
          return valueCompare(
            pcbdata.bom.parsedValues[ra], pcbdata.bom.parsedValues[rb],
            pcbdata.bom.fields[ra][valueIndex], pcbdata.bom.fields[rb][valueIndex]);
        }));
        return;
      } else if (column === "Footprint") {
        tr.appendChild(createColumnHeader(
          "Footprint", "footprint", stringFieldCompareClosure(footprintIndex)));
      } else if (column === "Quantity" && settings.bommode == "grouped") {
        tr.appendChild(createColumnHeader("Quantity", "quantity", (a, b) => {
          return a.length - b.length;
        }));
      } else {
        // Other fields
        var i = config.fields.indexOf(column);
        if (i < 0)
          return;
        tr.appendChild(createColumnHeader(
          column, `field${i + 1}`, stringFieldCompareClosure(i)));
      }
    });
  }
  bomhead.appendChild(tr);
}

function populateBomBody(placeholderColumn = null, placeHolderElements = null) {
  const urlRegex = /^(https?:\/\/[^\s\/$.?#][^\s]*|file:\/\/([a-zA-Z]:|\/)[^\x00]+)$/;
  while (bom.firstChild) {
    bom.removeChild(bom.firstChild);
  }
  highlightHandlers = [];
  footprintIndexToHandler = {};
  netsToHandler = {};
  currentHighlightedRowId = null;
  var first = true;
  var style = getComputedStyle(topmostdiv);
  var defaultNetColor = style.getPropertyValue('--track-color').trim();

  bomtable = getSelectedBomList();

  if (bomSortFunction) {
    bomtable = bomtable.sort(bomSortFunction);
  }
  for (var i in bomtable) {
    var bomentry = bomtable[i];
    if (filter && !entryMatches(bomentry)) {
      continue;
    }
    var references = null;
    var netname = null;
    var tr = document.createElement("TR");
    var td = document.createElement("TD");
    var rownum = +i + 1;
    tr.id = "bomrow" + rownum;
    td.textContent = rownum;
    tr.appendChild(td);
    if (settings.bommode == "netlist") {
      netname = bomentry;
      td = document.createElement("TD");
      td.innerHTML = highlightFilter(netname ? netname : "&lt;no net&gt;");
      tr.appendChild(td);
      var color = settings.netColors[netname] || defaultNetColor;
      td = document.createElement("TD");
      var colorBox = document.createElement("INPUT");
      colorBox.type = "color";
      colorBox.value = color;
      colorBox.onchange = netColorChangeHandler(netname);
      colorBox.onmouseup = netColorRightClick(netname);
      colorBox.oncontextmenu = (e) => e.preventDefault();
      td.appendChild(colorBox);
      td.classList.add("color-column");
      tr.appendChild(td);
    } else {
      if (reflookup) {
        references = findRefInEntry(bomentry);
        if (references.length == 0) {
          continue;
        }
      } else {
        references = bomentry;
      }
      // Filter hidden columns
      var columns = settings.columnOrder.filter(e => !settings.hiddenColumns.includes(e));
      columns.forEach((column) => {
        if (column === placeholderColumn) {
          var n = 1;
          if (column === "checkboxes")
            n = settings.checkboxes.length;
          for (i = 0; i < n; i++) {
            td = placeHolderElements.shift();
            tr.appendChild(td);
          }
          return;
        } else if (column === "checkboxes") {
          for (var checkbox of settings.checkboxes) {
            if (checkbox) {
              td = document.createElement("TD");
              var input = document.createElement("input");
              input.type = "checkbox";
              [input.onchange, td.ontouchstart, td.ontouchend] = createCheckboxHandlers(input, checkbox, references, tr);
              setBomCheckboxState(checkbox, input, references);
              if (input.checked && settings.markWhenChecked == checkbox) {
                tr.classList.add("checked");
              }
              td.appendChild(input);
              tr.appendChild(td);
            }
          }
        } else if (column === "References") {
          td = document.createElement("TD");
          td.innerHTML = highlightFilter(references.map(r => r[0]).join(", "));
          tr.appendChild(td);
        } else if (column === "Quantity" && settings.bommode == "grouped") {
          // Quantity
          td = document.createElement("TD");
          td.textContent = references.length;
          tr.appendChild(td);
        } else {
          // All the other fields
          var field_index = config.fields.indexOf(column)
          if (field_index < 0)
            return;
          var valueSet = new Set();
          references.map(r => r[1]).forEach((id) => valueSet.add(pcbdata.bom.fields[id][field_index]));
          td = document.createElement("TD");
          var output = new Array();
          for (let item of valueSet) {
            const visible = highlightFilter(String(item));
            if (typeof item === 'string' && item.match(urlRegex)) {
              output.push(`<a href="${item}" target="_blank">${visible}</a>`);
            } else {
              output.push(visible);
            }
          }
          td.innerHTML = output.join(", ");
          tr.appendChild(td);
        }
      });
    }
    bom.appendChild(tr);
var handler = createRowHighlightHandler(tr.id, references, netname);
tr.onmousedown = handler;

highlightHandlers.push({
  id: tr.id,
  handler: handler,
    });
    if (references !== null) {
      for (var refIndex of references.map(r => r[1])) {
        footprintIndexToHandler[refIndex] = handler;
      }
    }
    if (netname !== null) {
      netsToHandler[netname] = handler;
    }
    //if ((filter || reflookup) && first) {
      //handler();
      //first = false;
    //}
  }
  EventHandler.emitEvent(
    IBOM_EVENT_TYPES.BOM_BODY_CHANGE_EVENT, {
    filter: filter,
    reflookup: reflookup,
    checkboxes: settings.checkboxes,
    bommode: settings.bommode,
  });
}

function highlightPreviousRow() {
  if (!currentHighlightedRowId) {
    highlightHandlers[highlightHandlers.length - 1].handler();
  } else {
    if (highlightHandlers.length > 1 &&
      highlightHandlers[0].id == currentHighlightedRowId) {
      highlightHandlers[highlightHandlers.length - 1].handler();
    } else {
      for (var i = 0; i < highlightHandlers.length - 1; i++) {
        if (highlightHandlers[i + 1].id == currentHighlightedRowId) {
          highlightHandlers[i].handler();
          break;
        }
      }
    }
  }
  smoothScrollToRow(currentHighlightedRowId);
}

function highlightNextRow() {
  if (!currentHighlightedRowId) {
    highlightHandlers[0].handler();
  } else {
    if (highlightHandlers.length > 1 &&
      highlightHandlers[highlightHandlers.length - 1].id == currentHighlightedRowId) {
      highlightHandlers[0].handler();
    } else {
      for (var i = 1; i < highlightHandlers.length; i++) {
        if (highlightHandlers[i - 1].id == currentHighlightedRowId) {
          highlightHandlers[i].handler();
          break;
        }
      }
    }
  }
  smoothScrollToRow(currentHighlightedRowId);
}

function populateBomTable() {
  populateBomHeader();
  populateBomBody();
  setBomHandlers();
  resizableGrid(bomhead);
}

function footprintsClicked(footprintIndexes) {
  var lastClickedIndex = footprintIndexes.indexOf(lastClicked);
  for (var i = 1; i <= footprintIndexes.length; i++) {
    var refIndex = footprintIndexes[(lastClickedIndex + i) % footprintIndexes.length];
    if (refIndex in footprintIndexToHandler) {
      lastClicked = refIndex;
      footprintIndexToHandler[refIndex]();
      smoothScrollToRow(currentHighlightedRowId);
      break;
    }
  }
}

function netClicked(net) {
  if (net in netsToHandler) {
    netsToHandler[net]();
    smoothScrollToRow(currentHighlightedRowId);
  } else {
    clearHighlightedFootprints();
    highlightedNet = net;
    drawHighlights();
  }
}

function updateFilter(input) {
  filter = input.toLowerCase();
  populateBomTable();
}

function updateRefLookup(input) {
  reflookup = input.toLowerCase();
  populateBomTable();
}

function changeCanvasLayout(layout) {
  document.getElementById("fl-btn").classList.remove("depressed");
  document.getElementById("fb-btn").classList.remove("depressed");
  document.getElementById("bl-btn").classList.remove("depressed");
  switch (layout) {
    case 'F':
      document.getElementById("fl-btn").classList.add("depressed");
      if (settings.bomlayout != "bom-only") {
        canvassplit.collapse(1);
      }
      break;
    case 'B':
      document.getElementById("bl-btn").classList.add("depressed");
      if (settings.bomlayout != "bom-only") {
        canvassplit.collapse(0);
      }
      break;
    default:
      document.getElementById("fb-btn").classList.add("depressed");
      if (settings.bomlayout != "bom-only") {
        canvassplit.setSizes([50, 50]);
      }
  }
  settings.canvaslayout = layout;
  writeStorage("canvaslayout", layout);
  resizeAll();
  changeBomMode(settings.bommode);
}

function populateMetadata() {
  document.getElementById("title").innerHTML = pcbdata.metadata.title;
  document.getElementById("revision").innerHTML = "Rev: " + pcbdata.metadata.revision;
  document.getElementById("company").innerHTML = pcbdata.metadata.company;
  document.getElementById("filedate").innerHTML = pcbdata.metadata.date;
  if (pcbdata.metadata.title != "") {
    document.title = pcbdata.metadata.title + " BOM";
  }
  // Calculate board stats
  var fp_f = 0,
    fp_b = 0,
    pads_f = 0,
    pads_b = 0,
    pads_th = 0;
  for (var i = 0; i < pcbdata.footprints.length; i++) {
    if (pcbdata.bom.skipped.includes(i)) continue;
    var mod = pcbdata.footprints[i];
    if (mod.layer == "F") {
      fp_f++;
    } else {
      fp_b++;
    }
    for (var pad of mod.pads) {
      if (pad.type == "th") {
        pads_th++;
      } else {
        if (pad.layers.includes("F")) {
          pads_f++;
        }
        if (pad.layers.includes("B")) {
          pads_b++;
        }
      }
    }
  }
  document.getElementById("stats-components-front").innerHTML = fp_f;
  document.getElementById("stats-components-back").innerHTML = fp_b;
  document.getElementById("stats-components-total").innerHTML = fp_f + fp_b;
  document.getElementById("stats-groups-front").innerHTML = pcbdata.bom.F.length;
  document.getElementById("stats-groups-back").innerHTML = pcbdata.bom.B.length;
  document.getElementById("stats-groups-total").innerHTML = pcbdata.bom.both.length;
  document.getElementById("stats-smd-pads-front").innerHTML = pads_f;
  document.getElementById("stats-smd-pads-back").innerHTML = pads_b;
  document.getElementById("stats-smd-pads-total").innerHTML = pads_f + pads_b;
  document.getElementById("stats-th-pads").innerHTML = pads_th;
  // Update version string
  document.getElementById("github-link").innerHTML = "InteractiveHtmlBom&nbsp;" +
    /^v\d+\.\d+/.exec(pcbdata.ibom_version)[0];
}

function changeBomLayout(layout) {
  document.getElementById("bom-btn").classList.remove("depressed");
  document.getElementById("lr-btn").classList.remove("depressed");
  document.getElementById("tb-btn").classList.remove("depressed");
  switch (layout) {
    case 'bom-only':
      document.getElementById("bom-btn").classList.add("depressed");
      if (bomsplit) {
        bomsplit.destroy();
        bomsplit = null;
        canvassplit.destroy();
        canvassplit = null;
      }
      document.getElementById("frontcanvas").style.display = "none";
      document.getElementById("backcanvas").style.display = "none";
      document.getElementById("topmostdiv").style.height = "";
      document.getElementById("topmostdiv").style.display = "block";
      break;
    case 'top-bottom':
      document.getElementById("tb-btn").classList.add("depressed");
      document.getElementById("frontcanvas").style.display = "";
      document.getElementById("backcanvas").style.display = "";
      document.getElementById("topmostdiv").style.height = "100%";
      document.getElementById("topmostdiv").style.display = "flex";
      document.getElementById("bomdiv").classList.remove("split-horizontal");
      document.getElementById("canvasdiv").classList.remove("split-horizontal");
      document.getElementById("frontcanvas").classList.add("split-horizontal");
      document.getElementById("backcanvas").classList.add("split-horizontal");
      if (bomsplit) {
        bomsplit.destroy();
        bomsplit = null;
        canvassplit.destroy();
        canvassplit = null;
      }
      bomsplit = Split(['#bomdiv', '#canvasdiv'], {
        sizes: [50, 50],
        onDragEnd: resizeAll,
        direction: "vertical",
        gutterSize: 5
      });
      canvassplit = Split(['#frontcanvas', '#backcanvas'], {
        sizes: [50, 50],
        gutterSize: 5,
        onDragEnd: resizeAll
      });
      break;
    case 'left-right':
      document.getElementById("lr-btn").classList.add("depressed");
      document.getElementById("frontcanvas").style.display = "";
      document.getElementById("backcanvas").style.display = "";
      document.getElementById("topmostdiv").style.height = "100%";
      document.getElementById("topmostdiv").style.display = "flex";
      document.getElementById("bomdiv").classList.add("split-horizontal");
      document.getElementById("canvasdiv").classList.add("split-horizontal");
      document.getElementById("frontcanvas").classList.remove("split-horizontal");
      document.getElementById("backcanvas").classList.remove("split-horizontal");
      if (bomsplit) {
        bomsplit.destroy();
        bomsplit = null;
        canvassplit.destroy();
        canvassplit = null;
      }
      bomsplit = Split(['#bomdiv', '#canvasdiv'], {
        sizes: [50, 50],
        onDragEnd: resizeAll,
        gutterSize: 5
      });
      canvassplit = Split(['#frontcanvas', '#backcanvas'], {
        sizes: [50, 50],
        gutterSize: 5,
        direction: "vertical",
        onDragEnd: resizeAll
      });
  }
  settings.bomlayout = layout;
  writeStorage("bomlayout", layout);
  changeCanvasLayout(settings.canvaslayout);
}

function changeBomMode(mode) {
  document.getElementById("bom-grouped-btn").classList.remove("depressed");
  document.getElementById("bom-ungrouped-btn").classList.remove("depressed");
  document.getElementById("bom-netlist-btn").classList.remove("depressed");
  var chkbxs = document.getElementsByClassName("visibility_checkbox");

  switch (mode) {
    case 'grouped':
      document.getElementById("bom-grouped-btn").classList.add("depressed");
      for (var i = 0; i < chkbxs.length; i++) {
        chkbxs[i].disabled = false;
      }
      break;
    case 'ungrouped':
      document.getElementById("bom-ungrouped-btn").classList.add("depressed");
      for (var i = 0; i < chkbxs.length; i++) {
        chkbxs[i].disabled = false;
      }
      break;
    case 'netlist':
      document.getElementById("bom-netlist-btn").classList.add("depressed");
      for (var i = 0; i < chkbxs.length; i++) {
        chkbxs[i].disabled = true;
      }
  }

  writeStorage("bommode", mode);
  if (mode != settings.bommode) {
    settings.bommode = mode;
    bomSortFunction = null;
    currentSortColumn = null;
    currentSortOrder = null;
    clearHighlightedFootprints();
  }
  populateBomTable();
}

function focusFilterField() {
  focusInputField(document.getElementById("filter"));
}

function focusRefLookupField() {
  focusInputField(document.getElementById("reflookup"));
}

function toggleBomCheckbox(bomrowid, checkboxnum) {
  if (!bomrowid || checkboxnum > settings.checkboxes.length) {
    return;
  }
  var bomrow = document.getElementById(bomrowid);
  var childNum = checkboxnum + settings.columnOrder.indexOf("checkboxes");
  var checkbox = bomrow.childNodes[childNum].childNodes[0];
  checkbox.checked = !checkbox.checked;
  checkbox.indeterminate = false;
  checkbox.onchange();
}

function checkBomCheckbox(bomrowid, checkboxname) {
  var checkboxnum = 0;
  while (checkboxnum < settings.checkboxes.length &&
    settings.checkboxes[checkboxnum].toLowerCase() != checkboxname.toLowerCase()) {
    checkboxnum++;
  }
  if (!bomrowid || checkboxnum >= settings.checkboxes.length) {
    return;
  }
  var bomrow = document.getElementById(bomrowid);
  var childNum = checkboxnum + 1 + settings.columnOrder.indexOf("checkboxes");
  var checkbox = bomrow.childNodes[childNum].childNodes[0];
  checkbox.checked = true;
  checkbox.indeterminate = false;
  checkbox.onchange();
}

function setBomCheckboxes(value) {
  writeStorage("bomCheckboxes", value);
  settings.checkboxes = value.split(",").map((e) => e.trim()).filter((e) => e);
  prepCheckboxes();
  populateMarkWhenCheckedOptions();
  setMarkWhenChecked(settings.markWhenChecked);
}

function setMarkWhenChecked(value) {
  writeStorage("markWhenChecked", value);
  settings.markWhenChecked = value;
  markedFootprints.clear();
  for (var ref of (value ? getStoredCheckboxRefs(value) : [])) {
    markedFootprints.add(ref);
  }
  populateBomTable();
  drawHighlights();
}

function prepCheckboxes() {
  var table = document.getElementById("checkbox-stats");
  while (table.childElementCount > 1) {
    table.removeChild(table.lastChild);
  }
  if (settings.checkboxes.length) {
    table.style.display = "";
  } else {
    table.style.display = "none";
  }
  for (var checkbox of settings.checkboxes) {
    var tr = document.createElement("TR");
    var td = document.createElement("TD");
    td.innerHTML = checkbox;
    tr.appendChild(td);
    td = document.createElement("TD");
    td.id = "checkbox-stats-" + checkbox;
    var progressbar = document.createElement("div");
    progressbar.classList.add("bar");
    td.appendChild(progressbar);
    var text = document.createElement("div");
    text.classList.add("text");
    td.appendChild(text);
    tr.appendChild(td);
    table.appendChild(tr);
    updateCheckboxStats(checkbox);
  }
}

function populateMarkWhenCheckedOptions() {
  var container = document.getElementById("markWhenCheckedContainer");

  if (settings.checkboxes.length == 0) {
    container.parentElement.style.display = "none";
    return;
  }

  container.innerHTML = '';
  container.parentElement.style.display = "inline-block";

  function createOption(name, displayName) {
    var id = "markWhenChecked-" + name;

    var div = document.createElement("div");
    div.classList.add("radio-container");

    var input = document.createElement("input");
    input.type = "radio";
    input.name = "markWhenChecked";
    input.value = name;
    input.id = id;
    input.onchange = () => setMarkWhenChecked(name);
    div.appendChild(input);

    // Preserve the selected element when the checkboxes change
    if (name == settings.markWhenChecked) {
      input.checked = true;
    }

    var label = document.createElement("label");
    label.innerHTML = displayName;
    label.htmlFor = id;
    div.appendChild(label);

    container.appendChild(div);
  }
  createOption("", "None");
  for (var checkbox of settings.checkboxes) {
    createOption(checkbox, checkbox);
  }
}

function updateCheckboxStats(checkbox) {
  var checked = getStoredCheckboxRefs(checkbox).size;
  var total = pcbdata.footprints.length - pcbdata.bom.skipped.length;
  var percent = checked * 100.0 / total;
  var td = document.getElementById("checkbox-stats-" + checkbox);
  td.firstChild.style.width = percent + "%";
  td.lastChild.innerHTML = checked + "/" + total + " (" + Math.round(percent) + "%)";
}

function constrain(number, min, max) {
  return Math.min(Math.max(parseInt(number), min), max);
}

document.onkeydown = function (e) {
  switch (e.key) {
    case "n":
      if (document.activeElement.type == "text") {
        return;
      }
      if (currentHighlightedRowId !== null) {
        checkBomCheckbox(currentHighlightedRowId, "placed");
        highlightNextRow();
        e.preventDefault();
      }
      break;
    case "ArrowUp":
      highlightPreviousRow();
      e.preventDefault();
      break;
    case "ArrowDown":
      highlightNextRow();
      e.preventDefault();
      break;
    case "ArrowLeft":
    case "ArrowRight":
      if (document.activeElement.type != "text") {
        e.preventDefault();
        let boardRotationElement = document.getElementById("boardRotation")
        settings.boardRotation = parseInt(boardRotationElement.value);  // degrees / 5
        if (e.key == "ArrowLeft") {
          settings.boardRotation += 3;  // 15 degrees
        }
        else {
          settings.boardRotation -= 3;
        }
        settings.boardRotation = constrain(settings.boardRotation, boardRotationElement.min, boardRotationElement.max);
        boardRotationElement.value = settings.boardRotation
        setBoardRotation(settings.boardRotation);
      }
      break;
    default:
      break;
  }
  if (e.altKey) {
    switch (e.key) {
      case "f":
        focusFilterField();
        e.preventDefault();
        break;
      case "r":
        focusRefLookupField();
        e.preventDefault();
        break;
      case "z":
        changeBomLayout("bom-only");
        e.preventDefault();
        break;
      case "x":
        changeBomLayout("left-right");
        e.preventDefault();
        break;
      case "c":
        changeBomLayout("top-bottom");
        e.preventDefault();
        break;
      case "v":
        changeCanvasLayout("F");
        e.preventDefault();
        break;
      case "b":
        changeCanvasLayout("FB");
        e.preventDefault();
        break;
      case "n":
        changeCanvasLayout("B");
        e.preventDefault();
        break;
      default:
        break;
    }
    if (e.key >= '1' && e.key <= '9') {
      toggleBomCheckbox(currentHighlightedRowId, parseInt(e.key));
      e.preventDefault();
    }
  }
}

function hideNetlistButton() {
  document.getElementById("bom-ungrouped-btn").classList.remove("middle-button");
  document.getElementById("bom-ungrouped-btn").classList.add("right-most-button");
  document.getElementById("bom-netlist-btn").style.display = "none";
}

function topToggle() {
  var top = document.getElementById("top");
  var toptoggle = document.getElementById("toptoggle");
  if (top.style.display === "none") {
    top.style.display = "flex";
    toptoggle.classList.remove("flipped");
  } else {
    top.style.display = "none";
    toptoggle.classList.add("flipped");
  }
}

window.onload = function (e) {
  initRender();
  initStorage();
  initDefaults();
  initUtils();
  cleanGutters();
  populateMetadata();
  dbgdiv = document.getElementById("dbg");
  bom = document.getElementById("bombody");
  bomhead = document.getElementById("bomhead");
  filter = "";
  reflookup = "";
  if (!("nets" in pcbdata)) {
    hideNetlistButton();
  }
  initDone = true;
  setBomCheckboxes(document.getElementById("bomCheckboxes").value);
  // Triggers render
  changeBomLayout(settings.bomlayout);

  // Users may leave fullscreen without touching the checkbox. Uncheck.
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement)
      document.getElementById('fullscreenCheckbox').checked = false;
  });
}

window.onresize = resizeAll;
window.matchMedia("print").addListener(resizeAll);

