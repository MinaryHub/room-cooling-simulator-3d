import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  getAcSpec,
  isPointOutsideRoom,
} from './catalog.js';
import { temperatureToRGB } from './cfd-solver.js';

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function createRadialSpriteTexture() {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(
    size / 2,
    size / 2,
    2,
    size / 2,
    size / 2,
    size / 2
  );
  grad.addColorStop(0.0, 'rgba(255,255,255,1.0)');
  grad.addColorStop(0.4, 'rgba(255,255,255,0.68)');
  grad.addColorStop(1.0, 'rgba(255,255,255,0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  return new THREE.CanvasTexture(canvas);
}

function createFloorTileTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#1e2430';
  ctx.fillRect(0, 0, size, size);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, size - 2, size - 2);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.02)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(size / 2, 0);
  ctx.lineTo(size / 2, size);
  ctx.moveTo(0, size / 2);
  ctx.lineTo(size, size / 2);
  ctx.stroke();

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

function makeTextBadgeSprite(
  text,
  bgColor = 'rgba(15, 23, 36, 0.88)',
  borderColor = 'rgba(148, 163, 184, 0.45)',
  textColor = '#f1f5f9',
  scaleW = 1.08,
  scaleH = 0.34
) {
  const canvas = document.createElement('canvas');
  canvas.width = 340;
  canvas.height = 104;
  const tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthTest: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(scaleW, scaleH, 1);
  sprite.renderOrder = 25;

  sprite.userData.updateText = (
    newText,
    newBg = bgColor,
    newBorder = borderColor,
    newColor = textColor
  ) => {
    if (sprite.userData.lastKey === `${newText}|${newBg}`) return;
    sprite.userData.lastKey = `${newText}|${newBg}`;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const pad = 10;
    const w = canvas.width - pad * 2;
    const h = canvas.height - pad * 2;
    const r = 20;

    ctx.fillStyle = newBg;
    ctx.strokeStyle = newBorder;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(pad, pad, w, h, r);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = newColor;
    ctx.font =
      '600 28px "Pretendard", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(newText, canvas.width / 2, canvas.height / 2 + 1);
    tex.needsUpdate = true;
  };

  sprite.userData.updateText(text);
  return sprite;
}

export class RoomCoolingScene3D {
  constructor(container, solver, callbacks = {}) {
    this.container = container;
    this.solver = solver;
    this.callbacks = callbacks;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#0e131a');

    const w = Math.max(300, container.clientWidth);
    const h = Math.max(300, container.clientHeight);
    this.camera = new THREE.PerspectiveCamera(44, w / h, 0.1, 160);
    this.camera.position.set(7.5, 6.8, 8.6);

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.domElement.style.touchAction = 'none';
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.maxPolarAngle = Math.PI * 0.54;
    this.controls.minDistance = 2.0;
    this.controls.maxDistance = 45;
    this.controls.target.set(0, 1.2, 0);

    this._setupLights();

    this.roomGroup = new THREE.Group();
    this.scene.add(this.roomGroup);

    this.structureGroup = new THREE.Group();
    this.ceilingPlaneGroup = new THREE.Group();
    this.rulersGroup = new THREE.Group();
    this.entitiesGroup = new THREE.Group();
    this.visualsGroup = new THREE.Group();
    this.zoneLabelsGroup = new THREE.Group();
    this.selectionGroup = new THREE.Group();
    this.drawPreviewGroup = new THREE.Group();

    this.roomGroup.add(
      this.structureGroup,
      this.ceilingPlaneGroup,
      this.rulersGroup,
      this.entitiesGroup,
      this.visualsGroup,
      this.zoneLabelsGroup,
      this.selectionGroup,
      this.drawPreviewGroup
    );

    this.cutawayWalls = [];
    this.ceilingSlabMesh = null;
    this.interactiveRoots = [];
    this.windTargetHandles = [];
    this.entityMeshMap = new Map();
    this.acAnimTargets = [];
    this.occupantBadges = new Map();
    this.zoneBadgeMap = new Map();

    this.floorTexture = createFloorTileTexture();
    this.spriteTex = createRadialSpriteTexture();

    this.selection = null;
    this.snapEnabled = true;
    this.probeMode = false;
    this.drawPartitionPreset = null;
    this.currentState = null;
    this._lastRoomKey = '';

    this.visOptions = {
      particles: true,
      sliceY: true,
      sliceYHeight: 1.05,
      zoneLabels: true,
      sliceVertical: false,
      sliceVerticalAxis: 'x',
      sliceVerticalPos: 0.5,
      volume: false,
      volumeHotOnly: false,
      vectors: false,
      ceiling: true,
      rulers: true,
    };

    this._initParticles();
    this._initSlicePlanes();
    this._initVolumeAndVectors();
    this._initProbeMarker();
    this._bindPointerEvents();
  }

  _setupLights() {
    const hemi = new THREE.HemisphereLight('#dce8f7', '#1e293b', 1.08);
    this.scene.add(hemi);

    const dir = new THREE.DirectionalLight('#f8fafc', 1.25);
    dir.position.set(8, 16, 10);
    dir.castShadow = true;
    dir.shadow.mapSize.set(1024, 1024);
    dir.shadow.camera.near = 1;
    dir.shadow.camera.far = 50;
    dir.shadow.camera.left = -14;
    dir.shadow.camera.right = 14;
    dir.shadow.camera.top = 14;
    dir.shadow.camera.bottom = -14;
    dir.shadow.bias = -0.0008;
    this.scene.add(dir);

    const fill = new THREE.DirectionalLight('#7dd3fc', 0.35);
    fill.position.set(-9, 6, -7);
    this.scene.add(fill);
  }

  _initParticles() {
    this.particleCount = 2300;
    this.particlePos = new Float32Array(this.particleCount * 3);
    this.particleCol = new Float32Array(this.particleCount * 3);
    this.particleAge = new Float32Array(this.particleCount);
    this.particleMaxAge = new Float32Array(this.particleCount);

    for (let i = 0; i < this.particleCount; i++) {
      this.particleAge[i] = Math.random() * 4;
      this.particleMaxAge[i] = 2.4 + Math.random() * 3.2;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.particlePos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(this.particleCol, 3));

    const mat = new THREE.PointsMaterial({
      size: 0.13,
      map: this.spriteTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.84,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    this.particleSystem = new THREE.Points(geo, mat);
    this.particleSystem.frustumCulled = false;
    this.visualsGroup.add(this.particleSystem);
  }

  _initSlicePlanes() {
    this.sliceYCanvas = document.createElement('canvas');
    this.sliceYCanvas.width = 120;
    this.sliceYCanvas.height = 120;
    this.sliceYTex = new THREE.CanvasTexture(this.sliceYCanvas);
    this.sliceYTex.minFilter = THREE.LinearFilter;
    this.sliceYTex.magFilter = THREE.LinearFilter;

    const matY = new THREE.MeshBasicMaterial({
      map: this.sliceYTex,
      transparent: true,
      opacity: 0.64,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.sliceYMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), matY);
    this.sliceYMesh.rotation.x = -Math.PI / 2;
    this.sliceYMesh.renderOrder = 6;

    const borderY = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.PlaneGeometry(1, 1)),
      new THREE.LineBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.65 })
    );
    this.sliceYMesh.add(borderY);
    this.visualsGroup.add(this.sliceYMesh);

    this.sliceVCanvas = document.createElement('canvas');
    this.sliceVCanvas.width = 112;
    this.sliceVCanvas.height = 84;
    this.sliceVTex = new THREE.CanvasTexture(this.sliceVCanvas);
    this.sliceVTex.minFilter = THREE.LinearFilter;
    this.sliceVTex.magFilter = THREE.LinearFilter;

    const matV = new THREE.MeshBasicMaterial({
      map: this.sliceVTex,
      transparent: true,
      opacity: 0.65,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.sliceVMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), matV);
    this.sliceVMesh.visible = false;
    this.sliceVMesh.renderOrder = 7;

    const borderV = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.PlaneGeometry(1, 1)),
      new THREE.LineBasicMaterial({ color: '#f59e0b', transparent: true, opacity: 0.78 })
    );
    this.sliceVMesh.add(borderV);
    this.visualsGroup.add(this.sliceVMesh);

    this._sliceTimer = 0;
  }

  _initVolumeAndVectors() {
    this.maxVolumePoints = 9000;
    this.volPos = new Float32Array(this.maxVolumePoints * 3);
    this.volCol = new Float32Array(this.maxVolumePoints * 3);
    const volGeo = new THREE.BufferGeometry();
    volGeo.setAttribute('position', new THREE.BufferAttribute(this.volPos, 3));
    volGeo.setAttribute('color', new THREE.BufferAttribute(this.volCol, 3));
    volGeo.setDrawRange(0, 0);

    const volMat = new THREE.PointsMaterial({
      size: 0.45,
      map: this.spriteTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
    });
    this.volumePoints = new THREE.Points(volGeo, volMat);
    this.volumePoints.visible = false;
    this.volumePoints.frustumCulled = false;
    this.visualsGroup.add(this.volumePoints);

    const coneGeo = new THREE.ConeGeometry(0.045, 0.22, 6);
    coneGeo.rotateX(Math.PI / 2);
    const coneMat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.78,
    });
    this.maxVectors = 1600;
    this.vectorInstanced = new THREE.InstancedMesh(coneGeo, coneMat, this.maxVectors);
    this.vectorInstanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.vectorInstanced.visible = false;
    this.vectorInstanced.frustumCulled = false;
    this.visualsGroup.add(this.vectorInstanced);

    this._volTimer = 0;
  }

  _initProbeMarker() {
    this.probeGroup = new THREE.Group();
    this.probeGroup.visible = false;

    const stem = new THREE.Mesh(
      new THREE.CylinderGeometry(0.014, 0.014, 1.1, 8),
      new THREE.MeshBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.75 })
    );
    stem.position.y = 0.55;
    const sphere = new THREE.Mesh(
      new THREE.SphereGeometry(0.075, 16, 16),
      new THREE.MeshStandardMaterial({
        color: '#38bdf8',
        emissive: '#0284c7',
        emissiveIntensity: 0.7,
      })
    );
    sphere.position.y = 1.1;

    this.probeBadge = makeTextBadgeSprite(
      '측정 25.0°C',
      'rgba(12, 20, 33, 0.94)',
      '#38bdf8',
      '#e0f2fe',
      1.35,
      0.42
    );
    this.probeBadge.position.y = 1.48;

    this.probeGroup.add(stem, sphere, this.probeBadge);
    this.visualsGroup.add(this.probeGroup);
    this.probePos = { x: 2.0, y: 1.1, z: 2.0, active: false };
  }

  /* ===================== 방 구조 및 객체 3D 동기화 ===================== */

  syncScene(state) {
    this.currentState = state;
    const { room, acs, partitions, obstacles, envElements = [] } = state;

    this.roomGroup.position.set(-room.width / 2, 0, -room.depth / 2);

    const roomKey = JSON.stringify({
      shape: room.shape,
      w: room.width,
      d: room.depth,
      h: room.height,
      cw: room.cutWidth,
      cd: room.cutDepth,
      win: room.windowWall,
      roof: room.roofLoad,
    });

    if (roomKey !== this._lastRoomKey) {
      this._lastRoomKey = roomKey;
      this._rebuildRoomStructure(room);
      this._clearGroup(this.zoneLabelsGroup);
      this.zoneBadgeMap.clear();
    }

    this._rebuildEntities(room, acs, partitions, obstacles, envElements);
    this._updateSliceTransforms(room);
    this._rebuildSelectionHighlight();
    this.applyVisOptions();
  }

  _clearGroup(group) {
    while (group.children.length > 0) {
      const child = group.children.pop();
      child.traverse((obj) => {
        if (obj.geometry) obj.geometry.dispose();
        if (obj.material) {
          if (Array.isArray(obj.material)) {
            obj.material.forEach((m) => m.dispose());
          } else {
            obj.material.dispose();
          }
        }
      });
    }
  }

  _rebuildRoomStructure(room) {
    this._clearGroup(this.structureGroup);
    this._clearGroup(this.ceilingPlaneGroup);
    this._clearGroup(this.rulersGroup);
    this.cutawayWalls = [];
    this.ceilingSlabMesh = null;

    const W = room.width;
    const D = room.depth;
    const H = room.height;
    const isL = room.shape === 'l-shape';
    const cw = isL ? clamp(room.cutWidth || 2.0, 0.5, W - 1.0) : 0;
    const cd = isL ? clamp(room.cutDepth || 1.8, 0.5, D - 1.0) : 0;

    this.floorTexture.repeat.set(W, D);
    const floorMat = new THREE.MeshStandardMaterial({
      map: this.floorTexture,
      roughness: 0.78,
      metalness: 0.08,
    });

    const shape = new THREE.Shape();
    if (!isL) {
      shape.moveTo(0, 0);
      shape.lineTo(W, 0);
      shape.lineTo(W, D);
      shape.lineTo(0, D);
      shape.closePath();
    } else {
      shape.moveTo(0, 0);
      shape.lineTo(W - cw, 0);
      shape.lineTo(W - cw, cd);
      shape.lineTo(W, cd);
      shape.lineTo(W, D);
      shape.lineTo(0, D);
      shape.closePath();
    }

    const floorGeo = new THREE.ShapeGeometry(shape);
    floorGeo.rotateX(Math.PI / 2);
    const posAttr = floorGeo.attributes.position;
    const uvs = new Float32Array(posAttr.count * 2);
    for (let i = 0; i < posAttr.count; i++) {
      uvs[i * 2] = posAttr.getX(i);
      uvs[i * 2 + 1] = posAttr.getZ(i);
    }
    floorGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));

    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.receiveShadow = true;
    this.structureGroup.add(floorMesh);

    const slabGeo = new THREE.ExtrudeGeometry(shape, { depth: 0.08, bevelEnabled: false });
    slabGeo.rotateX(Math.PI / 2);
    const slabMesh = new THREE.Mesh(
      slabGeo,
      new THREE.MeshStandardMaterial({ color: '#141922', roughness: 0.9 })
    );
    slabMesh.position.y = -0.005;
    this.structureGroup.add(slabMesh);

    const ceilingTint =
      room.roofLoad === 'panel'
        ? '#7c2d12'
        : room.roofLoad === 'top'
        ? '#47362b'
        : '#334155';

    const ceilGeo = new THREE.ShapeGeometry(shape);
    ceilGeo.rotateX(Math.PI / 2);
    const ceilMat = new THREE.MeshStandardMaterial({
      color: ceilingTint,
      transparent: true,
      opacity: 0.1,
      side: THREE.DoubleSide,
      depthWrite: false,
      roughness: 0.7,
    });
    this.ceilingSlabMesh = new THREE.Mesh(ceilGeo, ceilMat);
    this.ceilingSlabMesh.position.y = H;
    this.ceilingPlaneGroup.add(this.ceilingSlabMesh);

    const ceilGridPts = [];
    for (let x = 0; x <= W + 0.001; x += 1.0) {
      if (x > W) break;
      const zStart = isL && x > W - cw + 0.001 ? cd : 0;
      ceilGridPts.push(new THREE.Vector3(x, H, zStart), new THREE.Vector3(x, H, D));
    }
    for (let z = 0; z <= D + 0.001; z += 1.0) {
      if (z > D) break;
      const xEnd = isL && z < cd - 0.001 ? W - cw : W;
      ceilGridPts.push(new THREE.Vector3(0, H, z), new THREE.Vector3(xEnd, H, z));
    }
    const ceilGrid = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(ceilGridPts),
      new THREE.LineBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.2 })
    );
    this.ceilingPlaneGroup.add(ceilGrid);

    const gridPts = [];
    for (let x = 0; x <= W + 0.001; x += 1.0) {
      if (x > W) break;
      const zStart = isL && x > W - cw + 0.001 ? cd : 0;
      gridPts.push(new THREE.Vector3(x, 0.004, zStart), new THREE.Vector3(x, 0.004, D));
    }
    for (let z = 0; z <= D + 0.001; z += 1.0) {
      if (z > D) break;
      const xEnd = isL && z < cd - 0.001 ? W - cw : W;
      gridPts.push(new THREE.Vector3(0, 0.004, z), new THREE.Vector3(xEnd, 0.004, z));
    }
    gridPts.push(new THREE.Vector3(-0.14, 0, 0), new THREE.Vector3(-0.14, H, 0));
    for (let yTick = 0.5; yTick <= H + 0.001; yTick += 0.5) {
      gridPts.push(new THREE.Vector3(-0.24, yTick, 0), new THREE.Vector3(-0.04, yTick, 0));
    }

    const gridLines = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(gridPts),
      new THREE.LineBasicMaterial({ color: '#64748b', transparent: true, opacity: 0.26 })
    );
    this.rulersGroup.add(gridLines);

    const wallSegments = !isL
      ? [
          { x1: 0, z1: 0, x2: W, z2: 0, nx: 0, nz: 1, tag: 'north' },
          { x1: W, z1: 0, x2: W, z2: D, nx: -1, nz: 0, tag: 'east' },
          { x1: W, z1: D, x2: 0, z2: D, nx: 0, nz: -1, tag: 'south' },
          { x1: 0, z1: D, x2: 0, z2: 0, nx: 1, nz: 0, tag: 'west' },
        ]
      : [
          { x1: 0, z1: 0, x2: W - cw, z2: 0, nx: 0, nz: 1, tag: 'north' },
          { x1: W - cw, z1: 0, x2: W - cw, z2: cd, nx: -1, nz: 0, tag: 'cut-west' },
          { x1: W - cw, z1: cd, x2: W, z2: cd, nx: 0, nz: 1, tag: 'cut-north' },
          { x1: W, z1: cd, x2: W, z2: D, nx: -1, nz: 0, tag: 'east' },
          { x1: W, z1: D, x2: 0, z2: D, nx: 0, nz: -1, tag: 'south' },
          { x1: 0, z1: D, x2: 0, z2: 0, nx: 1, nz: 0, tag: 'west' },
        ];

    this.wallSegments = wallSegments;

    for (const seg of wallSegments) {
      const len = Math.hypot(seg.x2 - seg.x1, seg.z2 - seg.z1);
      const cx = (seg.x1 + seg.x2) * 0.5;
      const cz = (seg.z1 + seg.z2) * 0.5;
      const angle = Math.atan2(seg.z2 - seg.z1, seg.x2 - seg.x1);

      const wallMat = new THREE.MeshStandardMaterial({
        color: '#273142',
        roughness: 0.85,
        metalness: 0.05,
        transparent: true,
        opacity: 0.86,
      });

      const wallGeo = new THREE.BoxGeometry(len, H, 0.08);
      const wallMesh = new THREE.Mesh(wallGeo, wallMat);
      wallMesh.position.set(cx - seg.nx * 0.04, H * 0.5, cz - seg.nz * 0.04);
      wallMesh.rotation.y = -angle;
      wallMesh.receiveShadow = true;

      const edgeLine = new THREE.LineSegments(
        new THREE.EdgesGeometry(wallGeo),
        new THREE.LineBasicMaterial({ color: '#475569', transparent: true, opacity: 0.42 })
      );
      wallMesh.add(edgeLine);
      this.structureGroup.add(wallMesh);

      let windowMesh = null;
      if (room.windowWall && room.windowWall === seg.tag && len > 1.4) {
        const winW = Math.min(len * 0.62, 3.8);
        const winH = Math.min(H * 0.56, 1.8);
        const winMat = new THREE.MeshStandardMaterial({
          color: '#fbbf24',
          emissive: '#f59e0b',
          emissiveIntensity: 0.35,
          transparent: true,
          opacity: 0.32,
          roughness: 0.2,
        });
        windowMesh = new THREE.Mesh(new THREE.BoxGeometry(winW, winH, 0.1), winMat);
        windowMesh.position.set(0, 0.12, 0);
        wallMesh.add(windowMesh);
      }

      this.cutawayWalls.push({
        mesh: wallMesh,
        windowMesh,
        normal: new THREE.Vector3(seg.nx, 0, seg.nz),
      });
    }

    const wLabel = makeTextBadgeSprite(`가로 ${W.toFixed(1)}m`);
    wLabel.position.set(W * 0.5, 0.16, D + 0.42);

    const dLabel = makeTextBadgeSprite(`세로 ${D.toFixed(1)}m`);
    dLabel.position.set(-0.52, 0.16, D * 0.5);

    const hLabel = makeTextBadgeSprite(
      `천장고 ${H.toFixed(2)}m`,
      'rgba(10, 28, 44, 0.92)',
      'rgba(56, 189, 248, 0.65)',
      '#e0f2fe',
      1.2,
      0.36
    );
    hLabel.position.set(-0.52, H, 0.0);

    this.rulersGroup.add(wLabel, dLabel, hLabel);

    if (isL) {
      const cutLabel = makeTextBadgeSprite(
        `제외 ${cw.toFixed(1)}×${cd.toFixed(1)}m`,
        'rgba(30, 41, 59, 0.85)',
        'rgba(245, 158, 11, 0.5)',
        '#fde68a',
        1.25,
        0.34
      );
      cutLabel.position.set(W - cw * 0.5, 0.16, cd * 0.5);
      this.rulersGroup.add(cutLabel);
    }
  }

  _rebuildEntities(room, acs, partitions, obstacles, envElements) {
    this._clearGroup(this.entitiesGroup);
    this.interactiveRoots = [];
    this.entityMeshMap.clear();
    this.acAnimTargets = [];
    this.occupantBadges.clear();

    for (const ac of acs) {
      const group = this._buildAcMesh(ac, room);
      group.userData.entity = { type: 'ac', id: ac.id };
      this.entitiesGroup.add(group);
      this.interactiveRoots.push(group);
      this.entityMeshMap.set(`ac:${ac.id}`, group);
    }

    for (const env of envElements) {
      const group = this._buildEnvElementMesh(env, room);
      group.userData.entity = { type: 'env', id: env.id };
      this.entitiesGroup.add(group);
      this.interactiveRoots.push(group);
      this.entityMeshMap.set(`env:${env.id}`, group);
    }

    for (const part of partitions) {
      const group = this._buildPartitionMesh(part);
      group.userData.entity = { type: 'partition', id: part.id };
      this.entitiesGroup.add(group);
      this.interactiveRoots.push(group);
      this.entityMeshMap.set(`partition:${part.id}`, group);
    }

    for (const obs of obstacles) {
      const group = this._buildObstacleMesh(obs);
      group.userData.entity = { type: 'obstacle', id: obs.id };
      this.entitiesGroup.add(group);
      this.interactiveRoots.push(group);
      this.entityMeshMap.set(`obstacle:${obs.id}`, group);
    }
  }

  _buildAcMesh(ac, room) {
    const spec = getAcSpec(ac.modelId);
    const { w, h, d } = spec.dimensions;
    const root = new THREE.Group();

    const defaultY =
      spec.mountType === 'ceiling'
        ? room.height - h
        : spec.mountType === 'ceiling-suspended'
        ? Math.max(1.8, room.height - h - 0.65)
        : spec.defaultElevation || 0;

    const yBase = Number.isFinite(Number(ac.y))
      ? clamp(Number(ac.y), 0, room.height - h)
      : defaultY;

    root.position.set(ac.x, yBase, ac.z);
    root.rotation.y = ((Number(ac.rotation) || 0) * Math.PI) / 180;

    const bodyMat = new THREE.MeshStandardMaterial({
      color: spec.bodyColor || '#f1f5f9',
      roughness: 0.35,
      metalness: 0.12,
    });
    const darkMat = new THREE.MeshStandardMaterial({
      color: spec.accentColor || '#1e293b',
      roughness: 0.5,
      metalness: 0.3,
    });
    const glowColor = ac.enabled ? '#0ea5e9' : '#475569';
    const ledMat = new THREE.MeshBasicMaterial({ color: glowColor });

    const isCeilingFamily =
      spec.mountType === 'ceiling' || spec.mountType === 'ceiling-suspended';

    const dropGap = room.height - (yBase + h);
    if (isCeilingFamily && dropGap > 0.04) {
      const rodMat = new THREE.MeshStandardMaterial({
        color: '#94a3b8',
        metalness: 0.75,
        roughness: 0.25,
      });
      for (const rx of [-w * 0.36, w * 0.36]) {
        for (const rz of [-d * 0.32, d * 0.32]) {
          const rod = new THREE.Mesh(
            new THREE.CylinderGeometry(0.012, 0.012, dropGap, 8),
            rodMat
          );
          rod.position.set(rx, h + dropGap * 0.5, rz);
          root.add(rod);
        }
      }
    }

    if (spec.jetMode === 'ceiling-360') {
      const radius = w * 0.5;
      const bezel = new THREE.Mesh(
        new THREE.CylinderGeometry(radius, radius, h, 36),
        bodyMat
      );
      bezel.position.y = h * 0.5;
      bezel.castShadow = true;
      root.add(bezel);

      const ringOuter = new THREE.Mesh(
        new THREE.RingGeometry(radius * 0.68, radius * 0.84, 36),
        ledMat
      );
      ringOuter.rotation.x = Math.PI / 2;
      ringOuter.position.y = -0.003;
      root.add(ringOuter);

      const centerCore = new THREE.Mesh(
        new THREE.CylinderGeometry(radius * 0.52, radius * 0.52, 0.02, 32),
        darkMat
      );
      centerCore.position.y = 0.005;
      root.add(centerCore);
    } else if (spec.mountType === 'ceiling') {
      const panel = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), bodyMat);
      panel.position.y = h * 0.5;
      panel.castShadow = true;
      root.add(panel);

      const intake = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.58, 0.015, d * 0.52),
        darkMat
      );
      intake.position.y = 0.005;
      root.add(intake);

      if (spec.jetMode === 'ceiling-4way') {
        const offsets = [
          [0, d * 0.38, w * 0.62, 0.04],
          [0, -d * 0.38, w * 0.62, 0.04],
          [w * 0.38, 0, 0.04, d * 0.62],
          [-w * 0.38, 0, 0.04, d * 0.62],
        ];
        for (const [ox, oz, sw, sd] of offsets) {
          const slot = new THREE.Mesh(new THREE.BoxGeometry(sw, 0.02, sd), ledMat);
          slot.position.set(ox, 0.004, oz);
          root.add(slot);
        }
      } else if (spec.jetMode === 'ceiling-2way') {
        for (const oz of [-d * 0.38, d * 0.38]) {
          const slot = new THREE.Mesh(
            new THREE.BoxGeometry(w * 0.76, 0.022, 0.045),
            ledMat
          );
          slot.position.set(0, 0.004, oz);
          root.add(slot);
        }
      } else {
        const slot = new THREE.Mesh(
          new THREE.BoxGeometry(w * 0.78, 0.022, 0.05),
          ledMat
        );
        slot.position.set(0, 0.004, d * 0.33);
        root.add(slot);
      }
    } else if (spec.jetMode === 'portable') {
      const body = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), bodyMat);
      body.position.y = h * 0.5;
      body.castShadow = true;
      root.add(body);

      const topVent = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.76, 0.05, d * 0.36),
        ledMat
      );
      topVent.position.set(0, h + 0.01, d * 0.16);
      topVent.rotation.x = 0.25;
      root.add(topVent);

      const hose = new THREE.Mesh(
        new THREE.CylinderGeometry(0.065, 0.065, 0.38, 12),
        darkMat
      );
      hose.rotation.x = Math.PI / 3;
      hose.position.set(0, h * 0.65, -d * 0.55);
      root.add(hose);
    } else if (spec.mountType === 'floor') {
      const body = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), bodyMat);
      body.position.y = h * 0.5;
      body.castShadow = true;
      body.receiveShadow = true;
      root.add(body);

      const base = new THREE.Mesh(
        new THREE.BoxGeometry(w * 1.06, 0.04, d * 1.06),
        darkMat
      );
      base.position.y = 0.02;
      root.add(base);

      if (spec.jetMode === 'triple-jet') {
        for (const py of [h * 0.6, h * 0.75, h * 0.9]) {
          const ring = new THREE.Mesh(
            new THREE.CylinderGeometry(w * 0.25, w * 0.25, 0.03, 20),
            darkMat
          );
          ring.rotation.x = Math.PI / 2;
          ring.position.set(0, py, d * 0.5 + 0.005);
          root.add(ring);

          const core = new THREE.Mesh(
            new THREE.CylinderGeometry(w * 0.18, w * 0.18, 0.035, 16),
            ledMat
          );
          core.rotation.x = Math.PI / 2;
          core.position.copy(ring.position);
          root.add(core);
        }
      } else if (spec.jetMode === 'commercial-top') {
        const grille = new THREE.Mesh(
          new THREE.BoxGeometry(w * 0.84, 0.34, 0.03),
          darkMat
        );
        grille.position.set(0, h - 0.26, d * 0.5 + 0.005);
        root.add(grille);

        const strip = new THREE.Mesh(
          new THREE.BoxGeometry(w * 0.78, 0.045, 0.035),
          ledMat
        );
        strip.position.set(0, h - 0.52, d * 0.5 + 0.006);
        root.add(strip);
      } else {
        for (const sx of [-w * 0.28, w * 0.28]) {
          const slit = new THREE.Mesh(
            new THREE.BoxGeometry(0.035, h * 0.44, 0.03),
            ledMat
          );
          slit.position.set(sx, h * 0.66, d * 0.5 + 0.005);
          root.add(slit);
        }
        const centerVane = new THREE.Mesh(
          new THREE.BoxGeometry(w * 0.36, h * 0.46, 0.025),
          darkMat
        );
        centerVane.position.set(0, h * 0.66, d * 0.5 + 0.003);
        root.add(centerVane);
      }
    } else {
      const body = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), bodyMat);
      body.position.y = h * 0.5;
      body.castShadow = true;
      root.add(body);

      const louverPivot = new THREE.Group();
      const isWindow = spec.mountType === 'window';
      louverPivot.position.set(0, isWindow ? h * 0.68 : h * 0.24, d * 0.5 + 0.005);

      const blade = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.88, isWindow ? 0.16 : 0.052, 0.03),
        darkMat
      );
      louverPivot.add(blade);

      const ledBar = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.22, 0.02, 0.032),
        ledMat
      );
      ledBar.position.set(w * 0.28, isWindow ? h * 0.86 : h * 0.58, d * 0.5 + 0.005);
      root.add(louverPivot, ledBar);

      this.acAnimTargets.push({ ac, louverPivot });
    }

    const badgeY = isCeilingFamily ? -0.24 : h + 0.22;
    if (ac.enabled) {
      const statusText = `${spec.shortName} · ${Number(ac.targetTemp).toFixed(0)}°C`;
      const badge = makeTextBadgeSprite(
        statusText,
        'rgba(8, 22, 38, 0.9)',
        'rgba(14, 165, 233, 0.7)',
        '#e0f2fe',
        1.32,
        0.34
      );
      badge.position.set(0, badgeY, 0);
      root.add(badge);

      const dirMat = new THREE.MeshBasicMaterial({
        color: '#38bdf8',
        transparent: true,
        opacity: 0.22,
        side: THREE.DoubleSide,
        depthWrite: false,
      });

      if (spec.jetMode === 'ceiling-360') {
        const skirt = new THREE.Mesh(
          new THREE.CylinderGeometry(w * 0.45, w * 0.95, 0.36, 32, 1, true),
          dirMat
        );
        skirt.position.y = -0.2;
        root.add(skirt);
      } else if (spec.jetMode === 'ceiling-4way') {
        for (let k = 0; k < 4; k++) {
          const cone = new THREE.Mesh(
            new THREE.ConeGeometry(0.16, 0.55, 12, 1, true),
            dirMat
          );
          const a = k * (Math.PI / 2);
          cone.position.set(Math.sin(a) * (w * 0.56), -0.22, Math.cos(a) * (d * 0.56));
          cone.rotation.y = a;
          cone.rotation.x = Math.PI * 0.68;
          root.add(cone);
        }
      } else if (spec.jetMode === 'ceiling-2way') {
        for (const a of [0, Math.PI]) {
          const cone = new THREE.Mesh(
            new THREE.ConeGeometry(0.2, 0.62, 12, 1, true),
            dirMat
          );
          cone.position.set(Math.sin(a) * (d * 0.58), -0.22, Math.cos(a) * (d * 0.58));
          cone.rotation.y = a;
          cone.rotation.x = Math.PI * 0.68;
          root.add(cone);
        }
      } else {
        const pitchRad =
          ((Number(ac.vanePitch) ?? spec.defaultVanePitch) * Math.PI) / 180;
        const cone = new THREE.Mesh(
          new THREE.ConeGeometry(0.22, 0.78, 16, 1, true),
          dirMat
        );
        const startY =
          spec.mountType === 'ceiling'
            ? -0.1
            : spec.jetMode === 'portable'
            ? h * 0.95
            : spec.mountType === 'floor'
            ? h * 0.74
            : spec.mountType === 'window'
            ? h * 0.68
            : h * 0.24;
        cone.position.set(
          0,
          startY + Math.sin(pitchRad) * 0.42,
          d * 0.5 + Math.cos(pitchRad) * 0.45
        );
        cone.rotation.x = Math.PI / 2 - pitchRad;
        root.add(cone);
      }
    } else {
      const offBadge = makeTextBadgeSprite(
        `${spec.shortName} (꺼짐)`,
        'rgba(30, 41, 59, 0.85)',
        'rgba(100, 116, 139, 0.5)',
        '#94a3b8',
        1.25,
        0.32
      );
      offBadge.position.set(0, badgeY, 0);
      root.add(offBadge);
    }

    return root;
  }

  _buildEnvElementMesh(env, room) {
    const root = new THREE.Group();
    const w = Math.max(0.2, Number(env.w) || 1.2);
    const d = Math.max(0.08, Number(env.d) || 0.2);
    const h = Math.max(0.06, Number(env.h) || 1.0);
    const yBase =
      env.mount === 'ceiling'
        ? Math.max(0, room.height - h)
        : clamp(Number(env.y) || 0, 0, room.height - h);

    root.position.set(env.x, yBase, env.z);
    root.rotation.y = -((Number(env.rotation) || 0) * Math.PI) / 180;

    if (env.envKind === 'solar-window') {
      root.rotation.y = ((Number(env.rotation) || 0) * Math.PI) / 180;
      const glass = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, d),
        new THREE.MeshStandardMaterial({
          color: '#fbbf24',
          emissive: '#f59e0b',
          emissiveIntensity: 0.45,
          transparent: true,
          opacity: 0.42,
        })
      );
      glass.position.y = h * 0.5;
      const frame = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(w, h, d)),
        new THREE.LineBasicMaterial({ color: '#fde68a' })
      );
      frame.position.y = h * 0.5;

      const badge = makeTextBadgeSprite(
        `햇빛창 +${env.heatWatts}W`,
        'rgba(58, 32, 8, 0.9)',
        'rgba(251, 191, 36, 0.75)',
        '#fef3c7',
        1.15,
        0.32
      );
      badge.position.y = h + 0.2;
      root.add(glass, frame, badge);
    } else if (env.envKind === 'open-door') {
      root.rotation.y = ((Number(env.rotation) || 0) * Math.PI) / 180;
      const frameMat = new THREE.MeshStandardMaterial({ color: '#78350f', roughness: 0.7 });
      const opening = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, 0.05),
        new THREE.MeshBasicMaterial({
          color: '#fb923c',
          transparent: true,
          opacity: 0.24,
        })
      );
      opening.position.y = h * 0.5;

      const leaf = new THREE.Mesh(new THREE.BoxGeometry(w * 0.92, h * 0.98, 0.045), frameMat);
      leaf.position.set(-w * 0.18, h * 0.49, w * 0.36);
      leaf.rotation.y = 0.85;

      const inflowCone = new THREE.Mesh(
        new THREE.ConeGeometry(0.18, 0.55, 12),
        new THREE.MeshBasicMaterial({ color: '#fb923c', transparent: true, opacity: 0.55 })
      );
      inflowCone.rotation.x = Math.PI / 2;
      inflowCone.position.set(0, h * 0.5, 0.42);

      const badge = makeTextBadgeSprite(
        `열린문 외기 +${env.heatWatts}W`,
        'rgba(60, 22, 10, 0.92)',
        'rgba(251, 146, 60, 0.8)',
        '#ffedd5',
        1.32,
        0.32
      );
      badge.position.y = h + 0.2;
      root.add(opening, leaf, inflowCone, badge);
    } else if (env.envKind === 'ceiling-drop' || env.envKind === 'ceiling-beam') {
      const soffitMat = new THREE.MeshStandardMaterial({
        color: env.envKind === 'ceiling-drop' ? '#64748b' : '#475569',
        roughness: 0.8,
        transparent: true,
        opacity: 0.78,
      });
      const block = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), soffitMat);
      block.position.y = h * 0.5;
      block.castShadow = true;

      const edges = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(w, h, d)),
        new THREE.LineBasicMaterial({ color: '#cbd5e1', transparent: true, opacity: 0.55 })
      );
      edges.position.y = h * 0.5;

      const clearH = Math.max(0, room.height - h);
      const badge = makeTextBadgeSprite(
        env.envKind === 'ceiling-drop'
          ? `단내림 천장고 ${clearH.toFixed(2)}m`
          : `천장 들보 (-${h.toFixed(2)}m)`,
        'rgba(20, 30, 44, 0.9)',
        'rgba(148, 163, 184, 0.65)',
        '#e2e8f0',
        1.36,
        0.32
      );
      badge.position.y = -0.18;
      root.add(block, edges, badge);
    } else if (env.envKind === 'erv-diffuser') {
      const disc = new THREE.Mesh(
        new THREE.CylinderGeometry(w * 0.5, w * 0.42, h, 24),
        new THREE.MeshStandardMaterial({ color: '#e2e8f0', roughness: 0.4 })
      );
      disc.position.y = h * 0.5;
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(w * 0.25, w * 0.4, 24),
        new THREE.MeshBasicMaterial({ color: '#38bdf8', side: THREE.DoubleSide })
      );
      ring.rotation.x = Math.PI / 2;
      ring.position.y = -0.002;
      const badge = makeTextBadgeSprite(
        `환기 급기구`,
        'rgba(12, 32, 48, 0.9)',
        '#38bdf8',
        '#e0f2fe',
        1.05,
        0.3
      );
      badge.position.y = -0.22;
      root.add(disc, ring, badge);
    } else if (env.envKind === 'ceiling-light-heat') {
      const bar = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, d),
        new THREE.MeshStandardMaterial({
          color: '#fef08a',
          emissive: '#eab308',
          emissiveIntensity: 0.7,
        })
      );
      bar.position.y = h * 0.5;
      const badge = makeTextBadgeSprite(
        `조명열 +${env.heatWatts}W`,
        'rgba(54, 42, 10, 0.9)',
        '#facc15',
        '#fef9c3',
        1.22,
        0.3
      );
      badge.position.y = -0.22;
      root.add(bar, badge);
    } else {
      const body = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, d),
        new THREE.MeshStandardMaterial({ color: '#334155', roughness: 0.6 })
      );
      body.position.y = h * 0.5;
      body.castShadow = true;

      for (const bx of [-w * 0.22, w * 0.22]) {
        const burner = new THREE.Mesh(
          new THREE.CylinderGeometry(0.12, 0.12, 0.02, 20),
          new THREE.MeshBasicMaterial({ color: '#f97316' })
        );
        burner.position.set(bx, h + 0.01, 0);
        root.add(burner);
      }

      const badge = makeTextBadgeSprite(
        `조리열 +${env.heatWatts}W`,
        'rgba(58, 20, 10, 0.92)',
        '#f97316',
        '#ffedd5',
        1.22,
        0.32
      );
      badge.position.y = h + 0.24;
      root.add(body, badge);
    }

    return root;
  }

  _buildPartitionMesh(part) {
    const root = new THREE.Group();
    const w = Math.max(0.2, Number(part.w) || 2.0);
    const h = Math.max(0.2, Number(part.h) || 2.0);
    const t = Math.max(0.04, Number(part.t) || 0.08);
    const y = Number(part.y) || 0;

    root.position.set(part.x, y, part.z);
    // CFD 솔버의 lx = rx*cos(rad) + rz*sin(rad) 방향과 대각선 각도까지 100% 일치하도록 -rad 회전
    root.rotation.y = -((Number(part.rotation) || 0) * Math.PI) / 180;

    if (part.material === 'glass') {
      const glassMat = new THREE.MeshPhysicalMaterial({
        color: '#93c5fd',
        transparent: true,
        opacity: 0.36,
        roughness: 0.12,
        metalness: 0.05,
        transmission: 0.35,
      });
      const panel = new THREE.Mesh(new THREE.BoxGeometry(w, h, t), glassMat);
      panel.position.y = h * 0.5;
      root.add(panel);

      const frameMat = new THREE.MeshStandardMaterial({
        color: '#475569',
        metalness: 0.55,
        roughness: 0.35,
      });
      const topBar = new THREE.Mesh(new THREE.BoxGeometry(w, 0.04, t * 1.25), frameMat);
      topBar.position.y = h - 0.02;
      const botBar = new THREE.Mesh(new THREE.BoxGeometry(w, 0.04, t * 1.25), frameMat);
      botBar.position.y = 0.02;
      const leftBar = new THREE.Mesh(new THREE.BoxGeometry(0.04, h, t * 1.25), frameMat);
      leftBar.position.set(-w * 0.5 + 0.02, h * 0.5, 0);
      const rightBar = new THREE.Mesh(new THREE.BoxGeometry(0.04, h, t * 1.25), frameMat);
      rightBar.position.set(w * 0.5 - 0.02, h * 0.5, 0);
      root.add(topBar, botBar, leftBar, rightBar);
    } else if (part.material === 'louver') {
      const woodMat = new THREE.MeshStandardMaterial({
        color: part.color || '#b08968',
        roughness: 0.65,
      });
      const slatCount = clamp(Math.floor(w / 0.11), 4, 36);
      const step = w / slatCount;
      for (let i = 0; i <= slatCount; i++) {
        const sx = -w * 0.5 + i * step;
        const slat = new THREE.Mesh(new THREE.BoxGeometry(0.038, h, t), woodMat);
        slat.position.set(sx, h * 0.5, 0);
        slat.castShadow = true;
        root.add(slat);
      }
      const railTop = new THREE.Mesh(new THREE.BoxGeometry(w + 0.04, 0.05, t * 1.1), woodMat);
      railTop.position.y = h - 0.025;
      const railBot = new THREE.Mesh(new THREE.BoxGeometry(w + 0.04, 0.05, t * 1.1), woodMat);
      railBot.position.y = 0.025;
      root.add(railTop, railBot);

      const hitBox = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, t),
        new THREE.MeshBasicMaterial({ visible: false })
      );
      hitBox.position.y = h * 0.5;
      root.add(hitBox);
    } else {
      const wallMat = new THREE.MeshStandardMaterial({
        color: part.color || '#cbd5e1',
        roughness: 0.82,
      });
      const wall = new THREE.Mesh(new THREE.BoxGeometry(w, h, t), wallMat);
      wall.position.y = h * 0.5;
      wall.castShadow = true;
      wall.receiveShadow = true;

      const trim = new THREE.Mesh(
        new THREE.BoxGeometry(w + 0.01, 0.07, t + 0.015),
        new THREE.MeshStandardMaterial({ color: '#64748b', roughness: 0.6 })
      );
      trim.position.y = 0.035;
      root.add(wall, trim);
    }

    return root;
  }

  _buildObstacleMesh(obs) {
    const root = new THREE.Group();
    const w = Math.max(0.2, Number(obs.w) || 0.8);
    const d = Math.max(0.2, Number(obs.d) || 0.8);
    const h = Math.max(0.2, Number(obs.h) || 0.8);
    const y = Number(obs.y) || 0;

    root.position.set(obs.x, y, obs.z);
    root.rotation.y = -((Number(obs.rotation) || 0) * Math.PI) / 180;

    const mainMat = new THREE.MeshStandardMaterial({
      color: obs.color || '#64748b',
      roughness: 0.72,
      metalness: 0.1,
    });
    const darkMat = new THREE.MeshStandardMaterial({
      color: '#1e293b',
      roughness: 0.55,
      metalness: 0.25,
    });

    if (obs.kind === 'sofa') {
      const seat = new THREE.Mesh(new THREE.BoxGeometry(w, h * 0.45, d), mainMat);
      seat.position.y = h * 0.225;
      seat.castShadow = true;
      const back = new THREE.Mesh(new THREE.BoxGeometry(w, h * 0.58, d * 0.26), mainMat);
      back.position.set(0, h * 0.71, -d * 0.37);
      back.castShadow = true;
      const armL = new THREE.Mesh(new THREE.BoxGeometry(w * 0.1, h * 0.68, d), mainMat);
      armL.position.set(-w * 0.45, h * 0.34, 0);
      const armR = armL.clone();
      armR.position.x = w * 0.45;
      root.add(seat, back, armL, armR);
    } else if (obs.kind === 'bed') {
      const frame = new THREE.Mesh(
        new THREE.BoxGeometry(w, h * 0.42, d),
        new THREE.MeshStandardMaterial({ color: '#475569', roughness: 0.7 })
      );
      frame.position.y = h * 0.21;
      const mattress = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.94, h * 0.36, d * 0.92),
        new THREE.MeshStandardMaterial({ color: '#e2e8f0', roughness: 0.85 })
      );
      mattress.position.set(0, h * 0.58, 0.04);
      mattress.castShadow = true;
      const head = new THREE.Mesh(
        new THREE.BoxGeometry(w, h * 1.45, 0.1),
        new THREE.MeshStandardMaterial({ color: '#334155', roughness: 0.7 })
      );
      head.position.set(0, h * 0.72, -d * 0.46);
      root.add(frame, mattress, head);
    } else if (obs.kind === 'desk' || obs.kind === 'table') {
      const top = new THREE.Mesh(new THREE.BoxGeometry(w, 0.055, d), mainMat);
      top.position.y = h - 0.028;
      top.castShadow = true;
      root.add(top);

      for (const lx of [-w * 0.44, w * 0.44]) {
        for (const lz of [-d * 0.42, d * 0.42]) {
          const leg = new THREE.Mesh(
            new THREE.BoxGeometry(0.05, h - 0.05, 0.05),
            darkMat
          );
          leg.position.set(lx, (h - 0.05) * 0.5, lz);
          root.add(leg);
        }
      }

      if (obs.kind === 'desk') {
        const monitor = new THREE.Mesh(
          new THREE.BoxGeometry(Math.min(0.62, w * 0.45), 0.36, 0.03),
          darkMat
        );
        monitor.position.set(0, h + 0.24, -d * 0.22);
        const stand = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.12, 0.06), darkMat);
        stand.position.set(0, h + 0.06, -d * 0.22);
        root.add(monitor, stand);
      }

      const hit = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, d),
        new THREE.MeshBasicMaterial({ visible: false })
      );
      hit.position.y = h * 0.5;
      root.add(hit);
    } else if (obs.kind === 'occupant') {
      const figureMat = new THREE.MeshStandardMaterial({
        color: '#38bdf8',
        roughness: 0.45,
        metalness: 0.1,
      });
      const torso = new THREE.Mesh(
        new THREE.CylinderGeometry(0.16, 0.13, h * 0.46, 16),
        figureMat
      );
      torso.position.y = h * 0.55;
      torso.castShadow = true;

      const legs = new THREE.Mesh(
        new THREE.CylinderGeometry(0.12, 0.1, h * 0.36, 14),
        darkMat
      );
      legs.position.y = h * 0.18;

      const head = new THREE.Mesh(
        new THREE.SphereGeometry(0.135, 16, 16),
        new THREE.MeshStandardMaterial({ color: '#e2e8f0', roughness: 0.5 })
      );
      head.position.y = h * 0.89;
      head.castShadow = true;

      const badge = makeTextBadgeSprite(
        `${obs.name} · --°C`,
        'rgba(12, 22, 36, 0.92)',
        '#38bdf8',
        '#f0f9ff',
        1.45,
        0.38
      );
      badge.position.y = h + 0.28;

      const hit = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, d),
        new THREE.MeshBasicMaterial({ visible: false })
      );
      hit.position.y = h * 0.5;

      root.add(legs, torso, head, badge, hit);
      this.occupantBadges.set(obs.id, { badge, obs });
    } else {
      const box = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mainMat);
      box.position.y = h * 0.5;
      box.castShadow = true;
      box.receiveShadow = true;
      root.add(box);

      if (obs.kind === 'fridge' || obs.kind === 'wardrobe') {
        const seam = new THREE.Mesh(
          new THREE.BoxGeometry(0.015, h * 0.92, 0.02),
          darkMat
        );
        seam.position.set(0, h * 0.5, d * 0.5 + 0.005);
        root.add(seam);
      } else if (obs.kind === 'server') {
        for (let k = 0; k < 4; k++) {
          const led = new THREE.Mesh(
            new THREE.BoxGeometry(w * 0.65, 0.025, 0.02),
            new THREE.MeshBasicMaterial({ color: '#f97316' })
          );
          led.position.set(0, h * (0.3 + k * 0.16), d * 0.5 + 0.006);
          root.add(led);
        }
      }
    }

    if ((Number(obs.heatWatts) || 0) > 0 && obs.kind !== 'occupant') {
      const heatBadge = makeTextBadgeSprite(
        `발열 ${obs.heatWatts}W`,
        'rgba(46, 20, 12, 0.9)',
        'rgba(249, 115, 22, 0.75)',
        '#fed7aa',
        1.05,
        0.3
      );
      heatBadge.position.y = h + 0.22;
      root.add(heatBadge);
    }

    return root;
  }

  /* ===================== 선택 하이라이트 및 🎯 바람 방향 과녁 핸들 ===================== */

  setSelection(sel) {
    this.selection = sel;
    this._rebuildSelectionHighlight();
  }

  _rebuildSelectionHighlight() {
    this._clearGroup(this.selectionGroup);
    this.windTargetHandles = [];
    if (!this.selection || !this.currentState) return;

    const { type, id } = this.selection;
    const targetGroup = this.entityMeshMap.get(`${type}:${id}`);
    if (!targetGroup) return;

    let bw = 1;
    let bh = 1;
    let bd = 1;
    let selectedAc = null;

    if (type === 'ac') {
      selectedAc = this.currentState.acs.find((a) => a.id === id);
      if (!selectedAc) return;
      const spec = getAcSpec(selectedAc.modelId);
      bw = spec.dimensions.w + 0.1;
      bh = spec.dimensions.h + 0.1;
      bd = spec.dimensions.d + 0.1;
    } else if (type === 'env') {
      const item = (this.currentState.envElements || []).find((e) => e.id === id);
      if (!item) return;
      bw = item.w + 0.1;
      bh = item.h + 0.08;
      bd = Math.max(0.18, item.d + 0.1);
    } else if (type === 'partition') {
      const item = this.currentState.partitions.find((p) => p.id === id);
      if (!item) return;
      bw = item.w + 0.08;
      bh = item.h + 0.06;
      bd = Math.max(0.14, item.t + 0.08);
    } else if (type === 'obstacle') {
      const item = this.currentState.obstacles.find((o) => o.id === id);
      if (!item) return;
      bw = item.w + 0.08;
      bh = item.h + 0.08;
      bd = item.d + 0.08;
    }

    const boxGeo = new THREE.BoxGeometry(bw, bh, bd);
    const wire = new THREE.LineSegments(
      new THREE.EdgesGeometry(boxGeo),
      new THREE.LineBasicMaterial({ color: '#38bdf8' })
    );
    wire.position.set(0, bh * 0.5 - 0.03, 0);

    const ringRadius = Math.max(bw, bd) * 0.62;
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(ringRadius - 0.04, ringRadius, 36),
      new THREE.MeshBasicMaterial({
        color: '#38bdf8',
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.85,
      })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = -targetGroup.position.y + 0.015;

    const wrap = new THREE.Group();
    wrap.position.copy(targetGroup.position);
    wrap.rotation.copy(targetGroup.rotation);
    wrap.add(wire, ring);
    this.selectionGroup.add(wrap);

    // 단일 방향 토출 에어컨은 바닥에 '🎯 바람 방향 과녁 핸들'을 생성해 드래그만으로 풍향 조준 가능!
    if (selectedAc) {
      const spec = getAcSpec(selectedAc.modelId);
      const isOmni =
        spec.jetMode === 'ceiling-4way' ||
        spec.jetMode === 'ceiling-2way' ||
        spec.jetMode === 'ceiling-360';

      if (!isOmni) {
        const room = this.currentState.room;
        const rotRad = ((Number(selectedAc.rotation) || 0) * Math.PI) / 180;
        const pitchDeg = Number(selectedAc.vanePitch) ?? spec.defaultVanePitch;
        const nozzleY =
          targetGroup.position.y +
          (spec.mountType === 'floor' ? spec.dimensions.h * 0.72 : 0.16);

        // 상하 각도에 따라 바닥 과녁 거리 계산 (1.1m ~ 4.2m)
        const reachDist = clamp(2.3 + pitchDeg * 0.035, 1.0, 4.4);
        const tx = clamp(
          selectedAc.x + Math.sin(rotRad) * reachDist,
          0.3,
          room.width - 0.3
        );
        const tz = clamp(
          selectedAc.z + Math.cos(rotRad) * reachDist,
          0.3,
          room.depth - 0.3
        );

        const targetHandle = new THREE.Group();
        targetHandle.position.set(tx, 0.03, tz);
        targetHandle.userData.windAimAcId = selectedAc.id;

        const outerRing = new THREE.Mesh(
          new THREE.RingGeometry(0.24, 0.32, 32),
          new THREE.MeshBasicMaterial({
            color: '#22d3ee',
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.95,
          })
        );
        outerRing.rotation.x = -Math.PI / 2;

        const innerDisc = new THREE.Mesh(
          new THREE.CircleGeometry(0.18, 24),
          new THREE.MeshBasicMaterial({
            color: '#0ea5e9',
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.55,
          })
        );
        innerDisc.rotation.x = -Math.PI / 2;
        innerDisc.position.y = 0.004;

        // 클릭 영역을 넉넉하게 확보하는 투명 히트 디스크
        const hitDisc = new THREE.Mesh(
          new THREE.CylinderGeometry(0.42, 0.42, 0.18, 16),
          new THREE.MeshBasicMaterial({ visible: false })
        );
        hitDisc.position.y = 0.08;

        const aimBadge = makeTextBadgeSprite(
          '🎯 바람 과녁 (끌어서 조준)',
          'rgba(6, 40, 58, 0.94)',
          '#22d3ee',
          '#cffafe',
          1.45,
          0.34
        );
        aimBadge.position.y = 0.32;

        targetHandle.add(outerRing, innerDisc, hitDisc, aimBadge);
        this.selectionGroup.add(targetHandle);
        this.windTargetHandles.push(targetHandle);

        // 에어컨 노즐에서 과녁까지 이어지는 바람 궤적 호(Arc)
        const startVec = new THREE.Vector3(selectedAc.x, nozzleY, selectedAc.z);
        const midVec = new THREE.Vector3(
          (selectedAc.x + tx) * 0.5,
          Math.max(0.5, nozzleY * 0.68),
          (selectedAc.z + tz) * 0.5
        );
        const endVec = new THREE.Vector3(tx, 0.08, tz);
        const curve = new THREE.QuadraticBezierCurve3(startVec, midVec, endVec);
        const arcPts = curve.getPoints(20);
        const arcLine = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(arcPts),
          new THREE.LineBasicMaterial({
            color: '#22d3ee',
            transparent: true,
            opacity: 0.75,
          })
        );
        this.selectionGroup.add(arcLine);
      }
    }
  }

  /* ===================== 카메라 · 칸막이 그리기 · 보기 옵션 ===================== */

  setCameraPreset(preset) {
    if (!this.currentState) return;
    const { width: W, depth: D, height: H } = this.currentState.room;
    const maxSpan = Math.max(W, D, H * 1.3);

    this.controls.target.set(0, H * 0.44, 0);
    if (preset === 'top') {
      this.camera.position.set(0, maxSpan * 1.48, 0.01);
      this.controls.target.set(0, 0, 0);
    } else if (preset === 'front') {
      this.camera.position.set(0, H * 0.52, maxSpan * 1.38);
    } else if (preset === 'side') {
      this.camera.position.set(maxSpan * 1.38, H * 0.52, 0);
    } else {
      this.camera.position.set(W * 0.88, H * 1.45 + maxSpan * 0.45, D * 1.08);
    }
    this.controls.update();
  }

  setSnapEnabled(enabled) {
    this.snapEnabled = Boolean(enabled);
  }

  setDrawPartitionMode(presetIdOrNull) {
    this.drawPartitionPreset = presetIdOrNull || null;
    this._clearGroup(this.drawPreviewGroup);
    if (this.drawPartitionPreset) {
      this.setProbeMode(false);
      this.renderer.domElement.style.cursor = 'crosshair';
    } else {
      this.renderer.domElement.style.cursor = 'default';
    }
  }

  setProbeMode(enabled) {
    this.probeMode = Boolean(enabled);
    if (this.probeMode) {
      this.drawPartitionPreset = null;
      this._clearGroup(this.drawPreviewGroup);
    } else {
      this.probeGroup.visible = false;
      this.probePos.active = false;
      if (this.callbacks.onProbeSample) {
        this.callbacks.onProbeSample({ active: false });
      }
    }
  }

  setVisOptions(partial) {
    Object.assign(this.visOptions, partial);
    this.applyVisOptions();
  }

  applyVisOptions() {
    this.particleSystem.visible = Boolean(this.visOptions.particles);
    this.sliceYMesh.visible = Boolean(this.visOptions.sliceY);
    this.zoneLabelsGroup.visible = Boolean(this.visOptions.zoneLabels);
    this.sliceVMesh.visible = Boolean(this.visOptions.sliceVertical);
    this.volumePoints.visible = Boolean(this.visOptions.volume);
    this.vectorInstanced.visible = Boolean(this.visOptions.vectors);
    this.ceilingPlaneGroup.visible = Boolean(this.visOptions.ceiling);
    this.rulersGroup.visible = Boolean(this.visOptions.rulers);

    if (this.currentState) {
      this._updateSliceTransforms(this.currentState.room);
      this._refreshSlicesNow();
      this._updateZoneFloorBadges();
      if (this.visOptions.volume || this.visOptions.vectors) {
        this._refreshVolumeAndVectors();
      }
    }
  }

  _updateSliceTransforms(room) {
    const W = room.width;
    const D = room.depth;
    const H = room.height;

    const y = clamp(Number(this.visOptions.sliceYHeight) || 1.05, 0.12, H - 0.1);
    this.sliceYMesh.scale.set(W, D, 1);
    this.sliceYMesh.position.set(W * 0.5, y, D * 0.5);

    const ratio = clamp(Number(this.visOptions.sliceVerticalPos) ?? 0.5, 0.04, 0.96);
    if (this.visOptions.sliceVerticalAxis === 'z') {
      this.sliceVMesh.rotation.set(0, 0, 0);
      this.sliceVMesh.scale.set(W, H, 1);
      this.sliceVMesh.position.set(W * 0.5, H * 0.5, D * ratio);
    } else {
      this.sliceVMesh.rotation.set(0, Math.PI / 2, 0);
      this.sliceVMesh.scale.set(D, H, 1);
      this.sliceVMesh.position.set(W * ratio, H * 0.5, D * 0.5);
    }
  }

  /* ===================== 마우스 호버 온도 · 과녁 조준 · 칸막이 그리기 · 드래그 ===================== */

  _bindPointerEvents() {
    const dom = this.renderer.domElement;
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const dragPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const hoverPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -1.0);
    const hitPoint = new THREE.Vector3();

    let dragging = null;
    let aimingWind = null;
    let drawingWall = null;
    let downScreen = null;

    const toNDC = (ev) => {
      const rect = dom.getBoundingClientRect();
      ndc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
      ndc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    };

    dom.addEventListener('pointerleave', () => {
      if (this.callbacks.onHoverTemp) {
        this.callbacks.onHoverTemp({ active: false });
      }
    });

    dom.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || !this.currentState) return;
      downScreen = { x: ev.clientX, y: ev.clientY };
      toNDC(ev);
      raycaster.setFromCamera(ndc, this.camera);

      // 1. ✏️ 마우스로 칸막이 직접 그리기 모드
      if (this.drawPartitionPreset) {
        dragPlane.set(new THREE.Vector3(0, 1, 0), 0);
        if (raycaster.ray.intersectPlane(dragPlane, hitPoint)) {
          const local = this.roomGroup.worldToLocal(hitPoint.clone());
          const room = this.currentState.room;
          let sx = clamp(local.x, 0.08, room.width - 0.08);
          let sz = clamp(local.z, 0.08, room.depth - 0.08);
          if (this.snapEnabled) {
            sx = Math.round(sx * 10) / 10;
            sz = Math.round(sz * 10) / 10;
          }
          drawingWall = { sx, sz, ex: sx, ez: sz, presetId: this.drawPartitionPreset };
          this.controls.enabled = false;
        }
        return;
      }

      // 2. 온도 측정 핀 고정 모드
      if (this.probeMode) {
        dragPlane.set(new THREE.Vector3(0, 1, 0), 0);
        if (raycaster.ray.intersectPlane(dragPlane, hitPoint)) {
          const local = this.roomGroup.worldToLocal(hitPoint.clone());
          this._placeProbeAt(local.x, local.z);
        }
        return;
      }

      // 3. 🎯 바람 방향 과녁 핸들 드래그 검사 (최우선)
      if (this.windTargetHandles.length > 0) {
        const aimHits = raycaster.intersectObjects(this.windTargetHandles, true);
        if (aimHits.length > 0) {
          let hNode = aimHits[0].object;
          while (hNode && !hNode.userData?.windAimAcId) hNode = hNode.parent;
          if (hNode && hNode.userData?.windAimAcId) {
            if (this.callbacks.onDragStart) this.callbacks.onDragStart();
            aimingWind = { acId: hNode.userData.windAimAcId };
            this.controls.enabled = false;
            dom.style.cursor = 'grabbing';
            return;
          }
        }
      }

      // 4. 일반 객체 선택 및 위치 드래그
      const hits = raycaster.intersectObjects(this.interactiveRoots, true);
      if (hits.length > 0) {
        let node = hits[0].object;
        while (node && !node.userData?.entity) {
          node = node.parent;
        }
        if (node && node.userData?.entity) {
          const entity = node.userData.entity;
          this.setSelection(entity);
          if (this.callbacks.onSelect) this.callbacks.onSelect(entity);

          const worldPos = new THREE.Vector3();
          node.getWorldPosition(worldPos);
          dragPlane.set(new THREE.Vector3(0, 1, 0), -worldPos.y);

          if (raycaster.ray.intersectPlane(dragPlane, hitPoint)) {
            if (this.callbacks.onDragStart) this.callbacks.onDragStart();
            const localHit = this.roomGroup.worldToLocal(hitPoint.clone());
            dragging = {
              entity,
              node,
              offsetX: node.position.x - localHit.x,
              offsetZ: node.position.z - localHit.z,
            };
            this.controls.enabled = false;
            dom.style.cursor = 'grabbing';
          }
        }
      }
    });

    window.addEventListener('pointermove', (ev) => {
      if (!this.currentState) return;
      const room = this.currentState.room;

      // A. 칸막이 직접 그리기 프리뷰 업데이트
      if (drawingWall) {
        toNDC(ev);
        raycaster.setFromCamera(ndc, this.camera);
        dragPlane.set(new THREE.Vector3(0, 1, 0), 0);
        if (raycaster.ray.intersectPlane(dragPlane, hitPoint)) {
          const local = this.roomGroup.worldToLocal(hitPoint.clone());
          let ex = clamp(local.x, 0.08, room.width - 0.08);
          let ez = clamp(local.z, 0.08, room.depth - 0.08);
          if (this.snapEnabled) {
            ex = Math.round(ex * 10) / 10;
            ez = Math.round(ez * 10) / 10;
          }
          drawingWall.ex = ex;
          drawingWall.ez = ez;
          this._updateDrawWallPreview(drawingWall, room);
        }
        return;
      }

      // B. 🎯 바람 방향 과녁 드래그 중 실시간 풍향 회전·상하 각도 조준
      if (aimingWind) {
        toNDC(ev);
        raycaster.setFromCamera(ndc, this.camera);
        dragPlane.set(new THREE.Vector3(0, 1, 0), 0);
        if (raycaster.ray.intersectPlane(dragPlane, hitPoint)) {
          const local = this.roomGroup.worldToLocal(hitPoint.clone());
          const tx = clamp(local.x, 0.2, room.width - 0.2);
          const tz = clamp(local.z, 0.2, room.depth - 0.2);
          const ac = this.currentState.acs.find((a) => a.id === aimingWind.acId);
          if (ac) {
            const spec = getAcSpec(ac.modelId);
            const dx = tx - ac.x;
            const dz = tz - ac.z;
            const dist = Math.max(0.4, Math.hypot(dx, dz));
            const newRot = Math.round((Math.atan2(dx, dz) * 180) / Math.PI);
            const acNode = this.entityMeshMap.get(`ac:${ac.id}`);
            const nozzleY =
              (acNode ? acNode.position.y : Number(ac.y) || 0) +
              (spec.mountType === 'floor' ? spec.dimensions.h * 0.72 : 0.16);
            const newPitch = clamp(
              Math.round((Math.atan2(0.85 - nozzleY, dist) * 180) / Math.PI),
              -68,
              25
            );
            if (this.callbacks.onItemMoved) {
              this.callbacks.onItemMoved(
                { type: 'ac', id: ac.id },
                { rotation: newRot, vanePitch: newPitch }
              );
            }
            if (acNode) {
              acNode.rotation.y = (newRot * Math.PI) / 180;
            }
            this._rebuildSelectionHighlight();
          }
        }
        return;
      }

      // C. 드래그 중이 아닐 때: 커서 호버 실시간 온도·바람 툴팁 & 커서 모양 업데이트
      if (!dragging) {
        const rect = dom.getBoundingClientRect();
        const insideCanvas =
          ev.clientX >= rect.left &&
          ev.clientX <= rect.right &&
          ev.clientY >= rect.top &&
          ev.clientY <= rect.bottom;

        if (!insideCanvas) {
          if (this.callbacks.onHoverTemp) this.callbacks.onHoverTemp({ active: false });
          return;
        }

        toNDC(ev);
        raycaster.setFromCamera(ndc, this.camera);

        if (this.drawPartitionPreset || this.probeMode) {
          dom.style.cursor = 'crosshair';
        } else {
          const aimHits =
            this.windTargetHandles.length > 0
              ? raycaster.intersectObjects(this.windTargetHandles, true)
              : [];
          if (aimHits.length > 0) {
            dom.style.cursor = 'grab';
          } else {
            const hits = raycaster.intersectObjects(this.interactiveRoots, true);
            dom.style.cursor = hits.length > 0 ? 'grab' : 'default';
          }
        }

        // 마우스 포인터 위치의 실내 생활권(1.0m 높이) 온도 실시간 조회
        if (this.callbacks.onHoverTemp && ev.pointerType !== 'touch') {
          const sampleH = clamp(Number(this.visOptions.sliceYHeight) || 1.05, 0.2, room.height - 0.2);
          hoverPlane.set(new THREE.Vector3(0, 1, 0), -sampleH);
          if (raycaster.ray.intersectPlane(hoverPlane, hitPoint)) {
            const local = this.roomGroup.worldToLocal(hitPoint.clone());
            if (!isPointOutsideRoom(room, local.x, local.z)) {
              const s = this.solver.samplePoint(local.x, sampleH, local.z);
              this.callbacks.onHoverTemp({
                active: true,
                clientX: ev.clientX,
                clientY: ev.clientY,
                x: local.x,
                z: local.z,
                temp: s.temp,
                speed: s.speed,
              });
              return;
            }
          }
          this.callbacks.onHoverTemp({ active: false });
        }
        return;
      }

      // D. 객체 위치 드래그 이동
      if (this.callbacks.onHoverTemp) this.callbacks.onHoverTemp({ active: false });
      toNDC(ev);
      raycaster.setFromCamera(ndc, this.camera);
      if (!raycaster.ray.intersectPlane(dragPlane, hitPoint)) return;

      const localHit = this.roomGroup.worldToLocal(hitPoint.clone());
      let nx = localHit.x + dragging.offsetX;
      let nz = localHit.z + dragging.offsetZ;

      if (this.snapEnabled) {
        nx = Math.round(nx * 10) / 10;
        nz = Math.round(nz * 10) / 10;
      }

      nx = clamp(nx, 0.08, room.width - 0.08);
      nz = clamp(nz, 0.08, room.depth - 0.08);

      if (isPointOutsideRoom(room, nx, nz)) {
        const cw = clamp(room.cutWidth || 2.0, 0.5, room.width - 1.0);
        const cd = clamp(room.cutDepth || 1.8, 0.5, room.depth - 1.0);
        const distLeft = nx - (room.width - cw);
        const distDown = cd - nz;
        if (distLeft < distDown) nx = room.width - cw - 0.15;
        else nz = cd + 0.15;
      }

      const updatePayload = { x: Number(nx.toFixed(2)), z: Number(nz.toFixed(2)) };

      if (dragging.entity.type === 'ac') {
        const ac = this.currentState.acs.find((a) => a.id === dragging.entity.id);
        if (ac) {
          const spec = getAcSpec(ac.modelId);
          if (spec.mountType === 'wall' || spec.mountType === 'window') {
            const snapped = this._trySnapToNearestWall(
              updatePayload.x,
              updatePayload.z,
              spec.dimensions.d * 0.5 + 0.02
            );
            if (snapped) {
              updatePayload.x = Number(snapped.x.toFixed(2));
              updatePayload.z = Number(snapped.z.toFixed(2));
              updatePayload.rotation = snapped.rotation;
            }
          }
        }
      } else if (dragging.entity.type === 'env') {
        const env = (this.currentState.envElements || []).find(
          (e) => e.id === dragging.entity.id
        );
        if (env && env.mount === 'wall') {
          const snapped = this._trySnapToNearestWall(updatePayload.x, updatePayload.z, 0.08);
          if (snapped) {
            updatePayload.x = Number(snapped.x.toFixed(2));
            updatePayload.z = Number(snapped.z.toFixed(2));
            updatePayload.rotation = snapped.rotation;
          }
        }
      }

      dragging.node.position.x = updatePayload.x;
      dragging.node.position.z = updatePayload.z;
      if (updatePayload.rotation !== undefined) {
        dragging.node.rotation.y = (updatePayload.rotation * Math.PI) / 180;
      }
      this._rebuildSelectionHighlight();

      if (this.callbacks.onItemMoved) {
        this.callbacks.onItemMoved(dragging.entity, updatePayload);
      }
    });

    window.addEventListener('pointerup', (ev) => {
      if (drawingWall) {
        const len = Math.hypot(
          drawingWall.ex - drawingWall.sx,
          drawingWall.ez - drawingWall.sz
        );
        const presetId = drawingWall.presetId;
        const cx = (drawingWall.sx + drawingWall.ex) * 0.5;
        const cz = (drawingWall.sz + drawingWall.ez) * 0.5;
        const rotDeg = Math.round(
          (Math.atan2(drawingWall.ez - drawingWall.sz, drawingWall.ex - drawingWall.sx) *
            180) /
            Math.PI
        );
        drawingWall = null;
        this._clearGroup(this.drawPreviewGroup);
        this.controls.enabled = true;

        if (len >= 0.35 && this.callbacks.onPartitionDrawn) {
          this.callbacks.onPartitionDrawn({
            presetId,
            x: Number(cx.toFixed(2)),
            z: Number(cz.toFixed(2)),
            w: Number(len.toFixed(2)),
            rotation: rotDeg,
          });
        }
        return;
      }

      if (aimingWind) {
        aimingWind = null;
        this.controls.enabled = true;
        dom.style.cursor = 'grab';
        return;
      }

      if (dragging) {
        dragging = null;
        this.controls.enabled = true;
        dom.style.cursor = 'grab';
        return;
      }

      if (downScreen && !this.probeMode && !this.drawPartitionPreset) {
        const dist = Math.hypot(ev.clientX - downScreen.x, ev.clientY - downScreen.y);
        if (dist < 5) {
          toNDC(ev);
          raycaster.setFromCamera(ndc, this.camera);
          const hits = raycaster.intersectObjects(this.interactiveRoots, true);
          if (hits.length === 0 && this.selection) {
            this.setSelection(null);
            if (this.callbacks.onSelect) this.callbacks.onSelect(null);
          }
        }
      }
      downScreen = null;
    });
  }

  _updateDrawWallPreview(dw, room) {
    this._clearGroup(this.drawPreviewGroup);
    const len = Math.hypot(dw.ex - dw.sx, dw.ez - dw.sz);
    if (len < 0.1) return;

    const cx = (dw.sx + dw.ex) * 0.5;
    const cz = (dw.sz + dw.ez) * 0.5;
    const angle = Math.atan2(dw.ez - dw.sz, dw.ex - dw.sx);
    const h = Math.min(2.0, room.height);

    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(len, h, 0.09),
      new THREE.MeshBasicMaterial({
        color: '#22d3ee',
        transparent: true,
        opacity: 0.45,
      })
    );
    mesh.position.set(cx, h * 0.5, cz);
    mesh.rotation.y = -angle;

    const badge = makeTextBadgeSprite(
      `칸막이 길이 ${len.toFixed(2)}m`,
      'rgba(6, 40, 58, 0.95)',
      '#22d3ee',
      '#cffafe',
      1.35,
      0.35
    );
    badge.position.set(cx, h + 0.25, cz);

    this.drawPreviewGroup.add(mesh, badge);
  }

  _trySnapToNearestWall(x, z, wallOffset) {
    if (!this.wallSegments) return null;
    let best = null;
    let minDist = 0.62;

    for (const seg of this.wallSegments) {
      const vx = seg.x2 - seg.x1;
      const vz = seg.z2 - seg.z1;
      const lenSq = vx * vx + vz * vz;
      if (lenSq < 0.01) continue;
      let t = ((x - seg.x1) * vx + (z - seg.z1) * vz) / lenSq;
      t = clamp(t, 0.08, 0.92);
      const px = seg.x1 + vx * t;
      const pz = seg.z1 + vz * t;
      const d = Math.hypot(x - px, z - pz);
      if (d < minDist) {
        minDist = d;
        const rotDeg = Math.round((Math.atan2(seg.nx, seg.nz) * 180) / Math.PI);
        best = {
          x: px + seg.nx * wallOffset,
          z: pz + seg.nz * wallOffset,
          rotation: rotDeg,
        };
      }
    }
    return best;
  }

  _placeProbeAt(lx, lz) {
    if (!this.currentState) return;
    const room = this.currentState.room;
    const px = clamp(lx, 0.1, room.width - 0.1);
    const pz = clamp(lz, 0.1, room.depth - 0.1);
    if (isPointOutsideRoom(room, px, pz)) return;

    const py = clamp(Number(this.visOptions.sliceYHeight) || 1.05, 0.2, room.height - 0.2);
    this.probePos = { x: px, y: py, z: pz, active: true };
    this.probeGroup.position.set(px, 0, pz);
    this.probeGroup.visible = true;
    this._updateProbeReading();
  }

  _updateProbeReading() {
    if (!this.probePos.active || !this.probeGroup.visible) return;
    const s = this.solver.samplePoint(this.probePos.x, this.probePos.y, this.probePos.z);
    this.probeBadge.userData.updateText(
      `측정핀 ${s.temp.toFixed(1)}°C · ${s.speed.toFixed(2)}m/s`
    );
    if (this.callbacks.onProbeSample) {
      this.callbacks.onProbeSample({
        active: true,
        x: this.probePos.x,
        y: this.probePos.y,
        z: this.probePos.z,
        temp: s.temp,
        speed: s.speed,
      });
    }
  }

  /* ===================== 프레임별 3D 열화상 · 구역 온도 숫자 업데이트 ===================== */

  updateThermalVisuals(realDt, state, isPlaying) {
    if (!state || !this.solver.temp) return;
    const dt = clamp(realDt, 0.005, 0.05);

    for (const item of this.acAnimTargets) {
      const spec = getAcSpec(item.ac.modelId);
      const basePitch = Number(item.ac.vanePitch) ?? spec.defaultVanePitch;
      const osc =
        item.ac.enabled && item.ac.swingPitch
          ? Math.sin(this.solver.simTimeSec * 0.8) * 14
          : 0;
      item.louverPivot.rotation.x = (-clamp(basePitch + osc, -75, 45) * Math.PI) / 180;
    }

    if (this.visOptions.particles) {
      this._stepParticles(isPlaying ? dt : dt * 0.15, state);
    }

    this._sliceTimer += dt;
    if (this._sliceTimer >= 0.14) {
      this._sliceTimer = 0;
      this._refreshSlicesNow();
      this._updateOccupantBadges();
      this._updateZoneFloorBadges();
      this._updateProbeReading();
    }

    this._volTimer += dt;
    if (this._volTimer >= 0.18) {
      this._volTimer = 0;
      if (this.visOptions.volume || this.visOptions.vectors) {
        this._refreshVolumeAndVectors();
      }
    }
  }

  _updateZoneFloorBadges() {
    if (!this.visOptions.zoneLabels || !this.currentState || !this.solver.temp) return;
    const metrics = this.solver.computeMetrics(
      this.currentState.acs,
      this.currentState.obstacles,
      this.currentState.envElements || []
    );

    const seen = new Set();
    for (const z of metrics.zoneReadings) {
      seen.add(z.id);
      let sprite = this.zoneBadgeMap.get(z.id);
      if (!sprite) {
        sprite = makeTextBadgeSprite(
          `${z.temp.toFixed(1)}°C`,
          'rgba(10, 24, 38, 0.88)',
          'rgba(56, 189, 248, 0.65)',
          '#f0f9ff',
          1.16,
          0.37
        );
        this.zoneLabelsGroup.add(sprite);
        this.zoneBadgeMap.set(z.id, sprite);
      }
      sprite.position.set(z.x, 0.24, z.z);

      let bg = 'rgba(15, 25, 38, 0.86)';
      let border = 'rgba(148, 163, 184, 0.55)';
      let txt = '#f8fafc';
      let tag = `${z.temp.toFixed(1)}°C`;

      if (z.temp <= 24.8) {
        bg = 'rgba(8, 42, 52, 0.9)';
        border = '#2dd4bf';
        txt = '#ccfbf1';
        tag = `${z.temp.toFixed(1)}°C 시원`;
      } else if (z.temp >= 28.0) {
        bg = 'rgba(58, 22, 14, 0.9)';
        border = '#fb923c';
        txt = '#ffedd5';
        tag = `${z.temp.toFixed(1)}°C 더움`;
      }

      sprite.userData.updateText(tag, bg, border, txt);
    }

    for (const [key, sp] of this.zoneBadgeMap.entries()) {
      if (!seen.has(key)) {
        this.zoneLabelsGroup.remove(sp);
        this.zoneBadgeMap.delete(key);
      }
    }
  }

  _stepParticles(dt, state) {
    const { room, acs } = state;
    const activeAcs = acs.filter((a) => a.enabled);
    const activeNozzles = [];
    for (const ac of activeAcs) {
      const nzs = this.solver.getAcNozzles(ac);
      for (const n of nzs) activeNozzles.push(n);
    }

    const { nx, ny, nz, dx, dy, dz } = this.solver;

    for (let i = 0; i < this.particleCount; i++) {
      const i3 = i * 3;
      this.particleAge[i] += dt;

      let px = this.particlePos[i3];
      let py = this.particlePos[i3 + 1];
      let pz = this.particlePos[i3 + 2];

      const outOfBounds =
        px <= 0.05 ||
        px >= room.width - 0.05 ||
        py <= 0.04 ||
        py >= room.height - 0.04 ||
        pz <= 0.05 ||
        pz >= room.depth - 0.05;

      if (
        this.particleAge[i] >= this.particleMaxAge[i] ||
        outOfBounds ||
        (px === 0 && py === 0 && pz === 0)
      ) {
        this.particleAge[i] = 0;
        this.particleMaxAge[i] = 2.2 + Math.random() * 3.4;

        if (activeNozzles.length > 0 && Math.random() < 0.72) {
          const nzPt = activeNozzles[i % activeNozzles.length];
          px = clamp(nzPt.x + (Math.random() - 0.5) * 0.22, 0.08, room.width - 0.08);
          py = clamp(nzPt.y + (Math.random() - 0.5) * 0.14, 0.08, room.height - 0.08);
          pz = clamp(nzPt.z + (Math.random() - 0.5) * 0.22, 0.08, room.depth - 0.08);
        } else {
          px = 0.15 + Math.random() * (room.width - 0.3);
          py = 0.15 + Math.random() * (room.height - 0.3);
          pz = 0.15 + Math.random() * (room.depth - 0.3);
          if (isPointOutsideRoom(room, px, pz)) {
            px = Math.min(px, room.width - (room.cutWidth || 2) - 0.2);
          }
        }
      } else {
        const vx = this.solver.sampleFieldTrilinear(this.solver.u, px, py, pz);
        const vy = this.solver.sampleFieldTrilinear(this.solver.v, px, py, pz);
        const vz = this.solver.sampleFieldTrilinear(this.solver.w, px, py, pz);

        const nextX = px + vx * dt * 0.92 + (Math.random() - 0.5) * 0.012;
        const nextY = py + vy * dt * 0.92 + (Math.random() - 0.5) * 0.008;
        const nextZ = pz + vz * dt * 0.92 + (Math.random() - 0.5) * 0.012;

        const cix = clamp(Math.floor(nextX / dx), 0, nx - 1);
        const ciy = clamp(Math.floor(nextY / dy), 0, ny - 1);
        const ciz = clamp(Math.floor(nextZ / dz), 0, nz - 1);
        const blk = this.solver.blockage[this.solver.idx(cix, ciy, ciz)];

        if (blk >= 0.95) {
          const tryX =
            this.solver.blockage[
              this.solver.idx(
                cix,
                clamp(Math.floor(py / dy), 0, ny - 1),
                clamp(Math.floor(pz / dz), 0, nz - 1)
              )
            ];
          const tryZ =
            this.solver.blockage[
              this.solver.idx(
                clamp(Math.floor(px / dx), 0, nx - 1),
                clamp(Math.floor(py / dy), 0, ny - 1),
                ciz
              )
            ];
          if (tryX < 0.95) px = nextX;
          if (tryZ < 0.95) pz = nextZ;
          py = clamp(py + 0.02, 0.08, room.height - 0.08);
        } else {
          px = nextX;
          py = nextY;
          pz = nextZ;
        }
      }

      this.particlePos[i3] = px;
      this.particlePos[i3 + 1] = py;
      this.particlePos[i3 + 2] = pz;

      const t = this.solver.sampleFieldTrilinear(this.solver.temp, px, py, pz);
      const [r, g, b] = temperatureToRGB(t);
      this.particleCol[i3] = r / 255;
      this.particleCol[i3 + 1] = g / 255;
      this.particleCol[i3 + 2] = b / 255;
    }

    this.particleSystem.geometry.attributes.position.needsUpdate = true;
    this.particleSystem.geometry.attributes.color.needsUpdate = true;
  }

  _refreshSlicesNow() {
    if (!this.currentState || !this.solver.temp) return;
    const room = this.currentState.room;

    if (this.visOptions.sliceY) {
      const cw = this.sliceYCanvas.width;
      const ch = this.sliceYCanvas.height;
      const ctx = this.sliceYCanvas.getContext('2d');
      const img = ctx.createImageData(cw, ch);
      const data = img.data;
      const y = clamp(Number(this.visOptions.sliceYHeight) || 1.05, 0.1, room.height - 0.1);

      for (let py = 0; py < ch; py++) {
        const z = ((py + 0.5) / ch) * room.depth;
        for (let px = 0; px < cw; px++) {
          const x = ((px + 0.5) / cw) * room.width;
          const idx4 = (py * cw + px) * 4;

          if (isPointOutsideRoom(room, x, z)) {
            data[idx4 + 3] = 0;
            continue;
          }

          const t = this.solver.sampleFieldTrilinear(this.solver.temp, x, y, z);
          const [r, g, b] = temperatureToRGB(t);
          const isoDist = Math.abs(((t * 10) % 15) - 7.5);
          const isContour = isoDist < 0.55;

          data[idx4] = isContour ? Math.min(255, r + 48) : r;
          data[idx4 + 1] = isContour ? Math.min(255, g + 48) : g;
          data[idx4 + 2] = isContour ? Math.min(255, b + 48) : b;
          data[idx4 + 3] = isContour ? 238 : 205;
        }
      }
      ctx.putImageData(img, 0, 0);
      this.sliceYTex.needsUpdate = true;
    }

    if (this.visOptions.sliceVertical) {
      const cw = this.sliceVCanvas.width;
      const ch = this.sliceVCanvas.height;
      const ctx = this.sliceVCanvas.getContext('2d');
      const img = ctx.createImageData(cw, ch);
      const data = img.data;
      const ratio = clamp(Number(this.visOptions.sliceVerticalPos) ?? 0.5, 0.04, 0.96);
      const isZAxis = this.visOptions.sliceVerticalAxis === 'z';

      for (let py = 0; py < ch; py++) {
        const y = (1 - (py + 0.5) / ch) * room.height;
        for (let px = 0; px < cw; px++) {
          const uCoord = (px + 0.5) / cw;
          const x = isZAxis ? uCoord * room.width : room.width * ratio;
          const z = isZAxis ? room.depth * ratio : (1 - uCoord) * room.depth;
          const idx4 = (py * cw + px) * 4;

          if (isPointOutsideRoom(room, x, z)) {
            data[idx4 + 3] = 0;
            continue;
          }

          const t = this.solver.sampleFieldTrilinear(this.solver.temp, x, y, z);
          const [r, g, b] = temperatureToRGB(t);
          const isoDist = Math.abs(((t * 10) % 15) - 7.5);
          const isContour = isoDist < 0.55;

          data[idx4] = isContour ? Math.min(255, r + 48) : r;
          data[idx4 + 1] = isContour ? Math.min(255, g + 48) : g;
          data[idx4 + 2] = isContour ? Math.min(255, b + 48) : b;
          data[idx4 + 3] = 210;
        }
      }
      ctx.putImageData(img, 0, 0);
      this.sliceVTex.needsUpdate = true;
    }
  }

  _refreshVolumeAndVectors() {
    const { nx, ny, nz, dx, dy, dz } = this.solver;
    if (!this.solver.temp) return;

    const stepXZ = nx > 28 || nz > 28 ? 2 : 1;
    const stepY = ny > 14 ? 2 : 1;

    if (this.visOptions.volume) {
      let count = 0;
      const hotOnly = Boolean(this.visOptions.volumeHotOnly);
      for (let iy = 0; iy < ny; iy += stepY) {
        const y = (iy + 0.5) * dy;
        for (let iz = 0; iz < nz; iz += stepXZ) {
          const z = (iz + 0.5) * dz;
          for (let ix = 0; ix < nx; ix += stepXZ) {
            if (count >= this.maxVolumePoints) break;
            const id = this.solver.idx(ix, iy, iz);
            if (this.solver.outside[id] || this.solver.blockage[id] >= 0.99) continue;

            const t = this.solver.temp[id];
            if (hotOnly && t < 26.8) continue;

            const c3 = count * 3;
            this.volPos[c3] = (ix + 0.5) * dx;
            this.volPos[c3 + 1] = y;
            this.volPos[c3 + 2] = z;

            const [r, g, b] = temperatureToRGB(t);
            this.volCol[c3] = r / 255;
            this.volCol[c3 + 1] = g / 255;
            this.volCol[c3 + 2] = b / 255;
            count++;
          }
        }
      }
      this.volumePoints.geometry.setDrawRange(0, count);
      this.volumePoints.geometry.attributes.position.needsUpdate = true;
      this.volumePoints.geometry.attributes.color.needsUpdate = true;
    }

    if (this.visOptions.vectors) {
      const dummy = new THREE.Object3D();
      const color = new THREE.Color();
      const dir = new THREE.Vector3();
      const vStepXZ = Math.max(2, Math.floor(nx / 11));
      const vStepY = Math.max(2, Math.floor(ny / 6));
      let vCount = 0;

      for (let iy = 1; iy < ny; iy += vStepY) {
        const y = (iy + 0.5) * dy;
        for (let iz = 1; iz < nz; iz += vStepXZ) {
          const z = (iz + 0.5) * dz;
          for (let ix = 1; ix < nx; ix += vStepXZ) {
            if (vCount >= this.maxVectors) break;
            const id = this.solver.idx(ix, iy, iz);
            if (this.solver.outside[id] || this.solver.blockage[id] >= 0.95) continue;

            const vx = this.solver.u[id];
            const vy = this.solver.v[id];
            const vz = this.solver.w[id];
            const speed = Math.hypot(vx, vy, vz);
            if (speed < 0.08) continue;

            const x = (ix + 0.5) * dx;
            dummy.position.set(x, y, z);
            dir.set(vx, vy, vz).normalize();
            dummy.lookAt(x + dir.x, y + dir.y, z + dir.z);
            const s = clamp(0.65 + speed * 0.35, 0.65, 2.1);
            dummy.scale.set(1, 1, s);
            dummy.updateMatrix();
            this.vectorInstanced.setMatrixAt(vCount, dummy.matrix);

            const [r, g, b] = temperatureToRGB(this.solver.temp[id]);
            color.setRGB(r / 255, g / 255, b / 255);
            this.vectorInstanced.setColorAt(vCount, color);
            vCount++;
          }
        }
      }
      this.vectorInstanced.count = vCount;
      this.vectorInstanced.instanceMatrix.needsUpdate = true;
      if (this.vectorInstanced.instanceColor) {
        this.vectorInstanced.instanceColor.needsUpdate = true;
      }
    }
  }

  _updateOccupantBadges() {
    if (!this.currentState) return;
    const humidityPenalty = (this.solver.currentHumidity - 50) * 0.035;
    for (const [, entry] of this.occupantBadges) {
      const { badge, obs } = entry;
      const sampleY = clamp(
        (Number(obs.y) || 0) + 1.15,
        0.3,
        this.currentState.room.height - 0.2
      );
      const pt = this.solver.samplePoint(obs.x, sampleY, obs.z);
      const felt = pt.temp + humidityPenalty - Math.min(2.2, Math.sqrt(pt.speed) * 0.9);

      let bg = 'rgba(12, 34, 46, 0.92)';
      let border = '#38bdf8';
      let txt = '#e0f2fe';
      if (felt >= 27.5) {
        bg = 'rgba(54, 20, 18, 0.92)';
        border = '#f97316';
        txt = '#ffedd5';
      } else if (felt <= 25.2) {
        bg = 'rgba(10, 38, 34, 0.92)';
        border = '#2dd4bf';
        txt = '#ccfbf1';
      }

      badge.userData.updateText(
        `체감 ${felt.toFixed(1)}°C · ${pt.speed.toFixed(1)}m/s`,
        bg,
        border,
        txt
      );
    }
  }

  render() {
    this.controls.update();

    const camDir = new THREE.Vector3()
      .subVectors(this.controls.target, this.camera.position)
      .normalize();

    for (const w of this.cutawayWalls) {
      const dot = camDir.dot(w.normal);
      const targetOpacity = dot > 0.12 ? 0.08 : 0.86;
      w.mesh.material.opacity += (targetOpacity - w.mesh.material.opacity) * 0.18;
      w.mesh.material.depthWrite = w.mesh.material.opacity > 0.45;
      if (w.windowMesh) {
        w.windowMesh.material.opacity = w.mesh.material.opacity * 0.42;
      }
    }

    if (this.ceilingSlabMesh && this.currentState) {
      const lookingUp = this.camera.position.y < this.currentState.room.height * 0.88;
      const targetCeilOp = lookingUp ? 0.48 : 0.09;
      this.ceilingSlabMesh.material.opacity +=
        (targetCeilOp - this.ceilingSlabMesh.material.opacity) * 0.15;
    }

    this.renderer.render(this.scene, this.camera);
  }

  resize() {
    const w = Math.max(200, this.container.clientWidth);
    const h = Math.max(200, this.container.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }
}
