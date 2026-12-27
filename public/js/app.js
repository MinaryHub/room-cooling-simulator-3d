import {
  CEILING_HEIGHT_PRESETS,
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
};

const solver = new CoolingCFDSolver();
const canvasMount = document.getElementById('canvas-mount');

let renderedInspectorKey = '';

const scene3d = new RoomCoolingScene3D(canvasMount, solver, {
  onSelect(sel) {
    state.selection = sel;
    renderInspector(true);
    renderHierarchyList();
  },
  onItemMoved(sel, patch) {
    const target = findEntity(sel);
    if (!target) return;
    Object.assign(target, patch);
    solver.markGeometryDirty();
    syncInspectorCoordsInPlace(target);
    renderHierarchyList();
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

function findEntity(sel) {
  if (!sel) return null;
  if (sel.type === 'ac') return state.acs.find((a) => a.id === sel.id) || null;
  if (sel.type === 'env') return state.envElements.find((e) => e.id === sel.id) || null;
  if (sel.type === 'partition') return state.partitions.find((p) => p.id === sel.id) || null;
  if (sel.type === 'obstacle') return state.obstacles.find((o) => o.id === sel.id) || null;
  return null;
}

/* ===================== 초기 드롭다운 및 카탈로그 렌더링 ===================== */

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

  // 빠른 층고 프리셋 칩
  const ceilChips = document.getElementById('ceiling-preset-chips');
  ceilChips.innerHTML = CEILING_HEIGHT_PRESETS.map(
    (p) =>
      `<button type="button" class="preset-chip" data-ceil-h="${p.height}">${p.label}</button>`
  ).join('');

  // 공간 템플릿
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

  document.getElementById('room-summary-badge').textContent = `${r.width.toFixed(1)} × ${r.depth.toFixed(1)} × 층고 ${r.height.toFixed(2)}m · ${areaM2.toFixed(1)}m² (${pyeong.toFixed(1)}평)`;
}

/* ===================== 카탈로그 렌더링 및 요소 배치 ===================== */

function renderAcCatalog() {
  const listEl = document.getElementById('ac-catalog-list');
  const items = AC_CATALOG.filter(
    (m) => state.acFilter === 'all' || m.category === state.acFilter
  );

  listEl.innerHTML = items
    .map(
      (ac) => `
      <article class="catalog-item">
        <div class="catalog-top">
          <div>
            <div class="catalog-brand">${ac.brand} · ${ac.categoryLabel}${ac.isCustom ? ' [사용자 등록]' : ''}</div>
            <h3 class="catalog-name">${ac.name}</h3>
          </div>
          <span class="tag-badge">${ac.recommendedPyeong}평형</span>
        </div>
        <div class="spec-meta">
          <span>냉방 ${ac.coolingWatts.toLocaleString()}W</span>
          <span>풍량 ${ac.airflowCMM}CMM</span>
          <span>전력 ${ac.powerKW}kW</span>
        </div>
        <p class="catalog-desc">${ac.description}</p>
        <div class="catalog-action-row">
          <button type="button" class="btn btn-primary btn-sm" data-add-ac="${ac.modelId}">
            + 공간에 배치
          </button>
        </div>
      </article>`
    )
    .join('');
}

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
        <div class="catalog-action-row">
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
        <div class="catalog-action-row">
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
        <div class="catalog-action-row">
          <button type="button" class="btn btn-sm" data-add-obstacle="${o.kind}">
            + 장애물 추가
          </button>
        </div>
      </article>`
  ).join('');
}

function addAirConditioner(modelId) {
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
    rotation = 155;
  } else if (spec.mountType === 'ceiling' || spec.mountType === 'ceiling-suspended') {
    x = clamp(r.width * 0.46 + ((state.acs.length % 3) - 1) * 1.1, 0.8, r.width - 0.8);
    z = clamp(r.depth * 0.52, 0.8, r.depth - 0.8);
    if (isPointOutsideRoom(r, x, z)) {
      z = clamp(r.depth * 0.72, 0.8, r.depth - 0.8);
    }
    const drop = spec.mountType === 'ceiling-suspended' ? Math.min(0.65, r.height * 0.2) : 0;
    y = Number(Math.max(1.2, r.height - spec.dimensions.h - drop).toFixed(2));
    rotation = 0;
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
}

function addEnvElement(envKind) {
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
    // 기본 전면(남향) 또는 우측 벽면에 깔끔하게 밀착 배치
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
  updateAnalyticsUI();
}

function addPartition(presetId) {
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
}

function addObstacle(kind) {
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
}

/* ===================== 배치 목록 (Hierarchy) ===================== */

function renderHierarchyList() {
  const container = document.getElementById('scene-hierarchy-list');
  const rows = [];

  for (const ac of state.acs) {
    const spec = getAcSpec(ac.modelId);
    const isSel = state.selection?.type === 'ac' && state.selection?.id === ac.id;
    rows.push(`
      <div class="hierarchy-row ${isSel ? 'selected' : ''}" data-sel-type="ac" data-sel-id="${ac.id}">
        <div class="hierarchy-info">
          <span class="hierarchy-title">[에어컨] ${spec.shortName}</span>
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
    container.innerHTML = `<div class="empty-inspector">배치된 요소가 없습니다. 좌측 탭에서 에어컨·환경 요소·칸막이를 추가해 보세요.</div>`;
  } else {
    container.innerHTML = rows.join('');
  }
}

/* ===================== 우측 선택 객체 정밀 인스펙터 ===================== */

function syncInspectorCoordsInPlace(entity) {
  const ix = document.getElementById('insp-x');
  const iz = document.getElementById('insp-z');
  const iy = document.getElementById('insp-y');
  const irot = document.getElementById('insp-rotation');
  const irotRange = document.getElementById('insp-rotation-range');
  if (ix && document.activeElement !== ix) ix.value = entity.x;
  if (iz && document.activeElement !== iz) iz.value = entity.z;
  if (iy && document.activeElement !== iy) iy.value = entity.y;
  if (irot && document.activeElement !== irot) irot.value = entity.rotation;
  if (irotRange && document.activeElement !== irotRange) irotRange.value = entity.rotation;
}

function renderInspector(forceRebuild = false) {
  const box = document.getElementById('inspector-container');
  const sel = state.selection;
  const entity = findEntity(sel);

  if (!sel || !entity) {
    renderedInspectorKey = '';
    box.innerHTML = `
      <div class="empty-inspector">
        3D 화면에서 에어컨, 환경 요소(창문·단내림천장·문), 칸막이, 장애물을 클릭하면 위치·설치 높이·치수·풍향을 정밀 조절할 수 있습니다.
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
          <span class="catalog-brand">${spec.brand} · ${spec.categoryLabel}</span>
          <h3 class="inspector-title">${spec.name}</h3>
        </div>
        <div class="inspector-tools">
          <button type="button" class="btn btn-sm" data-act="rotate45" title="45° 회전">↻ 45°</button>
          <button type="button" class="btn btn-sm" data-act="duplicate">복제</button>
          <button type="button" class="btn btn-danger btn-sm" data-act="delete">삭제</button>
        </div>
      </div>

      <label class="toggle-line">
        <span style="font-weight: 600;">전원 가동 상태</span>
        <input id="insp-ac-enabled" type="checkbox" ${entity.enabled ? 'checked' : ''} />
      </label>

      <div class="grid-2col" style="margin: 8px 0;">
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
          <span>상하 토출 풍향 각도 (-하향 / +상향)</span>
          <span id="insp-pitch-label" class="field-unit-val">${entity.vanePitch}°</span>
        </div>
        <input id="insp-ac-pitch" type="range" min="-72" max="40" step="2" value="${entity.vanePitch}" />
      </div>

      <div class="grid-2col" style="margin-bottom: 8px;">
        <label class="toggle-line">
          <span>좌우 스윙 회전</span>
          <input id="insp-ac-swing-yaw" type="checkbox" ${entity.swingYaw ? 'checked' : ''} />
        </label>
        <label class="toggle-line">
          <span>상하 스윙 회전</span>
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
              <span class="field-label-line"><span>천장 설치 높이 빠른 정렬 (현수봉 자동 표시)</span></span>
              <div class="grid-2col" style="gap: 6px;">
                <button type="button" class="btn btn-sm" data-act="ac-flush-ceiling">천장면(${r.height}m) 밀착</button>
                <button type="button" class="btn btn-sm" data-act="ac-drop-ceiling">0.7m 현수 하강 설치</button>
              </div>
            </div>`
          : ''
      }

      <div class="grid-3col" style="margin-top: 8px;">
        <div class="field-row">
          <label class="field-label-line" for="insp-x"><span>가로 X(m)</span></label>
          <input id="insp-x" type="number" class="num-input" min="0.1" max="${r.width}" step="0.05" value="${entity.x}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-z"><span>세로 Z(m)</span></label>
          <input id="insp-z" type="number" class="num-input" min="0.1" max="${r.depth}" step="0.05" value="${entity.z}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-y"><span>설치높이 Y(m)</span></label>
          <input id="insp-y" type="number" class="num-input" min="0" max="${maxAcY}" step="0.05" value="${entity.y}" />
        </div>
      </div>

      <div class="field-row" style="margin-top: 8px;">
        <div class="field-label-line">
          <span>수평 설치 방향 (회전 각도)</span>
        </div>
        <div class="dim-input-pair">
          <input id="insp-rotation-range" type="range" min="-180" max="180" step="5" value="${entity.rotation}" />
          <input id="insp-rotation" type="number" class="num-input" min="-360" max="360" step="5" value="${entity.rotation}" />
        </div>
      </div>

      <div class="grid-2col" style="margin-top: 8px;">
        <div class="field-row">
          <label class="field-label-line" for="insp-ac-watts"><span>정격 냉방능력(W)</span></label>
          <input id="insp-ac-watts" type="number" class="num-input" min="600" max="50000" step="100" value="${ratedW}" />
        </div>
        <div class="field-row">
          <label class="field-label-line" for="insp-ac-cmm"><span>최대 풍량(CMM)</span></label>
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
          ? `<div class="capacity-banner over" style="margin-bottom: 9px; padding: 7px 10px;">
              전체 층고 <strong>${r.height.toFixed(2)}m</strong> − 단차 두께 <strong>${entity.h.toFixed(2)}m</strong> = 이 구역 유효 천장고 <strong id="insp-clear-ceil">${clearCeilingH}m</strong>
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

      <div class="grid-3col" style="margin-top: 8px;">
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

      <div class="grid-2col" style="margin-top: 8px;">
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

      <div class="grid-2col" style="margin-bottom: 8px;">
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

      <div style="margin: 6px 0 8px; display: flex; justify-content: flex-end;">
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

      <div class="field-row" style="margin-top: 8px;">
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

      <div class="grid-3col" style="margin-top: 8px;">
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

      <div class="grid-2col" style="margin-top: 8px;">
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
  document.getElementById('metric-comfort-delta').textContent = `초기 대비 ${delta >= 0 ? '+' : ''}${delta.toFixed(1)}°C`;

  document.getElementById('metric-humidity').textContent = `${Math.round(m.humidity)}%`;
  document.getElementById('metric-ceiling-temp').textContent = `천장부 ${m.ceilingTemp.toFixed(1)}° · 최저 ${m.minTemp.toFixed(1)}°`;

  document.getElementById('metric-uniformity').textContent = `${m.uniformity}%`;
  document.getElementById('metric-deadzone').textContent = `미냉방 사각지대 ${m.deadZoneRatio}%`;

  document.getElementById('metric-power-kw').textContent = `${solver.currentPowerKW.toFixed(2)} kW`;
  document.getElementById('metric-energy-kwh').textContent = `누적 ${solver.cumulativeKWh.toFixed(3)} kWh`;

  const banner = document.getElementById('capacity-assessment-banner');
  banner.className = 'capacity-banner';
  if (m.capacityStatus === 'none') {
    banner.classList.add('under');
    banner.textContent = `가동 중인 에어컨 없음 · 현재 층고·환경 기준 권장 냉방능력 약 ${m.recommendedWatts.toLocaleString()}W`;
  } else if (m.capacityStatus === 'under') {
    banner.classList.add('under');
    banner.textContent = `냉방 용량 부족 주의 · 권장 ${m.recommendedWatts.toLocaleString()}W 대비 현재 ${m.installedWatts.toLocaleString()}W (보조 에어컨 추가 권장)`;
  } else if (m.capacityStatus === 'over') {
    banner.classList.add('over');
    banner.textContent = `냉방 용량 여유 · 권장 ${m.recommendedWatts.toLocaleString()}W 대비 설비 ${m.installedWatts.toLocaleString()}W 급속 냉방 가능`;
  } else {
    banner.classList.add('adequate');
    banner.textContent = `설비 용량 적정 · 권장 ${m.recommendedWatts.toLocaleString()}W 대비 현재 ${m.installedWatts.toLocaleString()}W 균형 설계`;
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
          occ.feltTemp <= 25.5 ? '쾌적' : occ.feltTemp <= 27.5 ? '보통' : '더움(사각지대)';
        return `
          <div class="occupant-row">
            <span>${occ.name} (${status})</span>
            <span class="occupant-temp" style="color: rgb(${r},${g},${b});">
              체감 ${occ.feltTemp.toFixed(1)}°C · ${occ.windSpeed.toFixed(1)}m/s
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
  const padL = 28;
  const padR = 8;
  const padT = 8;
  const padB = 16;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const yOf = (temp) => padT + (1 - clamp((temp - minY) / (maxY - minY), 0, 1)) * plotH;

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
  ctx.fillStyle = 'rgba(148, 163, 184, 0.65)';
  ctx.font = '10px monospace';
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
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = 'rgba(45, 212, 191, 0.65)';
  ctx.beginPath();
  ctx.moveTo(padL, targetY);
  ctx.lineTo(W - padR, targetY);
  ctx.stroke();
  ctx.restore();

  if (hist.length < 2) return;
  const tMin = hist[0].t;
  const tMax = Math.max(tMin + 10, hist[hist.length - 1].t);

  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 2;
  ctx.beginPath();
  hist.forEach((pt, idx) => {
    const px = padL + ((pt.t - tMin) / (tMax - tMin)) * plotW;
    const py = yOf(pt.comfortTemp);
    if (idx === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.stroke();

  ctx.fillStyle = 'rgba(148, 163, 184, 0.6)';
  ctx.fillText(formatClock(tMin), padL, H - 2);
  ctx.fillText(formatClock(tMax), W - 36, H - 2);
}

/* ===================== 이벤트 바인딩 ===================== */

function bindEvents() {
  // 좌측 5개 탭 전환
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetTab = btn.dataset.tab;
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.tab-pane').forEach((pane) => {
        pane.classList.toggle('active', pane.id === `tab-pane-${targetTab}`);
      });
    });
  });

  // 시뮬레이션 컨트롤
  const playBtn = document.getElementById('btn-play-pause');
  playBtn.addEventListener('click', () => {
    state.isPlaying = !state.isPlaying;
    playBtn.textContent = state.isPlaying ? '⏸ 일시정지' : '▶ 냉방 시작';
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

  // 방 치수 & 천장 높이 변경 적용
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

  const bindPair = (rangeId, numId, prop, min, max) => {
    const rangeEl = document.getElementById(rangeId);
    const numEl = document.getElementById(numId);
    rangeEl.addEventListener('input', () => {
      const prevH = state.room.height;
      const v = clamp(Number(rangeEl.value) || min, min, max);
      numEl.value = v;
      state.room[prop] = v;
      applyRoomGeometryChange(prevH);
    });
    numEl.addEventListener('change', () => {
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

  // 빠른 층고 프리셋 칩 클릭
  document.getElementById('ceiling-preset-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-ceil-h]');
    if (!chip) return;
    const prevH = state.room.height;
    const h = Number(chip.dataset.ceilH);
    state.room.height = h;
    document.getElementById('range-room-height').value = h;
    document.getElementById('input-room-height').value = h;
    applyRoomGeometryChange(prevH);
  });

  // 공간·천장 탭에서 바로 단내림 천장 / 들보 추가
  document.getElementById('btn-quick-ceiling-drop').addEventListener('click', () =>
    addEnvElement('ceiling-drop')
  );
  document.getElementById('btn-quick-ceiling-beam').addEventListener('click', () =>
    addEnvElement('ceiling-beam')
  );

  document.getElementById('select-room-shape').addEventListener('change', (e) => {
    state.room.shape = e.target.value;
    document.getElementById('lshape-cut-fields').style.display =
      state.room.shape === 'l-shape' ? 'block' : 'none';
    applyRoomGeometryChange();
  });

  document.getElementById('input-cut-width').addEventListener('change', (e) => {
    state.room.cutWidth = clamp(Number(e.target.value) || 2.0, 0.6, state.room.width - 1.0);
    e.target.value = state.room.cutWidth;
    applyRoomGeometryChange();
  });

  document.getElementById('input-cut-depth').addEventListener('change', (e) => {
    state.room.cutDepth = clamp(Number(e.target.value) || 1.8, 0.6, state.room.depth - 1.0);
    e.target.value = state.room.cutDepth;
    applyRoomGeometryChange();
  });

  // 환경 탭: 온도 / 습도 / 지붕 / 단열 / 환기 / 창문
  document.getElementById('input-initial-temp').addEventListener('change', (e) => {
    state.room.initialTemp = clamp(Number(e.target.value) || 31, 18, 42);
    e.target.value = state.room.initialTemp;
    solver.room.initialTemp = state.room.initialTemp;
    solver.resetSimulation();
    solver.voxelizeScene(state.partitions, state.obstacles, state.envElements);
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

  // 커스텀 에어컨 직접 만들기 빌더
  const customBox = document.getElementById('custom-ac-builder');
  document.getElementById('btn-toggle-custom-ac').addEventListener('click', () => {
    customBox.style.display = customBox.style.display === 'none' ? 'block' : 'none';
  });
  document.getElementById('btn-close-custom-ac').addEventListener('click', () => {
    customBox.style.display = 'none';
  });

  // 설치 형태나 평형 변경 시 현실적인 외형 치수 및 냉방능력 추천값 자동 갱신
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
    document.querySelectorAll('#ac-filter-bar .filter-chip').forEach((c) =>
      c.classList.toggle('active', c.dataset.filter === 'all')
    );
    renderAcCatalog();
    addAirConditioner(created.modelId);
    customBox.style.display = 'none';
  });

  // 에어컨 필터 & 배치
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

  // 배치 목록 클릭 선택 & 전체 비우기
  document.getElementById('scene-hierarchy-list').addEventListener('click', (e) => {
    const row = e.target.closest('[data-sel-type]');
    if (!row) return;
    state.selection = { type: row.dataset.selType, id: row.dataset.selId };
    scene3d.setSelection(state.selection);
    renderInspector(true);
    renderHierarchyList();
  });

  document.getElementById('btn-clear-objects').addEventListener('click', () => {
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
    updateAnalyticsUI();
  });

  // 3D 시각화 레이어 토글
  const bindVisBtn = (btnId, optKey, extraFn) => {
    const btn = document.getElementById(btnId);
    btn.addEventListener('click', () => {
      const next = !btn.classList.contains('active');
      btn.classList.toggle('active', next);
      if (optKey) scene3d.setVisOptions({ [optKey]: next });
      if (extraFn) extraFn(next);
    });
  };

  bindVisBtn('btn-vis-particles', 'particles');
  bindVisBtn('btn-vis-slice-y', 'sliceY', (on) => {
    document.getElementById('row-slice-y').style.display = on ? 'flex' : 'none';
  });
  bindVisBtn('btn-vis-slice-v', 'sliceVertical', (on) => {
    document.getElementById('row-slice-v').style.display = on ? 'flex' : 'none';
  });
  bindVisBtn('btn-vis-volume', 'volume', (on) => {
    document.getElementById('row-vol-mode').style.display = on ? 'flex' : 'none';
  });
  bindVisBtn('btn-vis-vectors', 'vectors');
  bindVisBtn('btn-vis-ceiling', 'ceiling');
  bindVisBtn('btn-vis-rulers', 'rulers');
  bindVisBtn('btn-vis-snap', null, (on) => scene3d.setSnapEnabled(on));
  bindVisBtn('btn-vis-probe', null, (on) => {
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
    document.getElementById('val-slice-v').textContent = `${axis.toUpperCase()}축 ${Math.round(pos * 100)}%`;
    scene3d.setVisOptions({ sliceVerticalAxis: axis, sliceVerticalPos: pos });
  };
  document.getElementById('select-slice-v-axis').addEventListener('change', updateVerticalSlice);
  document.getElementById('range-slice-v').addEventListener('input', updateVerticalSlice);

  document.getElementById('chk-vol-hot-only').addEventListener('change', (e) => {
    scene3d.setVisOptions({ volumeHotOnly: e.target.checked });
  });

  // 우측 인스펙터 이벤트 위임
  const inspBox = document.getElementById('inspector-container');

  inspBox.addEventListener('click', (e) => {
    const entity = findEntity(state.selection);
    if (!entity) return;

    const actBtn = e.target.closest('[data-act]');
    if (actBtn) {
      const act = actBtn.dataset.act;
      if (act === 'rotate45') {
        entity.rotation = (((Number(entity.rotation) || 0) + 45 + 180) % 360) - 180;
        solver.markGeometryDirty();
        scene3d.syncScene(state);
        syncInspectorCoordsInPlace(entity);
        renderHierarchyList();
      } else if (act === 'duplicate') {
        duplicateSelected();
      } else if (act === 'delete') {
        deleteSelected();
      } else if (act === 'fit-ceiling' && state.selection.type === 'partition') {
        entity.h = Number(Math.max(0.3, state.room.height - (Number(entity.y) || 0)).toFixed(2));
        solver.markGeometryDirty();
        scene3d.syncScene(state);
        renderInspector(true);
        renderHierarchyList();
      } else if (act === 'ac-flush-ceiling' && state.selection.type === 'ac') {
        const spec = getAcSpec(entity.modelId);
        entity.y = Number((state.room.height - spec.dimensions.h).toFixed(2));
        scene3d.syncScene(state);
        syncInspectorCoordsInPlace(entity);
        renderHierarchyList();
      } else if (act === 'ac-drop-ceiling' && state.selection.type === 'ac') {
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

  inspBox.addEventListener('input', (e) => {
    const entity = findEntity(state.selection);
    if (!entity) return;
    const t = e.target;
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
    updateAnalyticsUI();
  });

  // 설계 JSON 저장 / 불러오기 (커스텀 에어컨 모델 포함)
  document.getElementById('btn-export-json').addEventListener('click', () => {
    const payload = {
      version: 2,
      exportedAt: new Date().toISOString(),
      customAcModels: AC_CATALOG.filter((m) => m.isCustom),
      room: state.room,
      acs: state.acs,
      envElements: state.envElements,
      partitions: state.partitions,
      obstacles: state.obstacles,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `room-cooling-layout-${state.room.width}x${state.room.depth}x${state.room.height}m.json`;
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
        syncRoomFormFromState();
        solver.configureRoom(state.room);
        solver.voxelizeScene(state.partitions, state.obstacles, state.envElements);
        scene3d.syncScene(state);
        scene3d.setSelection(null);
        renderInspector(true);
        renderHierarchyList();
        updateAnalyticsUI();
      }
    } catch (err) {
      console.error('설계 파일 불러오기 오류:', err);
    }
    fileInput.value = '';
  });

  // 단축키
  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

    if (e.key === 'r' || e.key === 'R') {
      const entity = findEntity(state.selection);
      if (entity) {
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
    } else if (e.code === 'Space') {
      e.preventDefault();
      playBtn.click();
    }
  });

  window.addEventListener('resize', () => scene3d.resize());
}

function snapEntityToWallSide(entity, side, off) {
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
}

function deleteSelected() {
  const sel = state.selection;
  if (!sel) return;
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
requestAnimationFrame(animate);
