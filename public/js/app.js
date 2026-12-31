import {
  ROOM_PYEONG_PRESETS,
  CEILING_HEIGHT_PRESETS,
  AC_BRANDS,
  AC_CATALOG,
  registerCustomAcModel,
  FAN_MODES,
  ENV_ELEMENT_CATALOG,
  PARTITION_PRESETS,
  OBSTACLE_CATALOG,
  INSULATION_LEVELS,
  ROOF_LOAD_OPTIONS,
  VENTILATION_OPTIONS,
  WINDOW_WALL_OPTIONS,
  ROOM_TEMPLATES,
  getAcSpec,
  computeRoomFloorArea,
  isPointOutsideRoom,
} from './catalog.js';
import { CoolingCFDSolver, temperatureToRGB } from './cfd-solver.js';
import { RoomCoolingScene3D } from './scene3d.js';

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function uid(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function formatClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

const FAN_SHORT_LABELS = {
  turbo: '터보풍',
  high: '강풍',
  low: '약풍',
  auto: '자동풍',
  windfree: '무풍',
};

const state = {
  templateKey: 'apt-living-kitchen',
  room: null,
  acs: [],
  envElements: [],
  partitions: [],
  obstacles: [],
  selection: null,
  isPlaying: true,
  speedMultiplier: 5,
  acFilter: 'all',
  acBrand: 'all',
  acSearch: '',
  modalBrand: 'all',
  modalType: 'all',
  modalSize: 'all',
  modalSearch: '',
  modalReplaceAcId: null,
  advHudOpen: false,
  drawWallActive: false,
};

const MAX_HISTORY = 35;
const undoStack = [];
const redoStack = [];
let isBooting = true;

function captureSnapshot() {
  return {
    room: structuredClone(state.room),
    acs: structuredClone(state.acs),
    envElements: structuredClone(state.envElements),
    partitions: structuredClone(state.partitions),
    obstacles: structuredClone(state.obstacles),
    selection: state.selection ? structuredClone(state.selection) : null,
  };
}

function updateUndoRedoButtons() {
  const uBtn = document.getElementById('btn-undo');
  const rBtn = document.getElementById('btn-redo');
  if (uBtn) uBtn.disabled = undoStack.length === 0;
  if (rBtn) rBtn.disabled = redoStack.length === 0;
}

function pushUndoSnapshot() {
  if (isBooting || !state.room) return;
  undoStack.push(captureSnapshot());
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack.length = 0;
  updateUndoRedoButtons();
}

function applySnapshotState(snap) {
  const prevRoomKey = state.room
    ? `${state.room.width}:${state.room.depth}:${state.room.height}:${state.room.shape}:${state.room.cutWidth}:${state.room.cutDepth}`
    : '';
  state.room = structuredClone(snap.room);
  state.acs = structuredClone(snap.acs);
  state.envElements = structuredClone(snap.envElements);
  state.partitions = structuredClone(snap.partitions);
  state.obstacles = structuredClone(snap.obstacles);
  state.selection = snap.selection ? structuredClone(snap.selection) : null;

  const nextRoomKey = `${state.room.width}:${state.room.depth}:${state.room.height}:${state.room.shape}:${state.room.cutWidth}:${state.room.cutDepth}`;
  syncRoomFormFromState();
  if (prevRoomKey !== nextRoomKey) {
    solver.configureRoom(state.room);
  } else {
    Object.assign(solver.room, state.room);
  }
  solver.voxelizeScene(state.partitions, state.obstacles, state.envElements);
  scene3d.syncScene(state);
  scene3d.setSelection(state.selection);
  renderInspector(true);
  renderHierarchyList();
  updateSelectionQuickBar();
  updateEmptyAcCallout();
  updateAnalyticsUI();
  updateUndoRedoButtons();
}

function performUndo() {
  if (undoStack.length === 0) return;
  redoStack.push(captureSnapshot());
  const snap = undoStack.pop();
  applySnapshotState(snap);
}

function performRedo() {
  if (redoStack.length === 0) return;
  undoStack.push(captureSnapshot());
  const snap = redoStack.pop();
  applySnapshotState(snap);
}

const solver = new CoolingCFDSolver();
const canvasMount = document.getElementById('canvas-mount');

let renderedInspectorKey = '';

function updateHoverTooltip(info) {
  const tip = document.getElementById('hover-temp-tooltip');
  if (!tip) return;
  if (!info || !info.active) {
    tip.style.display = 'none';
    return;
  }

  const [r, g, b] = temperatureToRGB(info.temp);
  let feelWord = '적당함';
  if (info.temp <= 21.5) feelWord = '매우 시원';
  else if (info.temp <= 25.0) feelWord = '시원·쾌적';
  else if (info.temp <= 27.5) feelWord = '보통';
  else if (info.temp <= 29.5) feelWord = '다소 더움';
  else feelWord = '더움';

  let windWord = '바람 거의 없음';
  if (info.speed >= 0.95) windWord = '찬 바람 강함';
  else if (info.speed >= 0.32) windWord = '바람 솔솔 불어옴';
  else if (info.speed >= 0.1) windWord = '미세한 공기 흐름';

  const dot = document.getElementById('hover-temp-dot');
  const txt = document.getElementById('hover-temp-text');
  const sub = document.getElementById('hover-wind-text');

  dot.style.backgroundColor = `rgb(${r}, ${g}, ${b})`;
  txt.textContent = `${info.temp.toFixed(1)}°C · ${feelWord}`;
  sub.textContent = `${windWord} (${info.speed.toFixed(2)}m/s)`;

  tip.style.display = 'flex';
  const maxX = window.innerWidth - 185;
  const maxY = window.innerHeight - 64;
  const left = clamp(info.clientX + 16, 8, Math.max(10, maxX));
  const top = clamp(info.clientY + 16, 56, Math.max(60, maxY));
  tip.style.transform = `translate(${left}px, ${top}px)`;
}

const scene3d = new RoomCoolingScene3D(canvasMount, solver, {
  onSelect(sel) {
    state.selection = sel;
    renderInspector(true);
    renderHierarchyList();
    updateSelectionQuickBar();
  },
  onDragStart() {
    pushUndoSnapshot();
  },
  onItemMoved(sel, patch) {
    const target = findEntity(sel);
    if (!target) return;
    Object.assign(target, patch);
    solver.markGeometryDirty();
    syncInspectorCoordsInPlace(target);
    renderHierarchyList();
    updateSelectionQuickBar();
  },
  onHoverTemp(info) {
    updateHoverTooltip(info);
  },
  onPartitionDrawn({ presetId, x, z, w, rotation }) {
    pushUndoSnapshot();
    const preset =
      PARTITION_PRESETS.find((p) => p.presetId === presetId) || PARTITION_PRESETS[0];
    const r = state.room;
    const h =
      preset.presetId === 'drywall-full'
        ? r.height
        : Math.min(preset.h, r.height - (preset.y || 0));

    const newPart = {
      id: uid('part'),
      presetId: preset.presetId,
      name: `${preset.name} ${state.partitions.length + 1}`,
      material: preset.material,
      w: Number(clamp(w, 0.35, 20).toFixed(2)),
      h: Number(h.toFixed(2)),
      t: preset.t,
      x: Number(x.toFixed(2)),
      y: preset.y || 0,
      z: Number(z.toFixed(2)),
      rotation,
      permeability: preset.permeability,
      color: preset.color,
    };

    state.partitions.push(newPart);
    state.selection = { type: 'partition', id: newPart.id };
    setDrawWallMode(false);
    solver.markGeometryDirty();
    scene3d.syncScene(state);
    scene3d.setSelection(state.selection);
    renderInspector(true);
    renderHierarchyList();
    updateSelectionQuickBar();
    updateAnalyticsUI();
  },
  onProbeSample(sample) {
    const pill = document.getElementById('probe-readout-pill');
    if (!pill) return;
    if (!sample.active) {
      pill.textContent = '바닥을 클릭해 측정 핀을 놓으세요';
      return;
    }
    pill.textContent = `위치 (${sample.x.toFixed(1)}, ${sample.z.toFixed(1)})m · ${sample.temp.toFixed(1)}°C · 풍속 ${sample.speed.toFixed(2)}m/s`;
  },
});

function setDrawWallMode(active) {
  state.drawWallActive = Boolean(active);
  const presetSelect = document.getElementById('select-draw-wall-preset');
  const presetId = presetSelect ? presetSelect.value : 'drywall-divider';
  scene3d.setDrawPartitionMode(state.drawWallActive ? presetId : null);

  const hudBtn = document.getElementById('btn-hud-draw-wall');
  const panelBtn = document.getElementById('btn-draw-partition-panel');
  const banner = document.getElementById('draw-mode-banner');
  const probeBtn = document.getElementById('btn-vis-probe');

  if (hudBtn) hudBtn.classList.toggle('active', state.drawWallActive);
  if (panelBtn) {
    panelBtn.textContent = state.drawWallActive
      ? '그리기 활성화됨 (해제)'
      : '바닥에 칸막이 그리기';
  }
  if (banner) banner.style.display = state.drawWallActive ? 'flex' : 'none';
  if (state.drawWallActive && probeBtn) {
    probeBtn.classList.remove('active');
    document.getElementById('probe-readout-pill').style.display = 'none';
  }
  updateEmptyAcCallout();
}

function updateEmptyAcCallout() {
  const box = document.getElementById('empty-ac-callout');
  if (!box) return;
  box.style.display = !state.drawWallActive && state.acs.length === 0 ? 'flex' : 'none';
}

function findEntity(sel) {
  if (!sel) return null;
  if (sel.type === 'ac') return state.acs.find((a) => a.id === sel.id) || null;
  if (sel.type === 'env') return state.envElements.find((e) => e.id === sel.id) || null;
  if (sel.type === 'partition') return state.partitions.find((p) => p.id === sel.id) || null;
  if (sel.type === 'obstacle') return state.obstacles.find((o) => o.id === sel.id) || null;
  return null;
}

/* ===================== 초기 UI 및 드롭다운 구성 ===================== */

function initStaticDropdownsAndCatalogs() {
  document.getElementById('select-insulation').innerHTML = INSULATION_LEVELS.map(
    (item) => `<option value="${item.id}">${item.label}</option>`
  ).join('');

  document.getElementById('select-roof-load').innerHTML = ROOF_LOAD_OPTIONS.map(
    (item) => `<option value="${item.id}">${item.label}</option>`
  ).join('');

  document.getElementById('select-ventilation').innerHTML = VENTILATION_OPTIONS.map(
    (item) => `<option value="${item.id}">${item.label}</option>`
  ).join('');

  document.getElementById('select-window-wall').innerHTML = WINDOW_WALL_OPTIONS.map(
    (item) => `<option value="${item.id}">${item.label}</option>`
  ).join('');

  document.getElementById('sidebar-ac-brand').innerHTML = AC_BRANDS.map(
    (b) => `<option value="${b.id}">${b.label}</option>`
  ).join('');

  document.getElementById('modal-brand-chips').innerHTML = AC_BRANDS.map(
    (b) =>
      `<button type="button" class="filter-chip ${b.id === 'all' ? 'active' : ''}" data-mbrand="${b.id}">${b.label}</button>`
  ).join('');

  document.getElementById('pyeong-preset-chips').innerHTML = ROOM_PYEONG_PRESETS.map(
    (p) =>
      `<button type="button" class="preset-chip" data-pyeong="${p.pyeong}" data-pw="${p.width}" data-pd="${p.depth}">${p.label}</button>`
  ).join('');

  document.getElementById('ceiling-preset-chips').innerHTML = CEILING_HEIGHT_PRESETS.map(
    (p) =>
      `<button type="button" class="preset-chip" data-ceil-h="${p.height}">${p.label}</button>`
  ).join('');

  const tplGrid = document.getElementById('template-grid');
  tplGrid.innerHTML = Object.entries(ROOM_TEMPLATES)
    .map(
      ([key, tpl]) => `
      <button type="button" class="template-btn" data-template="${key}">
        ${tpl.label}
      </button>`
    )
    .join('');

  tplGrid.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-template]');
    if (!btn) return;
    loadTemplate(btn.dataset.template);
  });

  renderAcCatalog();
  renderEnvElementCatalog();
  renderPartitionCatalog();
  renderObstacleCatalog();
}

function loadTemplate(key) {
  if (!isBooting && state.room) {
    pushUndoSnapshot();
  }
  const tpl = ROOM_TEMPLATES[key] || ROOM_TEMPLATES['apt-living-kitchen'];
  state.templateKey = key;
  state.room = {
    humidity: 60,
    roofLoad: 'mid',
    ventilation: 'normal',
    ...structuredClone(tpl.room),
  };
  state.acs = structuredClone(tpl.acs || []);
  state.envElements = structuredClone(tpl.envElements || []);
  state.partitions = structuredClone(tpl.partitions || []);
  state.obstacles = structuredClone(tpl.obstacles || []);
  state.selection = state.acs.length > 0 ? { type: 'ac', id: state.acs[0].id } : null;

  setDrawWallMode(false);

  document.querySelectorAll('.template-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.template === key);
  });

  syncRoomFormFromState();
  solver.configureRoom(state.room);
  solver.voxelizeScene(state.partitions, state.obstacles, state.envElements);

  scene3d.syncScene(state);
  scene3d.setSelection(state.selection);
  scene3d.setCameraPreset('3d');

  renderInspector(true);
  renderHierarchyList();
  updateSelectionQuickBar();
  updateEmptyAcCallout();
  updateAnalyticsUI();
}

function syncRoomFormFromState() {
  const r = state.room;
  document.getElementById('select-room-shape').value = r.shape;
  document.getElementById('range-room-width').value = r.width;
  document.getElementById('input-room-width').value = r.width;
  document.getElementById('range-room-depth').value = r.depth;
  document.getElementById('input-room-depth').value = r.depth;
  document.getElementById('range-room-height').value = r.height;
  document.getElementById('input-room-height').value = r.height;

  document.getElementById('input-cut-width').value = r.cutWidth || 2.0;
  document.getElementById('input-cut-depth').value = r.cutDepth || 1.8;
  document.getElementById('lshape-cut-fields').style.display =
    r.shape === 'l-shape' ? 'block' : 'none';

  document.getElementById('input-initial-temp').value = r.initialTemp;
  document.getElementById('input-outdoor-temp').value = r.outdoorTemp;

  const hum = r.humidity ?? 60;
  document.getElementById('range-room-humidity').value = hum;
  document.getElementById('input-room-humidity').value = hum;
  document.getElementById('label-humidity-val').textContent = `${hum}%`;

  document.getElementById('select-roof-load').value = r.roofLoad || 'mid';
  document.getElementById('select-insulation').value = r.insulation || 'normal';
  document.getElementById('select-ventilation').value = r.ventilation || 'normal';
  document.getElementById('select-window-wall').value = r.windowWall || 'none';

  const sliceYInput = document.getElementById('range-slice-y');
  sliceYInput.max = Math.max(0.5, r.height - 0.1).toFixed(2);
  if (Number(sliceYInput.value) > r.height - 0.1) {
    sliceYInput.value = (r.height * 0.45).toFixed(2);
    scene3d.setVisOptions({ sliceYHeight: Number(sliceYInput.value) });
    document.getElementById('val-slice-y').textContent = `${Number(sliceYInput.value).toFixed(2)} m`;
  }

  updateRoomHeaderLabels();
}

function updateRoomHeaderLabels() {
  const r = state.room;
  const areaM2 = computeRoomFloorArea(r);
  const pyeong = areaM2 / 3.3058;

  document.getElementById('label-width-py').textContent = `${r.width.toFixed(1)} m`;
  document.getElementById('label-depth-py').textContent = `${r.depth.toFixed(1)} m`;
  document.getElementById('label-height-val').textContent = `${r.height.toFixed(2)} m`;

  document.getElementById('room-summary-badge').textContent = `${r.width.toFixed(1)} × ${r.depth.toFixed(1)} × H ${r.height.toFixed(2)}m · ${pyeong.toFixed(1)}평`;

  const panelHint = document.getElementById('panel-room-area-hint');
  if (panelHint) {
    panelHint.textContent = `${pyeong.toFixed(1)}평 · ${areaM2.toFixed(1)}m²`;
  }

  document.querySelectorAll('#pyeong-preset-chips .preset-chip').forEach((chip) => {
    const targetPy = Number(chip.dataset.pyeong);
    chip.classList.toggle('active', r.shape === 'rect' && Math.abs(pyeong - targetPy) < 1.1);
  });

  document.querySelectorAll('#ceiling-preset-chips .preset-chip').forEach((chip) => {
    const targetH = Number(chip.dataset.ceilH);
    chip.classList.toggle('active', Math.abs(r.height - targetH) < 0.04);
  });
}

/* ===================== 상용 에어컨 카탈로그 & 검색 모달 ===================== */

function matchesAcQuery(ac, query) {
  if (!query) return true;
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = `${ac.sku || ''} ${ac.modelId} ${ac.brand} ${ac.series || ''} ${ac.name} ${ac.categoryLabel} ${ac.recommendedPyeong}평`.toLowerCase();
  return hay.includes(q);
}

function renderAcCatalog() {
  const listEl = document.getElementById('ac-catalog-list');
  const items = AC_CATALOG.filter((m) => {
    if (state.acFilter !== 'all' && m.category !== state.acFilter) return false;
    if (state.acBrand !== 'all' && m.brand !== state.acBrand) return false;
    return matchesAcQuery(m, state.acSearch);
  });

  if (items.length === 0) {
    listEl.innerHTML = `<div class="empty-inspector">검색 조건에 맞는 상용 모델이 없습니다. 필터를 초기화하거나 '+ 직접등록'을 이용해 보세요.</div>`;
    return;
  }

  listEl.innerHTML = items
    .map(
      (ac) => `
      <article class="catalog-item">
        <div class="catalog-top">
          <div>
            <div class="catalog-brand-row">
              <span class="catalog-brand">${ac.brand}</span>
              <span class="sku-code">${ac.sku || ac.modelId}</span>
            </div>
            <h3 class="catalog-name">${ac.name}</h3>
          </div>
          <span class="tag-badge">${ac.recommendedPyeong}평형</span>
        </div>
        <div class="spec-meta">
          <span>정격 ${ac.coolingWatts.toLocaleString()}W</span>
          <span>풍량 ${ac.airflowCMM}CMM</span>
          <span>${ac.powerKW}kW</span>
          <span>${Math.round(ac.dimensions.w * 1000)}×${Math.round(ac.dimensions.h * 1000)}×${Math.round(ac.dimensions.d * 1000)}mm</span>
        </div>
        <p class="catalog-desc">${ac.description}</p>
        <div class="catalog-action-row">
          <span class="tag-badge">${ac.categoryLabel} · ${ac.energyGrade || '인버터'}</span>
          <button type="button" class="btn btn-primary btn-sm" data-add-ac="${ac.modelId}">
            + 모델 배치
          </button>
        </div>
      </article>`
    )
    .join('');
}

function openCommercialAcModal(replaceAcId = null) {
  state.modalReplaceAcId = replaceAcId;
  const modal = document.getElementById('commercial-ac-modal');
  const heading = document.getElementById('modal-ac-heading');
  const subtitle = document.getElementById('modal-ac-subtitle');

  const metrics = solver.computeMetrics(state.acs, state.obstacles, state.envElements);
  const recW = metrics.recommendedWatts || 5000;

  if (replaceAcId) {
    const cur = state.acs.find((a) => a.id === replaceAcId);
    const curSpec = cur ? getAcSpec(cur.modelId) : null;
    heading.textContent = `상용 에어컨 모델 교체 (${curSpec ? curSpec.sku : ''})`;
    subtitle.textContent = `선택한 위치의 에어컨을 다른 상용 실모델로 즉시 교체합니다 · 현재 공간 권장 냉방부하 약 ${recW.toLocaleString()}W`;
  } else {
    heading.textContent = `시판 상용 에어컨 실모델 선택기 (총 ${AC_CATALOG.length}종)`;
    subtitle.textContent = `현재 공간 권장 냉방부하 약 ${recW.toLocaleString()}W · 제조사·품번·평형별 스펙 비교 후 공간에 배치하세요`;
  }

  renderModalAcGrid();
  modal.hidden = false;
  setTimeout(() => document.getElementById('modal-ac-search')?.focus(), 40);
}

function closeCommercialAcModal() {
  document.getElementById('commercial-ac-modal').hidden = true;
  state.modalReplaceAcId = null;
}

function renderModalAcGrid() {
  const grid = document.getElementById('modal-ac-grid');
  const metrics = solver.computeMetrics(state.acs, state.obstacles, state.envElements);
  const recW = metrics.recommendedWatts || 5000;

  const filtered = AC_CATALOG.filter((ac) => {
    if (state.modalBrand !== 'all' && ac.brand !== state.modalBrand) return false;
    if (state.modalType !== 'all' && ac.category !== state.modalType) return false;
    const py = ac.recommendedPyeong;
    if (state.modalSize === 'recommend') {
      if (ac.coolingWatts < recW * 0.72 || ac.coolingWatts > recW * 1.48) return false;
    } else if (state.modalSize === 'small' && py >= 10) return false;
    else if (state.modalSize === 'medium' && (py < 10 || py >= 20)) return false;
    else if (state.modalSize === 'large' && (py < 20 || py >= 30)) return false;
    else if (state.modalSize === 'xlarge' && py < 30) return false;

    return matchesAcQuery(ac, state.modalSearch);
  });

  if (filtered.length === 0) {
    grid.innerHTML = `<div class="empty-inspector" style="grid-column: 1 / -1;">조건에 일치하는 상용 에어컨 모델이 없습니다. 검색어나 필터 범위를 넓혀 보세요.</div>`;
    return;
  }

  const isReplace = Boolean(state.modalReplaceAcId);

  grid.innerHTML = filtered
    .map((ac) => {
      const isRec = ac.coolingWatts >= recW * 0.8 && ac.coolingWatts <= recW * 1.38;
      const dimMm = `${Math.round(ac.dimensions.w * 1000)}×${Math.round(ac.dimensions.h * 1000)}×${Math.round(ac.dimensions.d * 1000)}`;
      return `
        <article class="modal-ac-card">
          <div>
            <div class="catalog-top">
              <div>
                <div class="catalog-brand-row">
                  <span class="catalog-brand">${ac.brand}</span>
                  <span class="sku-code">${ac.sku || ac.modelId}</span>
                  <span class="tag-badge">${ac.categoryLabel}</span>
                </div>
                <h3 class="catalog-name">${ac.name}</h3>
              </div>
              <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 3px;">
                <span class="tag-badge">${ac.recommendedPyeong}평 (${ac.recommendedAreaM2}m²)</span>
                ${isRec ? `<span class="tag-badge recommend">현재 방 추천</span>` : ''}
              </div>
            </div>

            <div class="modal-spec-strip">
              <div><span>정격/최대 냉방</span>${ac.coolingWatts.toLocaleString()}W</div>
              <div><span>최대 풍량</span>${ac.airflowCMM} CMM</div>
              <div><span>소비전력/등급</span>${ac.powerKW}kW · ${ac.energyGrade || '-'}</div>
              <div><span>실측 크기(mm)</span>${dimMm}</div>
            </div>
            <p class="catalog-desc">${ac.description}</p>
          </div>

          <div class="catalog-action-row" style="justify-content: flex-end;">
            <button type="button" class="btn btn-primary btn-sm" data-modal-pick="${ac.modelId}">
              ${isReplace ? '이 상용 모델로 교체' : '+ 이 모델 공간에 배치'}
            </button>
          </div>
        </article>`;
    })
    .join('');
}

function swapPlacedAcModel(acId, newModelId) {
  const ac = state.acs.find((a) => a.id === acId);
  if (!ac) return;
  pushUndoSnapshot();
  const prevSpec = getAcSpec(ac.modelId);
  const nextSpec = getAcSpec(newModelId);
  const r = state.room;

  ac.modelId = nextSpec.modelId;
  ac.coolingWatts = nextSpec.coolingWatts;
  ac.airflowCMM = nextSpec.airflowCMM;
  ac.powerKW = nextSpec.powerKW;
  ac.vanePitch = nextSpec.defaultVanePitch;

  if (nextSpec.jetMode === 'ceiling-4way' || nextSpec.jetMode === 'ceiling-2way' || nextSpec.jetMode === 'ceiling-360') {
    ac.swingYaw = false;
  }

  // 설치 방식이 바뀐 경우(예: 스탠드 -> 천장형 또는 벽걸이) 높이를 자연스럽게 자동 보정
  if (prevSpec.mountType !== nextSpec.mountType) {
    if (nextSpec.mountType === 'ceiling') {
      ac.y = Number((r.height - nextSpec.dimensions.h).toFixed(2));
    } else if (nextSpec.mountType === 'ceiling-suspended') {
      ac.y = Number(Math.max(1.5, r.height - nextSpec.dimensions.h - 0.65).toFixed(2));
    } else if (nextSpec.mountType === 'floor') {
      ac.y = 0;
    } else if (nextSpec.mountType === 'window') {
      ac.y = clamp(0.95, 0.2, r.height - nextSpec.dimensions.h - 0.05);
    } else {
      ac.y = clamp(2.05, 0.3, r.height - nextSpec.dimensions.h - 0.08);
    }
  } else if (nextSpec.mountType === 'ceiling') {
    ac.y = Number(clamp(ac.y, 0.5, r.height - nextSpec.dimensions.h).toFixed(2));
  }

  scene3d.syncScene(state);
  scene3d.setSelection(state.selection);
  renderInspector(true);
  renderHierarchyList();
  updateSelectionQuickBar();
  updateAnalyticsUI();
}

/* ===================== 환경 요소 · 칸막이 · 장애물 카탈로그 ===================== */

function renderEnvElementCatalog() {
  const listEl = document.getElementById('env-element-catalog-list');
  listEl.innerHTML = ENV_ELEMENT_CATALOG.map(
    (env) => `
      <article class="catalog-item">
        <div class="catalog-top">
          <div>
            <div class="catalog-brand">${env.categoryLabel}</div>
            <h3 class="catalog-name">${env.name}</h3>
          </div>
          ${
            env.heatWatts > 0
              ? `<span class="tag-badge heat">+${env.heatWatts}W</span>`
              : `<span class="tag-badge">${env.w}×${env.h}m</span>`
          }
        </div>
        <p class="catalog-desc">${env.description}</p>
        <div class="catalog-action-row" style="justify-content: flex-end;">
          <button type="button" class="btn btn-sm" data-add-env="${env.envKind}">
            + 환경 요소 배치
          </button>
        </div>
      </article>`
  ).join('');
}

function renderPartitionCatalog() {
  const listEl = document.getElementById('partition-preset-list');
  listEl.innerHTML = PARTITION_PRESETS.map(
    (p) => `
      <article class="catalog-item">
        <div class="catalog-top">
          <div>
            <div class="catalog-brand">${p.materialLabel}</div>
            <h3 class="catalog-name">${p.name}</h3>
          </div>
          <span class="tag-badge">투과 ${Math.round(p.permeability * 100)}%</span>
        </div>
        <div class="spec-meta">
          <span>길이 ${p.w}m</span>
          <span>높이 ${p.h}m</span>
          <span>두께 ${(p.t * 100).toFixed(0)}cm</span>
        </div>
        <p class="catalog-desc">${p.description}</p>
        <div class="catalog-action-row" style="justify-content: flex-end;">
          <button type="button" class="btn btn-sm" data-add-partition="${p.presetId}">
            + 칸막이 추가
          </button>
        </div>
      </article>`
  ).join('');
}

function renderObstacleCatalog() {
  const listEl = document.getElementById('obstacle-catalog-list');
  listEl.innerHTML = OBSTACLE_CATALOG.map(
    (o) => `
      <article class="catalog-item">
        <div class="catalog-top">
          <div>
            <div class="catalog-brand">${o.categoryLabel}</div>
            <h3 class="catalog-name">${o.name}</h3>
          </div>
          ${
            o.heatWatts > 0
              ? `<span class="tag-badge heat">발열 ${o.heatWatts}W</span>`
              : `<span class="tag-badge">${o.w}×${o.d}×${o.h}m</span>`
          }
        </div>
        <p class="catalog-desc">${o.description}</p>
        <div class="catalog-action-row" style="justify-content: flex-end;">
          <button type="button" class="btn btn-sm" data-add-obstacle="${o.kind}">
            + 장애물 추가
          </button>
        </div>
      </article>`
  ).join('');
}

function addAirConditioner(modelId, customPos = null, recordUndo = true) {
  if (recordUndo) pushUndoSnapshot();
  const spec = getAcSpec(modelId);
  const r = state.room;
  const idxOffset = (state.acs.length % 4) * 0.85;

  let x = r.width * 0.5;
  let y = spec.defaultElevation ?? 0;
  let z = r.depth * 0.5;
  let rotation = 0;

  if (spec.mountType === 'wall' || spec.mountType === 'window') {
    const maxBackX =
      r.shape === 'l-shape' ? Math.max(1.2, r.width - r.cutWidth - 0.6) : r.width - 0.6;
    x = clamp(1.2 + idxOffset, 0.55, maxBackX);
    z = Number((spec.dimensions.d * 0.5 + 0.03).toFixed(2));
    y = clamp(
      spec.mountType === 'window' ? 0.95 : Math.min(2.15, r.height - spec.dimensions.h - 0.12),
      0.2,
      r.height - spec.dimensions.h - 0.04
    );
    rotation = 0;
  } else if (spec.mountType === 'floor') {
    x = clamp(0.65 + idxOffset, 0.45, r.width - 0.5);
    z = clamp(r.depth - 0.65, 0.45, r.depth - 0.45);
    y = 0;
    rotation = Math.round((Math.atan2(r.width * 0.5 - x, r.depth * 0.45 - z) * 180) / Math.PI);
  } else if (spec.mountType === 'ceiling' || spec.mountType === 'ceiling-suspended') {
    x = clamp(r.width * 0.48 + ((state.acs.length % 3) - 1) * 1.0, 0.8, r.width - 0.8);
    z = clamp(r.depth * 0.52, 0.8, r.depth - 0.8);
    if (isPointOutsideRoom(r, x, z)) {
      z = clamp(r.depth * 0.72, 0.8, r.depth - 0.8);
    }
    const drop = spec.mountType === 'ceiling-suspended' ? Math.min(0.65, r.height * 0.2) : 0;
    y = Number(Math.max(1.2, r.height - spec.dimensions.h - drop).toFixed(2));
    rotation = 0;
  }

  if (customPos) {
    if (customPos.x !== undefined) x = customPos.x;
    if (customPos.y !== undefined) y = customPos.y;
    if (customPos.z !== undefined) z = customPos.z;
    if (customPos.rotation !== undefined) rotation = customPos.rotation;
  }

  const newAc = {
    id: uid('ac'),
    modelId: spec.modelId,
    x: Number(x.toFixed(2)),
    y: Number(y.toFixed(2)),
    z: Number(z.toFixed(2)),
    rotation,
    enabled: true,
    targetTemp: 23.0,
    fanMode: 'high',
    vanePitch: spec.defaultVanePitch,
    swingYaw:
      spec.jetMode !== 'ceiling-4way' &&
      spec.jetMode !== 'ceiling-2way' &&
      spec.jetMode !== 'ceiling-360',
    swingPitch: false,
    coolingWatts: spec.coolingWatts,
    airflowCMM: spec.airflowCMM,
    powerKW: spec.powerKW,
  };

  state.acs.push(newAc);
  state.selection = { type: 'ac', id: newAc.id };
  scene3d.syncScene(state);
  scene3d.setSelection(state.selection);
  renderInspector(true);
  renderHierarchyList();
  updateSelectionQuickBar();
  updateEmptyAcCallout();
  updateAnalyticsUI();
  closeMobileSheets();
  return newAc;
}

/**
 * 현재 방 크기·천장 높이·열부하·더운 사각지대를 분석해 최적의 시판 상용 에어컨을 원클릭 배치
 */
function autoRecommendAndPlaceAc(recordUndo = true) {
  if (recordUndo) pushUndoSnapshot();
  const r = state.room;
  const areaM2 = computeRoomFloorArea(r);
  const m = solver.computeMetrics(state.acs, state.obstacles, state.envElements);

  // 꺼져 있는 기존 에어컨이 있다면 먼저 켜주기
  if (state.acs.length > 0 && state.acs.every((a) => !a.enabled)) {
    state.acs.forEach((a) => {
      a.enabled = true;
    });
  }

  const activeWatts = state.acs
    .filter((a) => a.enabled)
    .reduce((s, a) => s + (Number(a.coolingWatts) || getAcSpec(a.modelId).coolingWatts), 0);
  const deficitW = Math.max(0, (m.recommendedWatts || 4500) - activeWatts);

  // 1) 이미 메인 에어컨이 있는데 사각지대 또는 소폭 용량 보강이 필요한 경우 -> 가장 더운 구역 근처 벽에 보조 벽걸이 배치
  if (state.acs.length > 0 && deficitW < 3400) {
    const targetZone = m.hottestZone || { x: r.width * 0.72, z: r.depth * 0.35 };
    const needSubW = clamp(deficitW || 2400, 2200, 4400);
    const wallCandidates = AC_CATALOG.filter((c) => c.mountType === 'wall' && !c.isCustom);
    wallCandidates.sort(
      (a, b) => Math.abs(a.coolingWatts - needSubW) - Math.abs(b.coolingWatts - needSubW)
    );
    const chosen = wallCandidates[0] || AC_CATALOG[0];
    const off = Number((chosen.dimensions.d * 0.5 + 0.03).toFixed(2));

    // 더운 구역에서 가장 가까운 외벽 선택
    const dists = [
      { side: 'north', d: targetZone.z, x: clamp(targetZone.x, 0.7, r.width - 0.7), z: off, rot: 0 },
      { side: 'south', d: r.depth - targetZone.z, x: clamp(targetZone.x, 0.7, r.width - 0.7), z: r.depth - off, rot: 180 },
      { side: 'west', d: targetZone.x, x: off, z: clamp(targetZone.z, 0.7, r.depth - 0.7), rot: 90 },
      { side: 'east', d: r.width - targetZone.x, x: r.width - off, z: clamp(targetZone.z, 0.7, r.depth - 0.7), rot: -90 },
    ].filter((cand) => !isPointOutsideRoom(r, cand.x, cand.z));

    dists.sort((a, b) => a.d - b.d);
    const wallSpot = dists[0] || { x: r.width * 0.5, z: off, rot: 0 };
    return addAirConditioner(
      chosen.modelId,
      { x: wallSpot.x, z: wallSpot.z, rotation: wallSpot.rot },
      false
    );
  }

  // 2) 빈 방이거나 주력 냉방기가 필요한 경우 -> 공간 층고·평형에 맞는 대표 상용 모델 선택
  const targetW = Math.max(2200, deficitW || m.recommendedWatts || 5000);
  let preferredPredicate;
  if (r.height >= 3.8) {
    preferredPredicate = (c) =>
      c.mountType === 'ceiling-suspended' ||
      c.jetMode === 'ceiling-4way' ||
      c.jetMode === 'ceiling-360';
  } else if (areaM2 >= 56) {
    preferredPredicate = (c) =>
      c.jetMode === 'ceiling-4way' || c.jetMode === 'ceiling-360' || c.category === 'stand';
  } else if (areaM2 >= 28) {
    preferredPredicate = (c) => c.category === 'stand';
  } else {
    preferredPredicate = (c) => c.mountType === 'wall';
  }

  let pool = AC_CATALOG.filter((c) => !c.isCustom && preferredPredicate(c));
  if (pool.length === 0) pool = AC_CATALOG;

  // 권장 용량보다 약간 여유 있는(1.05배 근처) 실모델 우선 추천
  const idealW = targetW * 1.06;
  pool.sort((a, b) => Math.abs(a.coolingWatts - idealW) - Math.abs(b.coolingWatts - idealW));
  const best = pool[0];

  let customPos = null;
  if (best.mountType === 'floor') {
    const px = 0.65;
    const pz = clamp(r.depth - 0.65, 0.5, r.depth - 0.45);
    const aimX = r.width * 0.55;
    const aimZ = r.depth * 0.38;
    const rot = Math.round((Math.atan2(aimX - px, aimZ - pz) * 180) / Math.PI);
    customPos = { x: px, z: pz, y: 0, rotation: rot };
  } else if (best.mountType === 'wall') {
    const maxBackX =
      r.shape === 'l-shape' ? Math.max(1.2, r.width - r.cutWidth - 0.6) : r.width - 0.6;
    customPos = {
      x: clamp(r.width * 0.48, 0.6, maxBackX),
      z: Number((best.dimensions.d * 0.5 + 0.03).toFixed(2)),
      rotation: 0,
    };
  }

  return addAirConditioner(best.modelId, customPos, false);
}

/**
 * 기다리지 않고 10분(600초) 동안 냉방된 결과를 즉시 시뮬레이션 및 화면 갱신
 */
function runFastForward10Min() {
  if (state.acs.length === 0) {
    autoRecommendAndPlaceAc(true);
  } else if (state.acs.every((a) => !a.enabled)) {
    state.acs.forEach((a) => {
      a.enabled = true;
    });
    scene3d.syncScene(state);
    renderInspector(true);
    renderHierarchyList();
    updateSelectionQuickBar();
  }

  solver.fastForward(600, state.acs, state.partitions, state.obstacles, state.envElements);
  scene3d.applyVisOptions();
  scene3d._updateOccupantBadges();
  scene3d._updateProbeReading();
  updateAnalyticsUI();
}

function addEnvElement(envKind) {
  pushUndoSnapshot();
  const spec =
    ENV_ELEMENT_CATALOG.find((e) => e.envKind === envKind) || ENV_ELEMENT_CATALOG[0];
  const r = state.room;
  const countSame = state.envElements.filter((e) => e.envKind === envKind).length + 1;
  const stagger = ((state.envElements.length % 4) - 1.5) * 0.55;

  let x = clamp(r.width * 0.5 + stagger, 0.6, r.width - 0.6);
  let z = clamp(r.depth * 0.5 + stagger * 0.4, 0.6, r.depth - 0.6);
  let y = spec.y || 0;
  let rotation = 0;

  if (spec.mount === 'wall') {
    x = clamp(r.width * 0.45 + stagger, 0.8, r.width - 0.8);
    z = Number((r.depth - 0.08).toFixed(2));
    rotation = 180;
    y = spec.envKind === 'open-door' ? 0 : clamp(0.85, 0.2, Math.max(0.3, r.height - spec.h - 0.15));
  } else if (spec.mount === 'ceiling') {
    y = Number(Math.max(0.5, r.height - spec.h).toFixed(2));
  }

  if (isPointOutsideRoom(r, x, z)) {
    x = clamp(r.width * 0.35, 0.6, r.width - 0.6);
    z = clamp(r.depth * 0.72, 0.6, r.depth - 0.6);
  }

  const newEnv = {
    id: uid('env'),
    envKind: spec.envKind,
    name: countSame > 1 ? `${spec.name.split(' (')[0]} ${countSame}` : spec.name.split(' (')[0],
    mount: spec.mount,
    w: spec.w,
    d: spec.d,
    h: Number(Math.min(spec.h, r.height * 0.75).toFixed(2)),
    x: Number(x.toFixed(2)),
    y: Number(y.toFixed(2)),
    z: Number(z.toFixed(2)),
    rotation,
    heatWatts: spec.heatWatts,
    airflowSpeed: spec.airflowSpeed,
    color: spec.color,
  };

  state.envElements.push(newEnv);
  state.selection = { type: 'env', id: newEnv.id };
  solver.markGeometryDirty();
  scene3d.syncScene(state);
  scene3d.setSelection(state.selection);
  renderInspector(true);
  renderHierarchyList();
  updateSelectionQuickBar();
  updateAnalyticsUI();
  closeMobileSheets();
}

function addPartition(presetId) {
  pushUndoSnapshot();
  const preset =
    PARTITION_PRESETS.find((p) => p.presetId === presetId) || PARTITION_PRESETS[0];
  const r = state.room;
  const stagger = ((state.partitions.length % 5) - 2) * 0.35;

  let x = clamp(r.width * 0.5 + stagger, 0.6, r.width - 0.6);
  let z = clamp(r.depth * 0.55 + stagger * 0.5, 0.6, r.depth - 0.6);
  if (isPointOutsideRoom(r, x, z)) {
    z = clamp(r.depth * 0.72, 0.6, r.depth - 0.6);
  }

  const h =
    presetId === 'drywall-full'
      ? r.height
      : Math.min(preset.h, r.height - (preset.y || 0));

  const newPart = {
    id: uid('part'),
    presetId: preset.presetId,
    name: `${preset.name} ${state.partitions.length + 1}`,
    material: preset.material,
    w: preset.w,
    h: Number(h.toFixed(2)),
    t: preset.t,
    x: Number(x.toFixed(2)),
    y: preset.y,
    z: Number(z.toFixed(2)),
    rotation: 0,
    permeability: preset.permeability,
    color: preset.color,
  };

  state.partitions.push(newPart);
  state.selection = { type: 'partition', id: newPart.id };
  solver.markGeometryDirty();
  scene3d.syncScene(state);
  scene3d.setSelection(state.selection);
  renderInspector(true);
  renderHierarchyList();
  updateSelectionQuickBar();
  closeMobileSheets();
}

function addObstacle(kind) {
  pushUndoSnapshot();
  const spec = OBSTACLE_CATALOG.find((o) => o.kind === kind) || OBSTACLE_CATALOG[0];
  const r = state.room;
  const stagger = ((state.obstacles.length % 5) - 2) * 0.45;

  let x = clamp(r.width * 0.48 + stagger, 0.5, r.width - 0.5);
  let z = clamp(r.depth * 0.58 - stagger * 0.4, 0.5, r.depth - 0.5);
  if (isPointOutsideRoom(r, x, z)) {
    x = clamp(r.width * 0.3, 0.5, r.width - 0.5);
    z = clamp(r.depth * 0.7, 0.5, r.depth - 0.5);
  }

  const countSame = state.obstacles.filter((o) => o.kind === kind).length + 1;
  const newObs = {
    id: uid('obs'),
    kind: spec.kind,
    name: countSame > 1 ? `${spec.name} ${countSame}` : spec.name,
    w: spec.w,
    d: spec.d,
    h: kind === 'pillar' ? r.height : Math.min(spec.h, r.height),
    x: Number(x.toFixed(2)),
    y: spec.y,
    z: Number(z.toFixed(2)),
    rotation: 0,
    heatWatts: spec.heatWatts,
    color: spec.color,
  };

  state.obstacles.push(newObs);
  state.selection = { type: 'obstacle', id: newObs.id };
  solver.markGeometryDirty();
  scene3d.syncScene(state);
  scene3d.setSelection(state.selection);
  renderInspector(true);
  renderHierarchyList();
  updateSelectionQuickBar();
  closeMobileSheets();
}

/* ===================== 플로팅 미니 리모컨 & 배치 목록 ===================== */

function updateSelectionQuickBar() {
  const bar = document.getElementById('selection-quick-bar');
  const titleEl = document.getElementById('quick-sel-title');
  const acControls = document.getElementById('quick-ac-controls');
  const powerBtn = document.getElementById('quick-btn-power');
  const tempVal = document.getElementById('quick-temp-val');
  const fanBtn = document.getElementById('quick-btn-fan');
  const sel = state.selection;
  const entity = findEntity(sel);

  if (!sel || !entity) {
    bar.style.display = 'none';
    return;
  }

  bar.style.display = 'flex';
  if (sel.type === 'ac') {
    const spec = getAcSpec(entity.modelId);
    titleEl.textContent = `${spec.shortName}`;
    acControls.style.display = 'inline-flex';
    powerBtn.textContent = entity.enabled ? 'ON' : 'OFF';
    powerBtn.className = entity.enabled ? 'btn btn-primary btn-sm' : 'btn btn-danger btn-sm';
    tempVal.textContent = `${Number(entity.targetTemp).toFixed(1)}°`;
    fanBtn.textContent = `${FAN_SHORT_LABELS[entity.fanMode] || '강풍'}`;
  } else {
    titleEl.textContent = entity.name || '선택됨';
    acControls.style.display = 'none';
  }
}

function renderHierarchyList() {
  const container = document.getElementById('scene-hierarchy-list');
  const rows = [];

  for (const ac of state.acs) {
    const spec = getAcSpec(ac.modelId);
    const isSel = state.selection?.type === 'ac' && state.selection?.id === ac.id;
    rows.push(`
      <div class="hierarchy-row ${isSel ? 'selected' : ''}" data-sel-type="ac" data-sel-id="${ac.id}">
        <div class="hierarchy-info">
          <span class="hierarchy-title">[${spec.brand}] ${spec.shortName} · ${spec.sku || spec.modelId}</span>
          <span class="hierarchy-sub">(${ac.x.toFixed(1)}, ${ac.z.toFixed(1)}) · 높이 ${Number(ac.y).toFixed(2)}m · ${ac.enabled ? `${ac.targetTemp}°C` : '꺼짐'}</span>
        </div>
        <span class="tag-badge">${ac.enabled ? '가동중' : 'OFF'}</span>
      </div>
    `);
  }

  for (const env of state.envElements) {
    const isSel = state.selection?.type === 'env' && state.selection?.id === env.id;
    const isCeil = env.envKind === 'ceiling-drop' || env.envKind === 'ceiling-beam';
    rows.push(`
      <div class="hierarchy-row ${isSel ? 'selected' : ''}" data-sel-type="env" data-sel-id="${env.id}">
        <div class="hierarchy-info">
          <span class="hierarchy-title">[${isCeil ? '천장구조' : '환경'}] ${env.name}</span>
          <span class="hierarchy-sub">${env.w}×${env.h}m · (${env.x.toFixed(1)}, ${env.z.toFixed(1)})m</span>
        </div>
        ${
          env.heatWatts > 0
            ? `<span class="tag-badge heat">+${env.heatWatts}W</span>`
            : `<span class="tag-badge">단차</span>`
        }
      </div>
    `);
  }

  for (const p of state.partitions) {
    const isSel = state.selection?.type === 'partition' && state.selection?.id === p.id;
    rows.push(`
      <div class="hierarchy-row ${isSel ? 'selected' : ''}" data-sel-type="partition" data-sel-id="${p.id}">
        <div class="hierarchy-info">
          <span class="hierarchy-title">[칸막이] ${p.name}</span>
          <span class="hierarchy-sub">길이 ${p.w}m × 높이 ${p.h}m · ${p.rotation}°</span>
        </div>
        <span class="tag-badge">${p.material === 'louver' ? '루버' : p.material === 'glass' ? '유리' : '가벽'}</span>
      </div>
    `);
  }

  for (const o of state.obstacles) {
    const isSel = state.selection?.type === 'obstacle' && state.selection?.id === o.id;
    rows.push(`
      <div class="hierarchy-row ${isSel ? 'selected' : ''}" data-sel-type="obstacle" data-sel-id="${o.id}">
        <div class="hierarchy-info">
          <span class="hierarchy-title">[장애물] ${o.name}</span>
          <span class="hierarchy-sub">${o.w}×${o.d}×${o.h}m · (${o.x.toFixed(1)}, ${o.z.toFixed(1)})m</span>
        </div>
        ${o.heatWatts > 0 ? `<span class="tag-badge heat">${o.heatWatts}W</span>` : ''}
      </div>
    `);
  }

  if (rows.length === 0) {
    container.innerHTML = `<div class="empty-inspector">배치된 요소가 없습니다. 상단 '자동 추천' 또는 '+ 에어컨 선택'을 눌러 시작해 보세요.</div>`;
  } else {
    container.innerHTML = rows.join('');
  }
}

/* ===================== 우측 선택 객체 정밀 인스펙터 ===================== */

function buildGroupedCommercialModelOptions(selectedModelId) {
  const currentSpec = getAcSpec(selectedModelId);
  const groups = new Map();
  for (const ac of AC_CATALOG) {
    if (!groups.has(ac.brand)) groups.set(ac.brand, []);
    groups.get(ac.brand).push(ac);
  }
  let html = '';
  for (const [brand, list] of groups.entries()) {
    html += `<optgroup label="${brand}">`;
    for (const m of list) {
      const sel = m.modelId === currentSpec.modelId ? 'selected' : '';
      html += `<option value="${m.modelId}" ${sel}>[${m.sku || m.modelId}] ${m.name} (${m.coolingWatts.toLocaleString()}W)</option>`;
    }
    html += `</optgroup>`;
  }
  return html;
}

function syncInspectorCoordsInPlace(entity) {
  const ix = document.getElementById('insp-x');
  const iz = document.getElementById('insp-z');
  const iy = document.getElementById('insp-y');
  const irot = document.getElementById('insp-rotation');
  const irotRange = document.getElementById('insp-rotation-range');
  const ipitch = document.getElementById('insp-ac-pitch');
  const ipitchLbl = document.getElementById('insp-pitch-label');
  if (ix && document.activeElement !== ix) ix.value = entity.x;
  if (iz && document.activeElement !== iz) iz.value = entity.z;
  if (iy && document.activeElement !== iy) iy.value = entity.y;
  if (irot && document.activeElement !== irot) irot.value = entity.rotation;
  if (irotRange && document.activeElement !== irotRange) irotRange.value = entity.rotation;
  if (ipitch && entity.vanePitch !== undefined && document.activeElement !== ipitch) {
    ipitch.value = entity.vanePitch;
  }
  if (ipitchLbl && entity.vanePitch !== undefined) {
    ipitchLbl.textContent = `${entity.vanePitch}°`;
  }
}

function renderInspector(forceRebuild = false) {
  const box = document.getElementById('inspector-container');
  const sel = state.selection;
  const entity = findEntity(sel);

  if (!sel || !entity) {
    renderedInspectorKey = '';
    box.innerHTML = `
      <div class="empty-inspector">
        3D 화면에서 에어컨, 환경 요소, 칸막이, 장애물을 클릭하면 상용 모델 즉시 교체 및 위치·높이·풍향을 조절할 수 있습니다.
      </div>`;
    return;
  }

  const key = `${sel.type}:${sel.id}`;
  if (!forceRebuild && renderedInspectorKey === key) return;
  renderedInspectorKey = key;

  const r = state.room;

  if (sel.type === 'ac') {
    const spec = getAcSpec(entity.modelId);
    const ratedW = Number(entity.coolingWatts) || spec.coolingWatts;
    const cmm = Number(entity.airflowCMM) || spec.airflowCMM;
    const isWallLike = spec.mountType === 'wall' || spec.mountType === 'window';
    const isCeilingFamily =
      spec.mountType === 'ceiling' || spec.mountType === 'ceiling-suspended';
    const maxAcY = Number(Math.max(0, r.height - spec.dimensions.h).toFixed(2));

    box.innerHTML = `
      <div class="inspector-head">
        <div>
          <div class="catalog-brand-row">
            <span class="catalog-brand">${spec.brand} · ${spec.categoryLabel}</span>
            <span class="sku-code">${spec.sku || spec.modelId}</span>
          </div>
          <h3 class="inspector-title">${spec.name}</h3>
        </div>
        <div class="inspector-tools">
          <button type="button" class="btn btn-sm" data-act="rotate45" title="45° 회전">↻ 45°</button>
          <button type="button" class="btn btn-sm" data-act="duplicate">복제</button>
          <button type="button" class="btn btn-danger btn-sm" data-act="delete">삭제</button>
        </div>
      </div>

      <div class="model-swap-bar">
        <div class="field-label-line" style="margin-bottom: 4px;">
          <span style="font-weight: 600; color: #e0f2fe;">상용 에어컨 모델 직접 변경</span>
          <button type="button" class="btn-ghost" data-act="open-swap-modal" style="height: 20px; padding: 0 5px; color: var(--accent-cool);">상세 비교창 ↗</button>
        </div>
        <select id="insp-ac-model-select" class="select-input">
          ${buildGroupedCommercialModelOptions(entity.modelId)}
        </select>
      </div>

      <label class="toggle-line">
        <span style="font-weight: 600;">전원 가동 상태</span>
        <input id="insp-ac-enabled" type="checkbox" ${entity.enabled ? 'checked' : ''} />
      </label>

      <div class="grid-2col" style="margin: 6px 0;">
        <div class="field-row">
          <label class="field-label-line" for="insp-ac-target"><span>희망 온도 (°C)</span></label>
          <input id="insp-ac-target" type="number" class="num-input" min="16" max="30" step="0.5" value="${entity.targetTemp}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-ac-fan"><span>운전 풍량 모드</span></label>
          <select id="insp-ac-fan" class="select-input">
            ${FAN_MODES.filter((f) => f.id !== 'windfree' || spec.supportsWindFree)
              .map(
                (f) =>
                  `<option value="${f.id}" ${entity.fanMode === f.id ? 'selected' : ''}>${f.label}</option>`
              )
              .join('')}
          </select>
        </div>
      </div>

      <div class="field-row">
        <div class="field-label-line">
          <span>상하 토출 각도 (-하향 / +상향)</span>
          <span id="insp-pitch-label" class="field-unit-val">${entity.vanePitch}°</span>
        </div>
        <input id="insp-ac-pitch" type="range" min="-72" max="40" step="2" value="${entity.vanePitch}" />
      </div>

      <div class="grid-2col" style="margin-bottom: 6px;">
        <label class="toggle-line">
          <span>좌우 스윙</span>
          <input id="insp-ac-swing-yaw" type="checkbox" ${entity.swingYaw ? 'checked' : ''} />
        </label>
        <label class="toggle-line">
          <span>상하 스윙</span>
          <input id="insp-ac-swing-pitch" type="checkbox" ${entity.swingPitch ? 'checked' : ''} />
        </label>
      </div>

      ${
        isWallLike
          ? `<div class="field-row">
              <span class="field-label-line"><span>빠른 벽면 밀착 배치</span></span>
              <div class="grid-2col" style="grid-template-columns: repeat(4, 1fr); gap: 4px;">
                <button type="button" class="btn btn-sm" data-wall-snap="north">후면벽</button>
                <button type="button" class="btn btn-sm" data-wall-snap="south">전면벽</button>
                <button type="button" class="btn btn-sm" data-wall-snap="west">좌측벽</button>
                <button type="button" class="btn btn-sm" data-wall-snap="east">우측벽</button>
              </div>
            </div>`
          : ''
      }

      ${
        isCeilingFamily
          ? `<div class="field-row">
              <span class="field-label-line"><span>천장 설치 높이 빠른 정렬</span></span>
              <div class="grid-2col" style="gap: 5px;">
                <button type="button" class="btn btn-sm" data-act="ac-flush-ceiling">천장(${r.height}m) 밀착</button>
                <button type="button" class="btn btn-sm" data-act="ac-drop-ceiling">0.7m 현수 하강</button>
              </div>
            </div>`
          : ''
      }

      <div class="grid-3col" style="margin-top: 6px;">
        <div class="field-row">
          <label class="field-label-line" for="insp-x"><span>가로 X(m)</span></label>
          <input id="insp-x" type="number" class="num-input" min="0.1" max="${r.width}" step="0.05" value="${entity.x}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-z"><span>세로 Z(m)</span></label>
          <input id="insp-z" type="number" class="num-input" min="0.1" max="${r.depth}" step="0.05" value="${entity.z}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-y"><span>설치높이 Y</span></label>
          <input id="insp-y" type="number" class="num-input" min="0" max="${maxAcY}" step="0.05" value="${entity.y}" />
        </div>
      </div>

      <div class="field-row" style="margin-top: 6px;">
        <div class="field-label-line"><span>수평 방향 (회전 각도)</span></div>
        <div class="dim-input-pair">
          <input id="insp-rotation-range" type="range" min="-180" max="180" step="5" value="${entity.rotation}" />
          <input id="insp-rotation" type="number" class="num-input" min="-360" max="360" step="5" value="${entity.rotation}" />
        </div>
      </div>

      <div class="grid-2col" style="margin-top: 6px;">
        <div class="field-row">
          <label class="field-label-line" for="insp-ac-watts"><span>냉방능력(W)</span></label>
          <input id="insp-ac-watts" type="number" class="num-input" min="600" max="50000" step="100" value="${ratedW}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-ac-cmm"><span>풍량(CMM)</span></label>
          <input id="insp-ac-cmm" type="number" class="num-input" min="3" max="100" step="0.5" value="${cmm}" />
        </div>
      </div>
    `;
  } else if (sel.type === 'env') {
    const isCeil = entity.mount === 'ceiling';
    const isWall = entity.mount === 'wall';
    const isSoffit =
      entity.envKind === 'ceiling-drop' || entity.envKind === 'ceiling-beam';
    const clearCeilingH = Math.max(0.5, r.height - entity.h).toFixed(2);

    box.innerHTML = `
      <div class="inspector-head">
        <div>
          <span class="catalog-brand">${isSoffit ? '천장 높이 · 단차 구조' : '실내외 환경 요소'}</span>
          <h3 class="inspector-title">${entity.name}</h3>
        </div>
        <div class="inspector-tools">
          <button type="button" class="btn btn-sm" data-act="rotate45">↻ 45°</button>
          <button type="button" class="btn btn-sm" data-act="duplicate">복제</button>
          <button type="button" class="btn btn-danger btn-sm" data-act="delete">삭제</button>
        </div>
      </div>

      ${
        isSoffit
          ? `<div class="capacity-banner over" style="margin-bottom: 8px; padding: 7px 10px;">
              전체 층고 <strong>${r.height.toFixed(2)}m</strong> − 단차 두께 <strong>${entity.h.toFixed(2)}m</strong> = 유효 천장고 <strong id="insp-clear-ceil">${clearCeilingH}m</strong>
            </div>`
          : ''
      }

      ${
        isWall
          ? `<div class="field-row">
              <span class="field-label-line"><span>벽면 빠른 밀착 배치</span></span>
              <div class="grid-2col" style="grid-template-columns: repeat(4, 1fr); gap: 4px;">
                <button type="button" class="btn btn-sm" data-env-wall="north">후면벽</button>
                <button type="button" class="btn btn-sm" data-env-wall="south">전면벽</button>
                <button type="button" class="btn btn-sm" data-env-wall="west">좌측벽</button>
                <button type="button" class="btn btn-sm" data-env-wall="east">우측벽</button>
              </div>
            </div>`
          : ''
      }

      <div class="grid-3col">
        <div class="field-row">
          <label class="field-label-line" for="insp-env-w"><span>가로 W(m)</span></label>
          <input id="insp-env-w" type="number" class="num-input" min="0.2" max="18.0" step="0.1" value="${entity.w}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-env-d"><span>세로/폭(m)</span></label>
          <input id="insp-env-d" type="number" class="num-input" min="0.08" max="18.0" step="0.05" value="${entity.d}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-env-h"><span>${isSoffit ? '단차두께(m)' : '높이 H(m)'}</span></label>
          <input id="insp-env-h" type="number" class="num-input" min="0.06" max="${(r.height - 0.5).toFixed(2)}" step="0.05" value="${entity.h}" />
        </div>
      </div>

      <div class="grid-3col" style="margin-top: 6px;">
        <div class="field-row">
          <label class="field-label-line" for="insp-x"><span>위치 X(m)</span></label>
          <input id="insp-x" type="number" class="num-input" min="0.08" max="${r.width}" step="0.05" value="${entity.x}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-z"><span>위치 Z(m)</span></label>
          <input id="insp-z" type="number" class="num-input" min="0.08" max="${r.depth}" step="0.05" value="${entity.z}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-y"><span>하단높이 Y</span></label>
          <input id="insp-y" type="number" class="num-input" min="0" max="${r.height}" step="0.05" value="${isCeil ? (r.height - entity.h).toFixed(2) : entity.y}" ${isCeil ? 'disabled' : ''} />
        </div>
      </div>

      <div class="grid-2col" style="margin-top: 6px;">
        <div class="field-row">
          <label class="field-label-line" for="insp-rotation"><span>회전 각도 (°)</span></label>
          <input id="insp-rotation" type="number" class="num-input" min="-360" max="360" step="15" value="${entity.rotation}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-env-heat"><span>열유입/발열(W)</span></label>
          <input id="insp-env-heat" type="number" class="num-input" min="0" max="6000" step="20" value="${entity.heatWatts || 0}" />
        </div>
      </div>
    `;
  } else if (sel.type === 'partition') {
    box.innerHTML = `
      <div class="inspector-head">
        <div>
          <span class="catalog-brand">칸막이 · 공간 분절 가벽</span>
          <h3 class="inspector-title">${entity.name}</h3>
        </div>
        <div class="inspector-tools">
          <button type="button" class="btn btn-sm" data-act="rotate45">↻ 45°</button>
          <button type="button" class="btn btn-sm" data-act="duplicate">복제</button>
          <button type="button" class="btn btn-danger btn-sm" data-act="delete">삭제</button>
        </div>
      </div>

      <div class="grid-2col" style="margin-bottom: 6px;">
        <div class="field-row">
          <label class="field-label-line" for="insp-part-mat"><span>재질 유형</span></label>
          <select id="insp-part-mat" class="select-input">
            <option value="drywall" ${entity.material === 'drywall' ? 'selected' : ''}>석고보드 가벽 (차단)</option>
            <option value="glass" ${entity.material === 'glass' ? 'selected' : ''}>강화유리 파티션 (차단)</option>
            <option value="louver" ${entity.material === 'louver' ? 'selected' : ''}>원목 루버 (반투과)</option>
          </select>
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-part-perm"><span>기류 투과율(%)</span></label>
          <input id="insp-part-perm" type="number" class="num-input" min="0" max="85" step="5" value="${Math.round((entity.permeability || 0) * 100)}" />
        </div>
      </div>

      <div class="grid-3col">
        <div class="field-row">
          <label class="field-label-line" for="insp-part-w"><span>길이 (m)</span></label>
          <input id="insp-part-w" type="number" class="num-input" min="0.3" max="20.0" step="0.1" value="${entity.w}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-part-h"><span>높이 (m)</span></label>
          <input id="insp-part-h" type="number" class="num-input" min="0.3" max="${r.height}" step="0.05" value="${entity.h}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-part-t"><span>두께 (m)</span></label>
          <input id="insp-part-t" type="number" class="num-input" min="0.04" max="0.8" step="0.02" value="${entity.t}" />
        </div>
      </div>

      <div style="margin: 5px 0 6px; display: flex; justify-content: flex-end;">
        <button type="button" class="btn btn-sm" data-act="fit-ceiling">천장 층고(${r.height}m)에 밀착 맞춤</button>
      </div>

      <div class="grid-3col">
        <div class="field-row">
          <label class="field-label-line" for="insp-x"><span>중심 X(m)</span></label>
          <input id="insp-x" type="number" class="num-input" min="0.1" max="${r.width}" step="0.05" value="${entity.x}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-z"><span>중심 Z(m)</span></label>
          <input id="insp-z" type="number" class="num-input" min="0.1" max="${r.depth}" step="0.05" value="${entity.z}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-y"><span>하단 이격(m)</span></label>
          <input id="insp-y" type="number" class="num-input" min="0" max="${(r.height - 0.3).toFixed(2)}" step="0.05" value="${entity.y}" />
        </div>
      </div>

      <div class="field-row" style="margin-top: 6px;">
        <div class="field-label-line"><span>배치 회전 각도 (°)</span></div>
        <div class="dim-input-pair">
          <input id="insp-rotation-range" type="range" min="-180" max="180" step="5" value="${entity.rotation}" />
          <input id="insp-rotation" type="number" class="num-input" min="-360" max="360" step="5" value="${entity.rotation}" />
        </div>
      </div>
    `;
  } else if (sel.type === 'obstacle') {
    box.innerHTML = `
      <div class="inspector-head">
        <div>
          <span class="catalog-brand">장애물 · 가구 · 열원</span>
          <h3 class="inspector-title">${entity.name}</h3>
        </div>
        <div class="inspector-tools">
          <button type="button" class="btn btn-sm" data-act="rotate45">↻ 45°</button>
          <button type="button" class="btn btn-sm" data-act="duplicate">복제</button>
          <button type="button" class="btn btn-danger btn-sm" data-act="delete">삭제</button>
        </div>
      </div>

      <div class="grid-3col">
        <div class="field-row">
          <label class="field-label-line" for="insp-obs-w"><span>가로 W(m)</span></label>
          <input id="insp-obs-w" type="number" class="num-input" min="0.2" max="12.0" step="0.05" value="${entity.w}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-obs-d"><span>세로 D(m)</span></label>
          <input id="insp-obs-d" type="number" class="num-input" min="0.2" max="12.0" step="0.05" value="${entity.d}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-obs-h"><span>높이 H(m)</span></label>
          <input id="insp-obs-h" type="number" class="num-input" min="0.2" max="${r.height}" step="0.05" value="${entity.h}" />
        </div>
      </div>

      <div class="grid-3col" style="margin-top: 6px;">
        <div class="field-row">
          <label class="field-label-line" for="insp-x"><span>위치 X(m)</span></label>
          <input id="insp-x" type="number" class="num-input" min="0.1" max="${r.width}" step="0.05" value="${entity.x}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-z"><span>위치 Z(m)</span></label>
          <input id="insp-z" type="number" class="num-input" min="0.1" max="${r.depth}" step="0.05" value="${entity.z}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-y"><span>바닥 이격(m)</span></label>
          <input id="insp-y" type="number" class="num-input" min="0" max="${(r.height - 0.2).toFixed(2)}" step="0.05" value="${entity.y}" />
        </div>
      </div>

      <div class="grid-2col" style="margin-top: 6px;">
        <div class="field-row">
          <label class="field-label-line" for="insp-rotation"><span>회전 각도 (°)</span></label>
          <input id="insp-rotation" type="number" class="num-input" min="-360" max="360" step="15" value="${entity.rotation}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-obs-heat"><span>발열 부하 (W)</span></label>
          <input id="insp-obs-heat" type="number" class="num-input" min="0" max="5000" step="20" value="${entity.heatWatts || 0}" />
        </div>
      </div>
    `;
  }
}

/* ===================== 실시간 냉방 분석 리포트 및 그래프 ===================== */

function updateAnalyticsUI() {
  const m = solver.computeMetrics(state.acs, state.obstacles, state.envElements);
  const delta = m.comfortTemp - state.room.initialTemp;

  document.getElementById('sim-clock').textContent = formatClock(solver.simTimeSec);
  document.getElementById('metric-comfort-temp').textContent = `${m.comfortTemp.toFixed(1)}°C`;
  if (Math.abs(delta) < 0.05) {
    document.getElementById('metric-comfort-delta').textContent = '시작 온도 그대로';
  } else if (delta < 0) {
    document.getElementById('metric-comfort-delta').textContent = `처음보다 ${Math.abs(delta).toFixed(1)}°C 시원해짐`;
  } else {
    document.getElementById('metric-comfort-delta').textContent = `처음보다 +${delta.toFixed(1)}°C 더워짐`;
  }

  document.getElementById('metric-humidity').textContent = `${Math.round(m.humidity)}%`;
  document.getElementById('metric-ceiling-temp').textContent = `${m.comfortMin.toFixed(1)}° ~ ${m.comfortMax.toFixed(1)}°C`;

  document.getElementById('metric-uniformity').textContent = `${m.uniformity}%`;
  document.getElementById('metric-deadzone').textContent = `사각지대 ${m.stagnantRatio}%`;

  document.getElementById('metric-power-kw').textContent = `${solver.currentPowerKW.toFixed(2)} kW`;
  document.getElementById('metric-energy-kwh').textContent = `누적 ${solver.cumulativeKWh.toFixed(3)} kWh`;

  // 미니멀 냉방 진단 카드 업데이트
  const adviceCard = document.getElementById('plain-advice-card');
  if (adviceCard && m.plainAdvice) {
    adviceCard.className = `plain-advice-card ${m.plainAdvice.tone || 'tip'}`;
    document.getElementById('plain-advice-title').textContent = m.plainAdvice.title;
    document.getElementById('plain-advice-detail').textContent = m.plainAdvice.detail;

    const ffBtn = document.getElementById('btn-advice-ff');
    const autoBtn = document.getElementById('btn-advice-auto-ac');
    const showFF =
      state.acs.some((a) => a.enabled) &&
      (solver.simTimeSec < 150 || m.comfortTemp > m.avgTarget + 1.4);
    const showAuto =
      m.capacityStatus === 'none' || m.capacityStatus === 'under' || m.stagnantRatio >= 18;
    ffBtn.style.display = showFF ? 'inline-flex' : 'none';
    autoBtn.style.display = showAuto ? 'inline-flex' : 'none';
  }

  const banner = document.getElementById('capacity-assessment-banner');
  banner.className = 'capacity-banner';
  if (m.capacityStatus === 'none') {
    banner.classList.add('under');
    banner.textContent = `가동 에어컨 없음 · 권장 용량 ${m.recommendedWatts.toLocaleString()}W`;
  } else if (m.capacityStatus === 'under') {
    banner.classList.add('under');
    banner.textContent = `용량 부족 · 권장 ${m.recommendedWatts.toLocaleString()}W / 설비 ${m.installedWatts.toLocaleString()}W`;
  } else if (m.capacityStatus === 'over') {
    banner.classList.add('over');
    banner.textContent = `용량 여유 · 권장 ${m.recommendedWatts.toLocaleString()}W / 설비 ${m.installedWatts.toLocaleString()}W`;
  } else {
    banner.classList.add('adequate');
    banner.textContent = `적정 용량 · 권장 ${m.recommendedWatts.toLocaleString()}W / 설비 ${m.installedWatts.toLocaleString()}W`;
  }

  const occSec = document.getElementById('occupant-readings-section');
  const occList = document.getElementById('occupant-readings-list');
  if (m.occupantReadings.length === 0) {
    occSec.style.display = 'none';
  } else {
    occSec.style.display = 'block';
    occList.innerHTML = m.occupantReadings
      .map((occ) => {
        const [r, g, b] = temperatureToRGB(occ.feltTemp);
        const status =
          occ.feltTemp <= 25.5 ? '쾌적' : occ.feltTemp <= 27.5 ? '보통' : '더움';
        return `
          <div class="occupant-row">
            <span>${occ.name} · ${status}</span>
            <span class="occupant-temp" style="color: rgb(${r},${g},${b});">
              ${occ.feltTemp.toFixed(1)}°C · ${occ.windSpeed.toFixed(1)}m/s
            </span>
          </div>`;
      })
      .join('');
  }

  drawCoolingCurveChart(m.avgTarget);
}

function drawCoolingCurveChart(targetTemp) {
  const canvas = document.getElementById('cooling-curve-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  const hist = solver.history;
  const minY = 16;
  const maxY = 36;
  const padL = 26;
  const padR = 8;
  const padT = 8;
  const padB = 16;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const yOf = (temp) => padT + (1 - clamp((temp - minY) / (maxY - minY), 0, 1)) * plotH;

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.055)';
  ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
  ctx.font = '9.5px "JetBrains Mono", ui-monospace, monospace';
  ctx.lineWidth = 1;
  for (const tVal of [18, 24, 30, 35]) {
    const py = yOf(tVal);
    ctx.beginPath();
    ctx.moveTo(padL, py);
    ctx.lineTo(W - padR, py);
    ctx.stroke();
    ctx.fillText(`${tVal}°`, 2, py + 3);
  }

  const targetY = yOf(targetTemp);
  ctx.save();
  ctx.setLineDash([3, 3]);
  ctx.strokeStyle = 'rgba(52, 211, 153, 0.5)';
  ctx.beginPath();
  ctx.moveTo(padL, targetY);
  ctx.lineTo(W - padR, targetY);
  ctx.stroke();
  ctx.restore();

  if (hist.length < 2) return;
  const tMin = hist[0].t;
  const tMax = Math.max(tMin + 10, hist[hist.length - 1].t);

  const pts = hist.map((pt) => ({
    x: padL + ((pt.t - tMin) / (tMax - tMin)) * plotW,
    y: yOf(pt.comfortTemp),
  }));

  // 곡선 하단 소프트 그라데이션 영역
  const areaGrad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
  areaGrad.addColorStop(0, 'rgba(56, 189, 248, 0.24)');
  areaGrad.addColorStop(1, 'rgba(56, 189, 248, 0.0)');

  ctx.beginPath();
  ctx.moveTo(pts[0].x, padT + plotH);
  pts.forEach((p) => ctx.lineTo(p.x, p.y));
  ctx.lineTo(pts[pts.length - 1].x, padT + plotH);
  ctx.closePath();
  ctx.fillStyle = areaGrad;
  ctx.fill();

  // 메인 온도 곡선
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 1.8;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.beginPath();
  pts.forEach((p, idx) => {
    if (idx === 0) ctx.moveTo(p.x, p.y);
    else ctx.lineTo(p.x, p.y);
  });
  ctx.stroke();

  // 현재 시점 포인트 도트
  const last = pts[pts.length - 1];
  ctx.fillStyle = '#e0f2fe';
  ctx.beginPath();
  ctx.arc(last.x, last.y, 2.6, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = 'rgba(148, 163, 184, 0.5)';
  ctx.fillText(formatClock(tMin), padL, H - 2);
  ctx.fillText(formatClock(tMax), W - 34, H - 2);
}

/* ===================== 모바일·안드로이드 바텀 시트 제어 ===================== */

function switchLeftTab(targetTab) {
  document.querySelectorAll('.tab-btn').forEach((b) =>
    b.classList.toggle('active', b.dataset.tab === targetTab)
  );
  document.querySelectorAll('.tab-pane').forEach((pane) => {
    pane.classList.toggle('active', pane.id === `tab-pane-${targetTab}`);
  });
  const titleMap = {
    room: '공간 · 천장 설계',
    objects: '구조 · 가구 · 재실자',
    ac: '상용 에어컨 선택',
    env: '실내외 환경 설정',
    list: '배치 요소 목록',
  };
  document.getElementById('mobile-left-sheet-title').textContent =
    titleMap[targetTab] || '공간 설계';
}

function closeMobileSheets() {
  document.getElementById('sidebar-left').classList.remove('mobile-open');
  document.getElementById('sidebar-right').classList.remove('mobile-open');
  document.querySelectorAll('.mobile-nav-btn').forEach((b) => b.classList.remove('active'));
}

/* ===================== 이벤트 바인딩 ===================== */

function bindEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchLeftTab(btn.dataset.tab));
  });

  // 실행 취소 / 다시 실행
  document.getElementById('btn-undo').addEventListener('click', performUndo);
  document.getElementById('btn-redo').addEventListener('click', performRedo);

  // 기다리지 않는 10분 후 냉방 결과 즉시 보기
  document.getElementById('btn-fast-forward').addEventListener('click', runFastForward10Min);
  document.getElementById('btn-advice-ff').addEventListener('click', runFastForward10Min);

  // 이 방 맞춤 상용 에어컨 자동 추천·배치
  document.getElementById('btn-auto-recommend-ac').addEventListener('click', () =>
    autoRecommendAndPlaceAc(true)
  );
  document.getElementById('btn-panel-auto-ac').addEventListener('click', () =>
    autoRecommendAndPlaceAc(true)
  );
  document.getElementById('btn-empty-auto-ac').addEventListener('click', () =>
    autoRecommendAndPlaceAc(true)
  );
  document.getElementById('btn-advice-auto-ac').addEventListener('click', () =>
    autoRecommendAndPlaceAc(true)
  );
  document.getElementById('btn-empty-open-modal').addEventListener('click', () =>
    openCommercialAcModal(null)
  );

  // 데스크톱 좌/우 사이드바 접기·펼치기 (와이드 3D 뷰)
  const wsGrid = document.getElementById('workspace-grid');
  const btnLeft = document.getElementById('btn-toggle-left');
  const btnRight = document.getElementById('btn-toggle-right');

  btnLeft.addEventListener('click', () => {
    const hidden = wsGrid.classList.toggle('hide-left');
    btnLeft.textContent = hidden ? '▶' : '◀';
    setTimeout(() => scene3d.resize(), 40);
  });

  btnRight.addEventListener('click', () => {
    const hidden = wsGrid.classList.toggle('hide-right');
    btnRight.textContent = hidden ? '◀' : '▶';
    setTimeout(() => scene3d.resize(), 40);
  });

  // 모바일·안드로이드 하단 네비게이션
  document.getElementById('mobile-bottom-nav').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mnav]');
    if (!btn) return;
    const key = btn.dataset.mnav;

    if (key === 'ac-modal') {
      closeMobileSheets();
      openCommercialAcModal(null);
      return;
    }

    const wasActive = btn.classList.contains('active');
    closeMobileSheets();
    if (wasActive) return;

    btn.classList.add('active');
    if (key === 'right') {
      document.getElementById('sidebar-right').classList.add('mobile-open');
    } else {
      switchLeftTab(key);
      document.getElementById('sidebar-left').classList.add('mobile-open');
    }
  });

  document.getElementById('btn-close-mobile-left').addEventListener('click', closeMobileSheets);
  document.getElementById('btn-close-mobile-right').addEventListener('click', closeMobileSheets);

  // 상용 에어컨 선택 모달 이벤트
  document.getElementById('btn-open-ac-modal').addEventListener('click', () =>
    openCommercialAcModal(null)
  );
  document.getElementById('btn-sidebar-open-modal').addEventListener('click', () =>
    openCommercialAcModal(null)
  );
  document.getElementById('btn-close-ac-modal').addEventListener('click', closeCommercialAcModal);
  document.getElementById('commercial-ac-modal').addEventListener('click', (e) => {
    if (e.target.id === 'commercial-ac-modal') closeCommercialAcModal();
  });

  document.getElementById('modal-ac-search').addEventListener('input', (e) => {
    state.modalSearch = e.target.value;
    renderModalAcGrid();
  });
  document.getElementById('modal-ac-type').addEventListener('change', (e) => {
    state.modalType = e.target.value;
    renderModalAcGrid();
  });
  document.getElementById('modal-ac-size').addEventListener('change', (e) => {
    state.modalSize = e.target.value;
    renderModalAcGrid();
  });
  document.getElementById('modal-brand-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-mbrand]');
    if (!chip) return;
    state.modalBrand = chip.dataset.mbrand;
    document.querySelectorAll('#modal-brand-chips .filter-chip').forEach((c) =>
      c.classList.toggle('active', c === chip)
    );
    renderModalAcGrid();
  });

  document.getElementById('modal-ac-grid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-modal-pick]');
    if (!btn) return;
    const pickedId = btn.dataset.modalPick;
    if (state.modalReplaceAcId) {
      swapPlacedAcModel(state.modalReplaceAcId, pickedId);
    } else {
      addAirConditioner(pickedId);
    }
    closeCommercialAcModal();
  });

  // 플로팅 에어컨 미니 리모컨 & 빠른 선택 액션 바
  document.getElementById('quick-btn-power').addEventListener('click', () => {
    if (state.selection?.type !== 'ac') return;
    const ac = findEntity(state.selection);
    if (!ac) return;
    pushUndoSnapshot();
    ac.enabled = !ac.enabled;
    scene3d.syncScene(state);
    renderInspector(true);
    renderHierarchyList();
    updateSelectionQuickBar();
    updateAnalyticsUI();
  });

  const adjustSelectedAcTemp = (deltaTemp) => {
    if (state.selection?.type !== 'ac') return;
    const ac = findEntity(state.selection);
    if (!ac) return;
    pushUndoSnapshot();
    ac.targetTemp = Number(clamp((Number(ac.targetTemp) || 23) + deltaTemp, 16, 30).toFixed(1));
    const inspTarget = document.getElementById('insp-ac-target');
    if (inspTarget) inspTarget.value = ac.targetTemp;
    renderHierarchyList();
    updateSelectionQuickBar();
    updateAnalyticsUI();
  };

  document.getElementById('quick-btn-temp-down').addEventListener('click', () =>
    adjustSelectedAcTemp(-0.5)
  );
  document.getElementById('quick-btn-temp-up').addEventListener('click', () =>
    adjustSelectedAcTemp(0.5)
  );

  document.getElementById('quick-btn-fan').addEventListener('click', () => {
    if (state.selection?.type !== 'ac') return;
    const ac = findEntity(state.selection);
    if (!ac) return;
    pushUndoSnapshot();
    const spec = getAcSpec(ac.modelId);
    const allowed = FAN_MODES.filter((f) => f.id !== 'windfree' || spec.supportsWindFree).map(
      (f) => f.id
    );
    const idx = allowed.indexOf(ac.fanMode);
    ac.fanMode = allowed[(idx + 1) % allowed.length];
    const inspFan = document.getElementById('insp-ac-fan');
    if (inspFan) inspFan.value = ac.fanMode;
    updateSelectionQuickBar();
    updateAnalyticsUI();
  });

  document.getElementById('quick-btn-swap-model').addEventListener('click', () => {
    if (state.selection?.type === 'ac') {
      openCommercialAcModal(state.selection.id);
    }
  });
  document.getElementById('quick-btn-rot').addEventListener('click', () => {
    const entity = findEntity(state.selection);
    if (!entity) return;
    pushUndoSnapshot();
    entity.rotation = (((Number(entity.rotation) || 0) + 45 + 180) % 360) - 180;
    solver.markGeometryDirty();
    scene3d.syncScene(state);
    syncInspectorCoordsInPlace(entity);
    renderHierarchyList();
  });
  document.getElementById('quick-btn-dup').addEventListener('click', duplicateSelected);
  document.getElementById('quick-btn-del').addEventListener('click', deleteSelected);

  // 시뮬레이션 재생 컨트롤
  const playBtn = document.getElementById('btn-play-pause');
  playBtn.addEventListener('click', () => {
    state.isPlaying = !state.isPlaying;
    playBtn.textContent = state.isPlaying ? '일시정지' : '냉방 시작';
  });

  document.getElementById('btn-reset-sim').addEventListener('click', () => {
    solver.resetSimulation();
    solver.voxelizeScene(state.partitions, state.obstacles, state.envElements);
    scene3d.applyVisOptions();
    updateAnalyticsUI();
  });

  document.getElementById('speed-segmented').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-speed]');
    if (!btn) return;
    state.speedMultiplier = Number(btn.dataset.speed) || 5;
    document.querySelectorAll('.speed-btn').forEach((b) => b.classList.toggle('active', b === btn));
  });

  document.getElementById('btn-cam-3d').addEventListener('click', () => scene3d.setCameraPreset('3d'));
  document.getElementById('btn-cam-top').addEventListener('click', () => scene3d.setCameraPreset('top'));
  document.getElementById('btn-cam-front').addEventListener('click', () => scene3d.setCameraPreset('front'));
  document.getElementById('btn-cam-side').addEventListener('click', () => scene3d.setCameraPreset('side'));

  // 방 치수 & 천장 높이 변경
  const applyRoomGeometryChange = (prevHeight = state.room.height) => {
    const r = state.room;
    for (const ac of state.acs) {
      const spec = getAcSpec(ac.modelId);
      ac.x = Number(clamp(ac.x, 0.15, r.width - 0.15).toFixed(2));
      ac.z = Number(clamp(ac.z, 0.15, r.depth - 0.15).toFixed(2));
      const wasFlushCeiling =
        spec.mountType === 'ceiling' &&
        Math.abs(prevHeight - spec.dimensions.h - (Number(ac.y) || 0)) < 0.08;
      if (wasFlushCeiling) {
        ac.y = Number((r.height - spec.dimensions.h).toFixed(2));
      } else {
        ac.y = Number(clamp(ac.y, 0, r.height - spec.dimensions.h).toFixed(2));
      }
    }
    for (const env of state.envElements) {
      env.x = Number(clamp(env.x, 0.12, r.width - 0.12).toFixed(2));
      env.z = Number(clamp(env.z, 0.12, r.depth - 0.12).toFixed(2));
      if (env.mount === 'ceiling') {
        env.h = Number(Math.min(env.h, r.height - 0.8).toFixed(2));
        env.y = Number((r.height - env.h).toFixed(2));
      } else {
        env.y = Number(clamp(env.y, 0, Math.max(0, r.height - env.h)).toFixed(2));
      }
    }
    for (const p of state.partitions) {
      p.x = Number(clamp(p.x, 0.15, r.width - 0.15).toFixed(2));
      p.z = Number(clamp(p.z, 0.15, r.depth - 0.15).toFixed(2));
      p.h = Number(Math.min(p.h, r.height - p.y).toFixed(2));
    }
    for (const o of state.obstacles) {
      o.x = Number(clamp(o.x, 0.15, r.width - 0.15).toFixed(2));
      o.z = Number(clamp(o.z, 0.15, r.depth - 0.15).toFixed(2));
    }

    const sliceYInput = document.getElementById('range-slice-y');
    sliceYInput.max = Math.max(0.5, r.height - 0.1).toFixed(2);
    if (Number(sliceYInput.value) > r.height - 0.1) {
      sliceYInput.value = (r.height * 0.45).toFixed(2);
      scene3d.setVisOptions({ sliceYHeight: Number(sliceYInput.value) });
      document.getElementById('val-slice-y').textContent = `${Number(sliceYInput.value).toFixed(2)} m`;
    }

    updateRoomHeaderLabels();
    solver.configureRoom(state.room);
    solver.voxelizeScene(state.partitions, state.obstacles, state.envElements);
    scene3d.syncScene(state);
    renderInspector(true);
    updateAnalyticsUI();
  };

  // 평수로 방 크기 1초 설정 (배치된 가구·에어컨 유지)
  document.getElementById('pyeong-preset-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-pyeong]');
    if (!chip) return;
    pushUndoSnapshot();
    const prevH = state.room.height;
    state.room.shape = 'rect';
    state.room.width = Number(chip.dataset.pw);
    state.room.depth = Number(chip.dataset.pd);
    syncRoomFormFromState();
    applyRoomGeometryChange(prevH);
  });

  const bindPair = (rangeId, numId, prop, min, max) => {
    const rangeEl = document.getElementById(rangeId);
    const numEl = document.getElementById(numId);
    rangeEl.addEventListener('pointerdown', () => pushUndoSnapshot());
    rangeEl.addEventListener('input', () => {
      const prevH = state.room.height;
      const v = clamp(Number(rangeEl.value) || min, min, max);
      numEl.value = v;
      state.room[prop] = v;
      applyRoomGeometryChange(prevH);
    });
    numEl.addEventListener('change', () => {
      pushUndoSnapshot();
      const prevH = state.room.height;
      const v = clamp(Number(numEl.value) || min, min, max);
      numEl.value = v;
      rangeEl.value = v;
      state.room[prop] = v;
      applyRoomGeometryChange(prevH);
    });
  };

  bindPair('range-room-width', 'input-room-width', 'width', 2.5, 20.0);
  bindPair('range-room-depth', 'input-room-depth', 'depth', 2.5, 20.0);
  bindPair('range-room-height', 'input-room-height', 'height', 1.8, 8.0);

  document.getElementById('ceiling-preset-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-ceil-h]');
    if (!chip) return;
    pushUndoSnapshot();
    const prevH = state.room.height;
    const h = Number(chip.dataset.ceilH);
    state.room.height = h;
    document.getElementById('range-room-height').value = h;
    document.getElementById('input-room-height').value = h;
    applyRoomGeometryChange(prevH);
  });

  document.getElementById('btn-quick-ceiling-drop').addEventListener('click', () =>
    addEnvElement('ceiling-drop')
  );
  document.getElementById('btn-quick-ceiling-beam').addEventListener('click', () =>
    addEnvElement('ceiling-beam')
  );

  document.getElementById('select-room-shape').addEventListener('change', (e) => {
    pushUndoSnapshot();
    state.room.shape = e.target.value;
    document.getElementById('lshape-cut-fields').style.display =
      state.room.shape === 'l-shape' ? 'block' : 'none';
    applyRoomGeometryChange();
  });

  document.getElementById('input-cut-width').addEventListener('change', (e) => {
    pushUndoSnapshot();
    state.room.cutWidth = clamp(Number(e.target.value) || 2.0, 0.6, state.room.width - 1.0);
    e.target.value = state.room.cutWidth;
    applyRoomGeometryChange();
  });

  document.getElementById('input-cut-depth').addEventListener('change', (e) => {
    pushUndoSnapshot();
    state.room.cutDepth = clamp(Number(e.target.value) || 1.8, 0.6, state.room.depth - 1.0);
    e.target.value = state.room.cutDepth;
    applyRoomGeometryChange();
  });

  // 환경 탭
  document.getElementById('input-initial-temp').addEventListener('change', (e) => {
    state.room.initialTemp = clamp(Number(e.target.value) || 31, 18, 42);
    e.target.value = state.room.initialTemp;
    solver.room.initialTemp = state.room.initialTemp;
    solver.resetSimulation();
    solver.voxelizeScene(state.partitions, state.obstacles, state.envElements);
    scene3d.applyVisOptions();
    updateAnalyticsUI();
  });

  document.getElementById('input-outdoor-temp').addEventListener('change', (e) => {
    state.room.outdoorTemp = clamp(Number(e.target.value) || 35, 15, 45);
    e.target.value = state.room.outdoorTemp;
    solver.room.outdoorTemp = state.room.outdoorTemp;
  });

  const humRange = document.getElementById('range-room-humidity');
  const humInput = document.getElementById('input-room-humidity');
  const applyHumidity = (val) => {
    const h = clamp(Math.round(Number(val) || 60), 25, 90);
    humRange.value = h;
    humInput.value = h;
    document.getElementById('label-humidity-val').textContent = `${h}%`;
    state.room.humidity = h;
    solver.room.humidity = h;
    solver.currentHumidity = h;
    updateAnalyticsUI();
  };
  humRange.addEventListener('input', () => applyHumidity(humRange.value));
  humInput.addEventListener('change', () => applyHumidity(humInput.value));

  document.getElementById('select-roof-load').addEventListener('change', (e) => {
    state.room.roofLoad = e.target.value;
    solver.room.roofLoad = e.target.value;
    scene3d.syncScene(state);
    updateAnalyticsUI();
  });

  document.getElementById('select-insulation').addEventListener('change', (e) => {
    state.room.insulation = e.target.value;
    solver.room.insulation = e.target.value;
    updateAnalyticsUI();
  });

  document.getElementById('select-ventilation').addEventListener('change', (e) => {
    state.room.ventilation = e.target.value;
    solver.room.ventilation = e.target.value;
    updateAnalyticsUI();
  });

  document.getElementById('select-window-wall').addEventListener('change', (e) => {
    state.room.windowWall = e.target.value;
    solver.room.windowWall = e.target.value;
    scene3d.syncScene(state);
    updateAnalyticsUI();
  });

  document.getElementById('env-element-catalog-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-add-env]');
    if (btn) addEnvElement(btn.dataset.addEnv);
  });

  // 커스텀 에어컨 등록 빌더
  const customBox = document.getElementById('custom-ac-builder');
  document.getElementById('btn-toggle-custom-ac').addEventListener('click', () => {
    customBox.style.display = customBox.style.display === 'none' ? 'block' : 'none';
  });
  document.getElementById('btn-close-custom-ac').addEventListener('click', () => {
    customBox.style.display = 'none';
  });

  document.getElementById('cust-ac-form').addEventListener('change', (e) => {
    const f = e.target.value;
    const dimDefaults = {
      wall: [0.88, 0.31, 0.23],
      window: [0.4, 0.8, 0.38],
      stand: [0.42, 1.88, 0.38],
      'ceiling-1way': [0.98, 0.09, 0.45],
      'ceiling-2way': [1.05, 0.1, 0.6],
      'ceiling-4way': [0.95, 0.1, 0.95],
      'ceiling-360': [0.95, 0.11, 0.95],
      'ceiling-suspended': [1.22, 0.26, 0.62],
      'env-hvac': [0.78, 1.9, 0.52],
    }[f] || [0.88, 0.31, 0.23];
    document.getElementById('cust-ac-w').value = dimDefaults[0];
    document.getElementById('cust-ac-h').value = dimDefaults[1];
    document.getElementById('cust-ac-d').value = dimDefaults[2];
  });

  document.getElementById('cust-ac-pyeong').addEventListener('change', (e) => {
    const py = clamp(Number(e.target.value) || 15, 3, 120);
    const unit = document.getElementById('cust-ac-unit').value;
    const estWatts = Math.round(py * 400);
    document.getElementById('cust-ac-cap').value =
      unit === 'kcal' ? Math.round(estWatts / 1.163) : estWatts;
    document.getElementById('cust-ac-cmm').value = (7 + py * 0.78).toFixed(1);
    document.getElementById('cust-ac-kw').value = (estWatts / 3450).toFixed(2);
  });

  document.getElementById('btn-create-custom-ac').addEventListener('click', () => {
    const unit = document.getElementById('cust-ac-unit').value;
    const rawCap = Number(document.getElementById('cust-ac-cap').value) || 4000;
    const coolingWatts = unit === 'kcal' ? Math.round(rawCap * 1.163) : Math.round(rawCap);

    const created = registerCustomAcModel({
      brand: document.getElementById('cust-ac-brand').value,
      sku: document.getElementById('cust-ac-sku').value,
      name: document.getElementById('cust-ac-name').value,
      formType: document.getElementById('cust-ac-form').value,
      recommendedPyeong: Number(document.getElementById('cust-ac-pyeong').value) || 12,
      coolingWatts,
      airflowCMM: Number(document.getElementById('cust-ac-cmm').value) || 14,
      powerKW: Number(document.getElementById('cust-ac-kw').value) || 1.3,
      w: Number(document.getElementById('cust-ac-w').value) || 0.88,
      h: Number(document.getElementById('cust-ac-h').value) || 0.31,
      d: Number(document.getElementById('cust-ac-d').value) || 0.23,
    });

    state.acFilter = 'all';
    state.acBrand = 'all';
    state.acSearch = '';
    document.getElementById('sidebar-ac-search').value = '';
    document.getElementById('sidebar-ac-brand').value = 'all';
    document.querySelectorAll('#ac-filter-bar .filter-chip').forEach((c) =>
      c.classList.toggle('active', c.dataset.filter === 'all')
    );
    renderAcCatalog();
    addAirConditioner(created.modelId);
    customBox.style.display = 'none';
  });

  // 사이드바 상용 에어컨 검색 및 필터
  document.getElementById('sidebar-ac-search').addEventListener('input', (e) => {
    state.acSearch = e.target.value;
    renderAcCatalog();
  });

  document.getElementById('sidebar-ac-brand').addEventListener('change', (e) => {
    state.acBrand = e.target.value;
    renderAcCatalog();
  });

  document.getElementById('ac-filter-bar').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-filter]');
    if (!chip) return;
    state.acFilter = chip.dataset.filter;
    document.querySelectorAll('#ac-filter-bar .filter-chip').forEach((c) =>
      c.classList.toggle('active', c === chip)
    );
    renderAcCatalog();
  });

  document.getElementById('ac-catalog-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-add-ac]');
    if (btn) addAirConditioner(btn.dataset.addAc);
  });

  document.getElementById('partition-preset-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-add-partition]');
    if (btn) addPartition(btn.dataset.addPartition);
  });

  document.getElementById('obstacle-catalog-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-add-obstacle]');
    if (btn) addObstacle(btn.dataset.addObstacle);
  });

  // 배치 목록 클릭 & 비우기
  document.getElementById('scene-hierarchy-list').addEventListener('click', (e) => {
    const row = e.target.closest('[data-sel-type]');
    if (!row) return;
    state.selection = { type: row.dataset.selType, id: row.dataset.selId };
    scene3d.setSelection(state.selection);
    renderInspector(true);
    renderHierarchyList();
    updateSelectionQuickBar();
  });

  document.getElementById('btn-clear-objects').addEventListener('click', () => {
    pushUndoSnapshot();
    state.acs = [];
    state.envElements = [];
    state.partitions = [];
    state.obstacles = [];
    state.selection = null;
    solver.markGeometryDirty();
    scene3d.syncScene(state);
    scene3d.setSelection(null);
    renderInspector(true);
    renderHierarchyList();
    updateSelectionQuickBar();
    updateEmptyAcCallout();
    updateAnalyticsUI();
  });

  // ✏️ 마우스로 바닥에 칸막이 직접 그리기 모드
  document.getElementById('btn-hud-draw-wall').addEventListener('click', () => {
    setDrawWallMode(!state.drawWallActive);
  });
  document.getElementById('btn-draw-partition-panel').addEventListener('click', () => {
    const next = !state.drawWallActive;
    setDrawWallMode(next);
    if (next) closeMobileSheets();
  });
  document.getElementById('select-draw-wall-preset').addEventListener('change', (e) => {
    if (state.drawWallActive) {
      scene3d.setDrawPartitionMode(e.target.value);
    }
  });
  document.getElementById('btn-cancel-draw-mode').addEventListener('click', () => {
    setDrawWallMode(false);
  });

  // 직관적인 4버튼 메인 시각화 툴바 + 세부 옵션 서랍
  document.getElementById('btn-mode-temp').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    const on = !btn.classList.contains('active');
    btn.classList.toggle('active', on);
    document.getElementById('btn-vis-zone-labels').classList.toggle('active', on);
    document.getElementById('row-slice-y').style.display = on ? 'flex' : 'none';
    scene3d.setVisOptions({ sliceY: on, zoneLabels: on });
  });

  document.getElementById('btn-mode-wind').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    const on = !btn.classList.contains('active');
    btn.classList.toggle('active', on);
    scene3d.setVisOptions({ particles: on });
  });

  document.getElementById('btn-mode-hotspot').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    const on = !btn.classList.contains('active');
    btn.classList.toggle('active', on);
    scene3d.setVisOptions({ volume: on, volumeHotOnly: true });
  });

  document.getElementById('btn-mode-vslice').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    const on = !btn.classList.contains('active');
    btn.classList.toggle('active', on);
    document.getElementById('vslice-quick-box').style.display = on ? 'flex' : 'none';
    scene3d.setVisOptions({ sliceVertical: on });
  });

  const advBtn = document.getElementById('btn-toggle-adv-hud');
  advBtn.addEventListener('click', () => {
    state.advHudOpen = !state.advHudOpen;
    advBtn.classList.toggle('active', state.advHudOpen);
    advBtn.textContent = state.advHudOpen ? '옵션 ▴' : '옵션 ▾';
    document.getElementById('adv-hud-drawer').style.display = state.advHudOpen ? 'flex' : 'none';
  });

  const bindVisBtn = (btnId, optKey, extraFn) => {
    const btn = document.getElementById(btnId);
    btn.addEventListener('click', () => {
      const next = !btn.classList.contains('active');
      btn.classList.toggle('active', next);
      if (optKey) scene3d.setVisOptions({ [optKey]: next });
      if (extraFn) extraFn(next);
    });
  };

  bindVisBtn('btn-vis-zone-labels', 'zoneLabels');
  bindVisBtn('btn-vis-vectors', 'vectors');
  bindVisBtn('btn-vis-ceiling', 'ceiling');
  bindVisBtn('btn-vis-rulers', 'rulers');
  bindVisBtn('btn-vis-snap', null, (on) => scene3d.setSnapEnabled(on));
  bindVisBtn('btn-vis-probe', null, (on) => {
    if (on && state.drawWallActive) setDrawWallMode(false);
    scene3d.setProbeMode(on);
    document.getElementById('probe-readout-pill').style.display = on ? 'block' : 'none';
  });

  document.getElementById('range-slice-y').addEventListener('input', (e) => {
    const y = Number(e.target.value);
    document.getElementById('val-slice-y').textContent = `${y.toFixed(2)} m`;
    scene3d.setVisOptions({ sliceYHeight: y });
  });

  const updateVerticalSlice = () => {
    const axis = document.getElementById('select-slice-v-axis').value;
    const pos = Number(document.getElementById('range-slice-v').value);
    const axisName = axis === 'z' ? '세로' : '가로';
    document.getElementById('val-slice-v').textContent = `${axisName} ${Math.round(pos * 100)}%`;
    scene3d.setVisOptions({ sliceVerticalAxis: axis, sliceVerticalPos: pos });
  };
  document.getElementById('select-slice-v-axis').addEventListener('change', updateVerticalSlice);
  document.getElementById('range-slice-v').addEventListener('input', updateVerticalSlice);

  // 우측 인스펙터 이벤트 위임
  const inspBox = document.getElementById('inspector-container');

  inspBox.addEventListener('click', (e) => {
    const entity = findEntity(state.selection);
    if (!entity) return;

    const actBtn = e.target.closest('[data-act]');
    if (actBtn) {
      const act = actBtn.dataset.act;
      if (act === 'rotate45') {
        pushUndoSnapshot();
        entity.rotation = (((Number(entity.rotation) || 0) + 45 + 180) % 360) - 180;
        solver.markGeometryDirty();
        scene3d.syncScene(state);
        syncInspectorCoordsInPlace(entity);
        renderHierarchyList();
      } else if (act === 'duplicate') {
        duplicateSelected();
      } else if (act === 'delete') {
        deleteSelected();
      } else if (act === 'open-swap-modal' && state.selection.type === 'ac') {
        openCommercialAcModal(entity.id);
      } else if (act === 'fit-ceiling' && state.selection.type === 'partition') {
        pushUndoSnapshot();
        entity.h = Number(Math.max(0.3, state.room.height - (Number(entity.y) || 0)).toFixed(2));
        solver.markGeometryDirty();
        scene3d.syncScene(state);
        renderInspector(true);
        renderHierarchyList();
      } else if (act === 'ac-flush-ceiling' && state.selection.type === 'ac') {
        pushUndoSnapshot();
        const spec = getAcSpec(entity.modelId);
        entity.y = Number((state.room.height - spec.dimensions.h).toFixed(2));
        scene3d.syncScene(state);
        syncInspectorCoordsInPlace(entity);
        renderHierarchyList();
      } else if (act === 'ac-drop-ceiling' && state.selection.type === 'ac') {
        pushUndoSnapshot();
        const spec = getAcSpec(entity.modelId);
        entity.y = Number(Math.max(1.4, state.room.height - spec.dimensions.h - 0.7).toFixed(2));
        scene3d.syncScene(state);
        syncInspectorCoordsInPlace(entity);
        renderHierarchyList();
      }
      return;
    }

    const wallBtn = e.target.closest('[data-wall-snap]');
    if (wallBtn && state.selection.type === 'ac') {
      const spec = getAcSpec(entity.modelId);
      const off = Number((spec.dimensions.d * 0.5 + 0.03).toFixed(2));
      snapEntityToWallSide(entity, wallBtn.dataset.wallSnap, off);
      return;
    }

    const envWallBtn = e.target.closest('[data-env-wall]');
    if (envWallBtn && state.selection.type === 'env') {
      snapEntityToWallSide(entity, envWallBtn.dataset.envWall, 0.08);
    }
  });

  inspBox.addEventListener('change', (e) => {
    if (e.target.id === 'insp-ac-model-select' && state.selection?.type === 'ac') {
      swapPlacedAcModel(state.selection.id, e.target.value);
    }
  });

  inspBox.addEventListener('input', (e) => {
    const entity = findEntity(state.selection);
    if (!entity) return;
    const t = e.target;
    if (t.id === 'insp-ac-model-select') return;
    const r = state.room;

    if (t.id === 'insp-x') entity.x = clamp(Number(t.value) || 0.2, 0.08, r.width - 0.08);
    else if (t.id === 'insp-z') entity.z = clamp(Number(t.value) || 0.2, 0.08, r.depth - 0.08);
    else if (t.id === 'insp-y') entity.y = clamp(Number(t.value) || 0, 0, r.height - 0.06);
    else if (t.id === 'insp-rotation' || t.id === 'insp-rotation-range') {
      entity.rotation = Number(t.value) || 0;
      syncInspectorCoordsInPlace(entity);
    } else if (t.id === 'insp-ac-enabled') entity.enabled = t.checked;
    else if (t.id === 'insp-ac-target') entity.targetTemp = clamp(Number(t.value) || 24, 16, 30);
    else if (t.id === 'insp-ac-fan') entity.fanMode = t.value;
    else if (t.id === 'insp-ac-pitch') {
      entity.vanePitch = Number(t.value);
      const lbl = document.getElementById('insp-pitch-label');
      if (lbl) lbl.textContent = `${entity.vanePitch}°`;
    } else if (t.id === 'insp-ac-swing-yaw') entity.swingYaw = t.checked;
    else if (t.id === 'insp-ac-swing-pitch') entity.swingPitch = t.checked;
    else if (t.id === 'insp-ac-watts') entity.coolingWatts = clamp(Number(t.value) || 2300, 500, 60000);
    else if (t.id === 'insp-ac-cmm') entity.airflowCMM = clamp(Number(t.value) || 10, 2, 120);
    else if (t.id === 'insp-env-w') entity.w = clamp(Number(t.value) || 1.0, 0.2, 20.0);
    else if (t.id === 'insp-env-d') entity.d = clamp(Number(t.value) || 0.2, 0.06, 20.0);
    else if (t.id === 'insp-env-h') {
      entity.h = clamp(Number(t.value) || 0.4, 0.06, Math.max(0.2, r.height - 0.4));
      if (entity.mount === 'ceiling') {
        entity.y = Number((r.height - entity.h).toFixed(2));
      }
      const clearEl = document.getElementById('insp-clear-ceil');
      if (clearEl) clearEl.textContent = `${Math.max(0.4, r.height - entity.h).toFixed(2)}m`;
    } else if (t.id === 'insp-env-heat') {
      entity.heatWatts = clamp(Number(t.value) || 0, 0, 10000);
    } else if (t.id === 'insp-part-mat') {
      entity.material = t.value;
      entity.permeability = t.value === 'louver' ? 0.38 : 0.0;
      const permEl = document.getElementById('insp-part-perm');
      if (permEl) permEl.value = Math.round(entity.permeability * 100);
    } else if (t.id === 'insp-part-perm') {
      entity.permeability = clamp((Number(t.value) || 0) / 100, 0, 0.85);
    } else if (t.id === 'insp-part-w') entity.w = clamp(Number(t.value) || 1.0, 0.25, 20.0);
    else if (t.id === 'insp-part-h') entity.h = clamp(Number(t.value) || 1.5, 0.25, r.height);
    else if (t.id === 'insp-part-t') entity.t = clamp(Number(t.value) || 0.08, 0.04, 0.8);
    else if (t.id === 'insp-obs-w') entity.w = clamp(Number(t.value) || 0.8, 0.2, 15.0);
    else if (t.id === 'insp-obs-d') entity.d = clamp(Number(t.value) || 0.8, 0.2, 15.0);
    else if (t.id === 'insp-obs-h') entity.h = clamp(Number(t.value) || 0.8, 0.2, r.height);
    else if (t.id === 'insp-obs-heat') entity.heatWatts = clamp(Number(t.value) || 0, 0, 8000);

    solver.markGeometryDirty();
    scene3d.syncScene(state);
    renderHierarchyList();
    updateSelectionQuickBar();
    updateAnalyticsUI();
  });

  // 설계 JSON 저장 / 불러오기 (데스크톱 & 안드로이드 Web Share 호환)
  document.getElementById('btn-export-json').addEventListener('click', async () => {
    const payload = {
      version: 3,
      exportedAt: new Date().toISOString(),
      customAcModels: AC_CATALOG.filter((m) => m.isCustom),
      room: state.room,
      acs: state.acs,
      envElements: state.envElements,
      partitions: state.partitions,
      obstacles: state.obstacles,
    };
    const jsonStr = JSON.stringify(payload, null, 2);
    const filename = `room-cooling-layout-${state.room.width}x${state.room.depth}x${state.room.height}m.json`;

    if (/Android/i.test(navigator.userAgent) && navigator.canShare) {
      try {
        const file = new File([jsonStr], filename, { type: 'application/json' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ title: filename, files: [file] });
          return;
        }
      } catch {
        // 공유 취소 시 일반 다운로드로 폴백
      }
    }

    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  });

  const fileInput = document.getElementById('input-import-file');
  document.getElementById('btn-import-json').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed.customAcModels)) {
        for (const cm of parsed.customAcModels) {
          if (!AC_CATALOG.some((x) => x.modelId === cm.modelId)) {
            AC_CATALOG.unshift(cm);
          }
        }
        renderAcCatalog();
      }
      if (parsed.room && Array.isArray(parsed.acs)) {
        pushUndoSnapshot();
        state.room = {
          humidity: 60,
          roofLoad: 'mid',
          ventilation: 'normal',
          ...parsed.room,
        };
        state.acs = parsed.acs;
        state.envElements = Array.isArray(parsed.envElements) ? parsed.envElements : [];
        state.partitions = Array.isArray(parsed.partitions) ? parsed.partitions : [];
        state.obstacles = Array.isArray(parsed.obstacles) ? parsed.obstacles : [];
        state.selection = null;
        setDrawWallMode(false);
        syncRoomFormFromState();
        solver.configureRoom(state.room);
        solver.voxelizeScene(state.partitions, state.obstacles, state.envElements);
        scene3d.syncScene(state);
        scene3d.setSelection(null);
        renderInspector(true);
        renderHierarchyList();
        updateSelectionQuickBar();
        updateEmptyAcCallout();
        updateAnalyticsUI();
      }
    } catch (err) {
      console.error('설계 파일 불러오기 오류:', err);
    }
    fileInput.value = '';
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !document.getElementById('commercial-ac-modal').hidden) {
      closeCommercialAcModal();
      return;
    }

    if (e.key === 'Escape' && state.drawWallActive) {
      setDrawWallMode(false);
      return;
    }

    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      performUndo();
      return;
    }
    if (
      (e.ctrlKey || e.metaKey) &&
      (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))
    ) {
      e.preventDefault();
      performRedo();
      return;
    }

    if (e.key === 'r' || e.key === 'R') {
      const entity = findEntity(state.selection);
      if (entity) {
        pushUndoSnapshot();
        entity.rotation = (((Number(entity.rotation) || 0) + 45 + 180) % 360) - 180;
        solver.markGeometryDirty();
        scene3d.syncScene(state);
        syncInspectorCoordsInPlace(entity);
        renderHierarchyList();
      }
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      if (state.selection) {
        e.preventDefault();
        deleteSelected();
      }
    } else if (e.key === 'Escape') {
      state.selection = null;
      scene3d.setSelection(null);
      renderInspector(true);
      renderHierarchyList();
      updateSelectionQuickBar();
    } else if (e.code === 'Space') {
      e.preventDefault();
      playBtn.click();
    }
  });

  window.addEventListener('resize', () => scene3d.resize());
}

function snapEntityToWallSide(entity, side, off) {
  pushUndoSnapshot();
  const r = state.room;
  if (side === 'north') {
    entity.z = off;
    entity.rotation = 0;
  } else if (side === 'south') {
    entity.z = Number((r.depth - off).toFixed(2));
    entity.rotation = 180;
  } else if (side === 'west') {
    entity.x = off;
    entity.rotation = 90;
  } else if (side === 'east') {
    entity.x = Number((r.width - off).toFixed(2));
    entity.rotation = -90;
  }
  solver.markGeometryDirty();
  scene3d.syncScene(state);
  syncInspectorCoordsInPlace(entity);
  renderHierarchyList();
}

function duplicateSelected() {
  const sel = state.selection;
  const entity = findEntity(sel);
  if (!sel || !entity) return;
  pushUndoSnapshot();

  const copy = structuredClone(entity);
  copy.id = uid(sel.type);
  copy.x = Number(clamp(copy.x + 0.5, 0.2, state.room.width - 0.2).toFixed(2));
  copy.z = Number(clamp(copy.z + 0.5, 0.2, state.room.depth - 0.2).toFixed(2));
  if (copy.name) copy.name = `${copy.name} (복사)`;

  if (sel.type === 'ac') state.acs.push(copy);
  else if (sel.type === 'env') state.envElements.push(copy);
  else if (sel.type === 'partition') state.partitions.push(copy);
  else if (sel.type === 'obstacle') state.obstacles.push(copy);

  state.selection = { type: sel.type, id: copy.id };
  solver.markGeometryDirty();
  scene3d.syncScene(state);
  scene3d.setSelection(state.selection);
  renderInspector(true);
  renderHierarchyList();
  updateSelectionQuickBar();
  updateEmptyAcCallout();
}

function deleteSelected() {
  const sel = state.selection;
  if (!sel) return;
  pushUndoSnapshot();
  if (sel.type === 'ac') state.acs = state.acs.filter((a) => a.id !== sel.id);
  else if (sel.type === 'env') state.envElements = state.envElements.filter((e) => e.id !== sel.id);
  else if (sel.type === 'partition') state.partitions = state.partitions.filter((p) => p.id !== sel.id);
  else if (sel.type === 'obstacle') state.obstacles = state.obstacles.filter((o) => o.id !== sel.id);

  state.selection = null;
  solver.markGeometryDirty();
  scene3d.syncScene(state);
  scene3d.setSelection(null);
  renderInspector(true);
  renderHierarchyList();
  updateSelectionQuickBar();
  updateEmptyAcCallout();
  updateAnalyticsUI();
}

/* ===================== 메인 시뮬레이션 & 렌더 루프 ===================== */

let lastFrameTime = performance.now();
let uiAccTimer = 0;

function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, (now - lastFrameTime) / 1000);
  lastFrameTime = now;

  if (state.isPlaying) {
    solver.step(
      dt,
      state.speedMultiplier,
      state.acs,
      state.partitions,
      state.obstacles,
      state.envElements
    );
  }

  scene3d.updateThermalVisuals(dt, state, state.isPlaying);
  scene3d.render();

  uiAccTimer += dt;
  if (uiAccTimer >= 0.3) {
    uiAccTimer = 0;
    updateAnalyticsUI();
  }
}

initStaticDropdownsAndCatalogs();
bindEvents();
loadTemplate('apt-living-kitchen');
isBooting = false;
updateUndoRedoButtons();
requestAnimationFrame(animate);
