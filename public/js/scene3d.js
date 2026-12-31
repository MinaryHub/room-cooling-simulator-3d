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
    1.5,
    size / 2,
    size / 2,
    size / 2
  );
  grad.addColorStop(0.0, 'rgba(255,255,255,1.0)');
  grad.addColorStop(0.32, 'rgba(255,255,255,0.62)');
  grad.addColorStop(0.7, 'rgba(255,255,255,0.16)');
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

  // 매트 다크 포세린 스톤 베이스
  ctx.fillStyle = '#181d27';
  ctx.fillRect(0, 0, size, size);

  // 미세한 건축 석재 질감 그레인
  for (let i = 0; i < 420; i++) {
    const gx = (i * 73) % size;
    const gy = (i * 137) % size;
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.014)' : 'rgba(0,0,0,0.025)';
    ctx.fillRect(gx, gy, 2, 2);
  }

  // 절제된 헤어라인 타일 줄눈 (1m 단위)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.03)';
  ctx.lineWidth = 1.5;
  ctx.strokeRect(0.75, 0.75, size - 1.5, size - 1.5);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 4;
  return tex;
}

/**
 * 모서리가 부드럽게 라운딩된 건축·가전용 박스 지오메트리 생성
 */
function createRoundedBoxGeo(w, h, d, radius = 0.035) {
  const r = Math.min(radius, w * 0.28, h * 0.28, d * 0.28);
  const ew = Math.max(0.01, w - r * 0.6);
  const eh = Math.max(0.01, h - r * 0.6);
  const ed = Math.max(0.01, d - r * 1.2);
  const hw = ew * 0.5;
  const hh = eh * 0.5;
  const cr = Math.min(r, hw * 0.85, hh * 0.85);

  const shape = new THREE.Shape();
  shape.moveTo(-hw + cr, -hh);
  shape.lineTo(hw - cr, -hh);
  shape.quadraticCurveTo(hw, -hh, hw, -hh + cr);
  shape.lineTo(hw, hh - cr);
  shape.quadraticCurveTo(hw, hh, hw - cr, hh);
  shape.lineTo(-hw + cr, hh);
  shape.quadraticCurveTo(-hw, hh, -hw, hh - cr);
  shape.lineTo(-hw, -hh + cr);
  shape.quadraticCurveTo(-hw, -hh, -hw + cr, -hh);

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: ed,
    bevelEnabled: true,
    bevelSegments: 3,
    steps: 1,
    bevelSize: r * 0.3,
    bevelThickness: r * 0.3,
    curveSegments: 6,
  });
  geo.center();
  return geo;
}

/**
 * 미니멀 다크 글래스 캡슐형 3D 배지 스프라이트 (컬러 박스 테두리 대신 절제된 헤어라인 + 상태 도트)
 */
function makeTextBadgeSprite(
  text,
  bgColor = 'rgba(11, 15, 23, 0.84)',
  borderColor = 'rgba(255, 255, 255, 0.16)',
  textColor = '#f1f5f9',
  scaleW = 1.0,
  scaleH = 0.28,
  dotColor = null
) {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 96;
  const tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  const mat = new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthTest: false,
  });
  const sprite = new THREE.Sprite(mat);
  const targetH = Math.max(0.22, scaleH * 1.15);
  sprite.scale.set(scaleW, targetH, 1);
  sprite.renderOrder = 25;

  sprite.userData.updateText = (
    newText,
    newBg = bgColor,
    newBorder = borderColor,
    newColor = textColor,
    newDot = dotColor
  ) => {
    const cacheKey = `${newText}|${newBg}|${newBorder}|${newColor}|${newDot || ''}`;
    if (sprite.userData.lastKey === cacheKey) return;
    sprite.userData.lastKey = cacheKey;

    const measureCtx = canvas.getContext('2d');
    const fontStr =
      '600 34px "Pretendard Variable", "Pretendard", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    measureCtx.font = fontStr;
    const textWidth = measureCtx.measureText(newText).width;
    const dotSpace = newDot ? 30 : 0;
    const pillH = 74;
    const pillW = Math.max(128, Math.ceil(textWidth + dotSpace + 52));
    const nextW = pillW + 20;
    const nextH = 94;

    if (canvas.width !== nextW || canvas.height !== nextH) {
      canvas.width = nextW;
      canvas.height = nextH;
      tex.dispose();
    }

    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const px = 10;
    const py = (canvas.height - pillH) * 0.5;
    const r = pillH * 0.5;

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.36)';
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = newBg;
    ctx.beginPath();
    ctx.roundRect(px, py, pillW, pillH, r);
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = newBorder;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(px, py, pillW, pillH, r);
    ctx.stroke();

    const centerY = canvas.height * 0.5 + 1;
    let textCenterX = canvas.width * 0.5;

    if (newDot) {
      const dotX = px + 26;
      ctx.fillStyle = newDot;
      ctx.beginPath();
      ctx.arc(dotX, canvas.height * 0.5, 7.5, 0, Math.PI * 2);
      ctx.fill();
      textCenterX = px + 38 + (pillW - 54) * 0.5;
    }

    ctx.fillStyle = newColor;
    ctx.font = fontStr;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(newText, textCenterX, centerY);

    sprite.scale.set((canvas.width / canvas.height) * targetH, targetH, 1);
    tex.needsUpdate = true;
  };

  sprite.userData.updateText(text, bgColor, borderColor, textColor, dotColor);
  return sprite;
}

export class RoomCoolingScene3D {
  constructor(container, solver, callbacks = {}) {
    this.container = container;
    this.solver = solver;
    this.callbacks = callbacks;

    this.scene = new THREE.Scene();
    this.scene.background = null;

    const w = Math.max(300, container.clientWidth);
    const h = Math.max(300, container.clientHeight);
    this.camera = new THREE.PerspectiveCamera(41, w / h, 0.1, 160);
    this.camera.position.set(7.6, 6.7, 8.8);

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.renderer.domElement.style.touchAction = 'none';
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.065;
    this.controls.maxPolarAngle = Math.PI * 0.53;
    this.controls.minDistance = 2.0;
    this.controls.maxDistance = 45;
    this.controls.target.set(0, 1.15, 0);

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
      ceiling: false,
      rulers: true,
    };

    this._initParticles();
    this._initSlicePlanes();
    this._initVolumeAndVectors();
    this._initProbeMarker();
    this._bindPointerEvents();
  }

  _setupLights() {
    // 3점 건축 스튜디오 라이팅 (따뜻한 키 라이트 + 스카이 앰비언트 + 소프트 림 라이트)
    const hemi = new THREE.HemisphereLight('#e2ecf8', '#141b26', 1.05);
    this.scene.add(hemi);

    const keyLight = new THREE.DirectionalLight('#fffdf8', 1.38);
    keyLight.position.set(9.5, 17.5, 11.5);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.camera.near = 1;
    keyLight.shadow.camera.far = 52;
    keyLight.shadow.camera.left = -15;
    keyLight.shadow.camera.right = 15;
    keyLight.shadow.camera.top = 15;
    keyLight.shadow.camera.bottom = -15;
    keyLight.shadow.bias = -0.0005;
    keyLight.shadow.normalBias = 0.015;
    this.scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight('#93c5fd', 0.42);
    rimLight.position.set(-10, 8, -9);
    this.scene.add(rimLight);

    const bounceLight = new THREE.DirectionalLight('#fde68a', 0.14);
    bounceLight.position.set(-4, 3, 10);
    this.scene.add(bounceLight);
  }

  _initParticles() {
    this.particleCount = 2200;
    this.particlePos = new Float32Array(this.particleCount * 3);
    this.particleCol = new Float32Array(this.particleCount * 3);
    this.particleAge = new Float32Array(this.particleCount);
    this.particleMaxAge = new Float32Array(this.particleCount);

    for (let i = 0; i < this.particleCount; i++) {
      this.particleAge[i] = Math.random() * 4;
      this.particleMaxAge[i] = 2.5 + Math.random() * 3.2;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.particlePos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(this.particleCol, 3));

    const mat = new THREE.PointsMaterial({
      size: 0.095,
      map: this.spriteTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.82,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    this.particleSystem = new THREE.Points(geo, mat);
    this.particleSystem.frustumCulled = false;
    this.visualsGroup.add(this.particleSystem);
  }

  _initSlicePlanes() {
    // 고해상도 180x180 소프트 열화상 필드 (외곽 파란 테두리 박스 제거)
    this.sliceYCanvas = document.createElement('canvas');
    this.sliceYCanvas.width = 180;
    this.sliceYCanvas.height = 180;
    this.sliceYTex = new THREE.CanvasTexture(this.sliceYCanvas);
    this.sliceYTex.minFilter = THREE.LinearFilter;
    this.sliceYTex.magFilter = THREE.LinearFilter;

    const matY = new THREE.MeshBasicMaterial({
      map: this.sliceYTex,
      transparent: true,
      opacity: 0.56,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.sliceYMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), matY);
    this.sliceYMesh.rotation.x = -Math.PI / 2;
    this.sliceYMesh.renderOrder = 6;
    this.visualsGroup.add(this.sliceYMesh);

    this.sliceVCanvas = document.createElement('canvas');
    this.sliceVCanvas.width = 160;
    this.sliceVCanvas.height = 112;
    this.sliceVTex = new THREE.CanvasTexture(this.sliceVCanvas);
    this.sliceVTex.minFilter = THREE.LinearFilter;
    this.sliceVTex.magFilter = THREE.LinearFilter;

    const matV = new THREE.MeshBasicMaterial({
      map: this.sliceVTex,
      transparent: true,
      opacity: 0.62,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    this.sliceVMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), matV);
    this.sliceVMesh.visible = false;
    this.sliceVMesh.renderOrder = 7;

    const borderV = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.PlaneGeometry(1, 1)),
      new THREE.LineBasicMaterial({ color: '#e2e8f0', transparent: true, opacity: 0.35 })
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
      size: 0.42,
      map: this.spriteTex,
      vertexColors: true,
      transparent: true,
      opacity: 0.32,
      depthWrite: false,
    });
    this.volumePoints = new THREE.Points(volGeo, volMat);
    this.volumePoints.visible = false;
    this.volumePoints.frustumCulled = false;
    this.visualsGroup.add(this.volumePoints);

    const coneGeo = new THREE.ConeGeometry(0.036, 0.2, 8);
    coneGeo.rotateX(Math.PI / 2);
    const coneMat = new THREE.MeshBasicMaterial({
      color: '#ffffff',
      transparent: true,
      opacity: 0.72,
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
      new THREE.CylinderGeometry(0.01, 0.01, 1.08, 10),
      new THREE.MeshBasicMaterial({ color: '#e2e8f0', transparent: true, opacity: 0.65 })
    );
    stem.position.y = 0.54;

    const baseRing = new THREE.Mesh(
      new THREE.RingGeometry(0.09, 0.12, 24),
      new THREE.MeshBasicMaterial({
        color: '#38bdf8',
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.7,
      })
    );
    baseRing.rotation.x = -Math.PI / 2;
    baseRing.position.y = 0.01;

    const sphere = new THREE.Mesh(
      new THREE.SphereGeometry(0.055, 18, 18),
      new THREE.MeshStandardMaterial({
        color: '#f8fafc',
        emissive: '#38bdf8',
        emissiveIntensity: 0.75,
        roughness: 0.2,
      })
    );
    sphere.position.y = 1.08;

    this.probeBadge = makeTextBadgeSprite(
      '25.0°C · 0.00m/s',
      'rgba(10, 15, 24, 0.88)',
      'rgba(255, 255, 255, 0.18)',
      '#f8fafc',
      1.26,
      0.31,
      '#38bdf8'
    );
    this.probeBadge.position.y = 1.42;

    this.probeGroup.add(baseRing, stem, sphere, this.probeBadge);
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
      roughness: 0.76,
      metalness: 0.06,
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

    // 건축 모형 스타일 다단 베이스 슬래브 (Plinth)
    const slabGeo = new THREE.ExtrudeGeometry(shape, {
      depth: 0.12,
      bevelEnabled: true,
      bevelThickness: 0.012,
      bevelSize: 0.012,
      bevelSegments: 2,
    });
    slabGeo.rotateX(Math.PI / 2);
    const slabMesh = new THREE.Mesh(
      slabGeo,
      new THREE.MeshStandardMaterial({
        color: '#10141d',
        roughness: 0.88,
        metalness: 0.1,
      })
    );
    slabMesh.position.y = -0.013;
    this.structureGroup.add(slabMesh);

    // 천장 슬래브 및 은은한 천장 격자 (기본 숨김, 옵션에서 토글 가능)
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
      opacity: 0.07,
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
      new THREE.LineBasicMaterial({ color: '#94a3b8', transparent: true, opacity: 0.11 })
    );
    this.ceilingPlaneGroup.add(ceilGrid);

    // 실내를 어지럽히지 않는 깔끔한 외곽 건축 CAD 치수선
    const dimPts = [];
    const dimOff = 0.26;
    // 가로(W) 외곽 치수선 (전면 바닥 바깥)
    dimPts.push(new THREE.Vector3(0, 0.01, D + dimOff), new THREE.Vector3(W, 0.01, D + dimOff));
    dimPts.push(new THREE.Vector3(0, 0.01, D + 0.08), new THREE.Vector3(0, 0.01, D + dimOff + 0.08));
    dimPts.push(new THREE.Vector3(W, 0.01, D + 0.08), new THREE.Vector3(W, 0.01, D + dimOff + 0.08));

    // 세로(D) 외곽 치수선 (좌측 바닥 바깥)
    dimPts.push(new THREE.Vector3(-dimOff, 0.01, 0), new THREE.Vector3(-dimOff, 0.01, D));
    dimPts.push(new THREE.Vector3(-0.08, 0.01, 0), new THREE.Vector3(-dimOff - 0.08, 0.01, 0));
    dimPts.push(new THREE.Vector3(-0.08, 0.01, D), new THREE.Vector3(-dimOff - 0.08, 0.01, D));

    // 천장고(H) 수직 스케일 바
    dimPts.push(new THREE.Vector3(-dimOff, 0, 0), new THREE.Vector3(-dimOff, H, 0));
    dimPts.push(new THREE.Vector3(-dimOff - 0.08, H, 0), new THREE.Vector3(-0.08, H, 0));
    for (let yTick = 1.0; yTick < H - 0.15; yTick += 1.0) {
      dimPts.push(
        new THREE.Vector3(-dimOff - 0.05, yTick, 0),
        new THREE.Vector3(-dimOff + 0.05, yTick, 0)
      );
    }

    const dimLines = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(dimPts),
      new THREE.LineBasicMaterial({ color: '#94a3b8', transparent: true, opacity: 0.32 })
    );
    this.rulersGroup.add(dimLines);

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
    const wallThick = 0.095;

    for (const seg of wallSegments) {
      const len = Math.hypot(seg.x2 - seg.x1, seg.z2 - seg.z1);
      const cx = (seg.x1 + seg.x2) * 0.5;
      const cz = (seg.z1 + seg.z2) * 0.5;
      const angle = Math.atan2(seg.z2 - seg.z1, seg.x2 - seg.x1);

      const wallMat = new THREE.MeshStandardMaterial({
        color: '#252d3a',
        roughness: 0.82,
        metalness: 0.04,
        transparent: true,
        opacity: 0.9,
      });

      const wallGeo = new THREE.BoxGeometry(len + wallThick * 0.5, H, wallThick);
      const wallMesh = new THREE.Mesh(wallGeo, wallMat);
      wallMesh.position.set(
        cx - seg.nx * (wallThick * 0.5),
        H * 0.5,
        cz - seg.nz * (wallThick * 0.5)
      );
      wallMesh.rotation.y = -angle;
      wallMesh.receiveShadow = true;

      // 상단 코핑(벽체 상부 단면 마감)과 하단 걸레받이 몰딩으로 세련된 건축 디테일 표현
      const copingMat = new THREE.MeshStandardMaterial({
        color: '#394457',
        roughness: 0.65,
        transparent: true,
        opacity: 0.9,
      });
      const copingMesh = new THREE.Mesh(
        new THREE.BoxGeometry(len + wallThick * 0.52, 0.018, wallThick * 1.04),
        copingMat
      );
      copingMesh.position.y = H * 0.5 + 0.004;
      wallMesh.add(copingMesh);

      const baseMat = new THREE.MeshStandardMaterial({
        color: '#161b24',
        roughness: 0.7,
        transparent: true,
        opacity: 0.85,
      });
      const baseboard = new THREE.Mesh(
        new THREE.BoxGeometry(len, 0.065, 0.016),
        baseMat
      );
      baseboard.position.set(0, -H * 0.5 + 0.033, wallThick * 0.5 + 0.004);
      wallMesh.add(baseboard);

      this.structureGroup.add(wallMesh);

      let windowMesh = null;
      if (room.windowWall && room.windowWall === seg.tag && len > 1.4) {
        const winW = Math.min(len * 0.6, 3.6);
        const winH = Math.min(H * 0.54, 1.75);
        const winMat = new THREE.MeshStandardMaterial({
          color: '#fcd34d',
          emissive: '#f59e0b',
          emissiveIntensity: 0.28,
          transparent: true,
          opacity: 0.28,
          roughness: 0.15,
        });
        windowMesh = new THREE.Mesh(new THREE.BoxGeometry(winW, winH, wallThick * 1.12), winMat);
        windowMesh.position.set(0, 0.1, 0);
        wallMesh.add(windowMesh);
      }

      this.cutawayWalls.push({
        mesh: wallMesh,
        copingMesh,
        baseboard,
        windowMesh,
        normal: new THREE.Vector3(seg.nx, 0, seg.nz),
      });
    }

    // 절제된 미니멀 치수 캡슐 라벨
    const dimBg = 'rgba(11, 15, 23, 0.74)';
    const dimBorder = 'rgba(255, 255, 255, 0.11)';
    const dimTxt = '#cbd5e1';

    const wLabel = makeTextBadgeSprite(`${W.toFixed(1)} m`, dimBg, dimBorder, dimTxt, 0.76, 0.23);
    wLabel.position.set(W * 0.5, 0.08, D + 0.46);

    const dLabel = makeTextBadgeSprite(`${D.toFixed(1)} m`, dimBg, dimBorder, dimTxt, 0.76, 0.23);
    dLabel.position.set(-0.5, 0.08, D * 0.5);

    const hLabel = makeTextBadgeSprite(
      `H ${H.toFixed(2)} m`,
      dimBg,
      'rgba(148, 163, 184, 0.22)',
      '#e2e8f0',
      0.88,
      0.24
    );
    hLabel.position.set(-0.48, H, 0.0);

    this.rulersGroup.add(wLabel, dLabel, hLabel);

    if (isL) {
      const cutLabel = makeTextBadgeSprite(
        `제외 ${cw.toFixed(1)}×${cd.toFixed(1)}m`,
        dimBg,
        dimBorder,
        '#94a3b8',
        1.02,
        0.24
      );
      cutLabel.position.set(W - cw * 0.5, 0.1, cd * 0.5);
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
      color: spec.bodyColor || '#f4f6f9',
      roughness: 0.24,
      metalness: 0.06,
    });
    const darkMat = new THREE.MeshStandardMaterial({
      color: spec.accentColor || '#1e2633',
      roughness: 0.42,
      metalness: 0.28,
    });
    const glowColor = ac.enabled ? '#38bdf8' : '#475569';
    const ledMat = new THREE.MeshBasicMaterial({ color: glowColor });

    const isCeilingFamily =
      spec.mountType === 'ceiling' || spec.mountType === 'ceiling-suspended';

    const dropGap = room.height - (yBase + h);
    if (isCeilingFamily && dropGap > 0.04) {
      const rodMat = new THREE.MeshStandardMaterial({
        color: '#94a3b8',
        metalness: 0.78,
        roughness: 0.22,
      });
      for (const rx of [-w * 0.35, w * 0.35]) {
        for (const rz of [-d * 0.32, d * 0.32]) {
          const rod = new THREE.Mesh(
            new THREE.CylinderGeometry(0.009, 0.009, dropGap, 10),
            rodMat
          );
          rod.position.set(rx, h + dropGap * 0.5, rz);
          root.add(rod);
        }
      }
    }

    if (spec.jetMode === 'ceiling-360') {
      const radius = w * 0.5;
      const plate = new THREE.Mesh(
        createRoundedBoxGeo(w * 1.04, h * 0.55, d * 1.04, 0.04),
        bodyMat
      );
      plate.position.y = h * 0.72;
      plate.castShadow = true;
      root.add(plate);

      const bezel = new THREE.Mesh(
        new THREE.CylinderGeometry(radius * 0.92, radius * 0.95, h * 0.72, 42),
        bodyMat
      );
      bezel.position.y = h * 0.36;
      bezel.castShadow = true;
      root.add(bezel);

      const ringOuter = new THREE.Mesh(
        new THREE.RingGeometry(radius * 0.68, radius * 0.79, 42),
        ledMat
      );
      ringOuter.rotation.x = Math.PI / 2;
      ringOuter.position.y = -0.003;
      root.add(ringOuter);

      const centerCore = new THREE.Mesh(
        new THREE.CylinderGeometry(radius * 0.58, radius * 0.58, 0.018, 36),
        bodyMat
      );
      centerCore.position.y = 0.002;
      root.add(centerCore);
    } else if (spec.mountType === 'ceiling') {
      const panel = new THREE.Mesh(createRoundedBoxGeo(w, h, d, 0.03), bodyMat);
      panel.position.y = h * 0.5;
      panel.castShadow = true;
      root.add(panel);

      const intake = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.56, 0.012, d * 0.52),
        darkMat
      );
      intake.position.y = 0.004;
      root.add(intake);

      if (spec.jetMode === 'ceiling-4way') {
        const offsets = [
          [0, d * 0.37, w * 0.6, 0.028],
          [0, -d * 0.37, w * 0.6, 0.028],
          [w * 0.37, 0, 0.028, d * 0.6],
          [-w * 0.37, 0, 0.028, d * 0.6],
        ];
        for (const [ox, oz, sw, sd] of offsets) {
          const slot = new THREE.Mesh(new THREE.BoxGeometry(sw, 0.016, sd), ledMat);
          slot.position.set(ox, 0.003, oz);
          root.add(slot);
        }
      } else if (spec.jetMode === 'ceiling-2way') {
        for (const oz of [-d * 0.37, d * 0.37]) {
          const slot = new THREE.Mesh(
            new THREE.BoxGeometry(w * 0.74, 0.018, 0.032),
            ledMat
          );
          slot.position.set(0, 0.003, oz);
          root.add(slot);
        }
      } else {
        const slot = new THREE.Mesh(
          new THREE.BoxGeometry(w * 0.76, 0.018, 0.036),
          ledMat
        );
        slot.position.set(0, 0.003, d * 0.33);
        root.add(slot);
      }
    } else if (spec.jetMode === 'portable') {
      const body = new THREE.Mesh(createRoundedBoxGeo(w, h, d, 0.045), bodyMat);
      body.position.y = h * 0.5;
      body.castShadow = true;
      root.add(body);

      const topVent = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.72, 0.032, d * 0.32),
        darkMat
      );
      topVent.position.set(0, h + 0.005, d * 0.14);
      topVent.rotation.x = 0.2;
      root.add(topVent);

      const ledLine = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.35, 0.012, 0.015),
        ledMat
      );
      ledLine.position.set(0, h * 0.88, d * 0.5 + 0.004);
      root.add(ledLine);
    } else if (spec.mountType === 'floor') {
      // 세련된 타워형 스탠드 에어컨 조형 (라운드 바디 + 슬림 플린스 베이스)
      const body = new THREE.Mesh(createRoundedBoxGeo(w, h - 0.03, d, 0.042), bodyMat);
      body.position.y = (h - 0.03) * 0.5 + 0.03;
      body.castShadow = true;
      body.receiveShadow = true;
      root.add(body);

      const base = new THREE.Mesh(
        createRoundedBoxGeo(w * 1.03, 0.032, d * 1.03, 0.012),
        darkMat
      );
      base.position.y = 0.016;
      root.add(base);

      if (spec.jetMode === 'triple-jet') {
        for (const py of [h * 0.58, h * 0.73, h * 0.88]) {
          const bezel = new THREE.Mesh(
            new THREE.CylinderGeometry(w * 0.23, w * 0.23, 0.022, 28),
            darkMat
          );
          bezel.rotation.x = Math.PI / 2;
          bezel.position.set(0, py, d * 0.5 + 0.002);
          root.add(bezel);

          const halo = new THREE.Mesh(
            new THREE.RingGeometry(w * 0.15, w * 0.19, 28),
            ledMat
          );
          halo.position.set(0, py, d * 0.5 + 0.015);
          root.add(halo);
        }
      } else if (spec.jetMode === 'commercial-top') {
        const grille = new THREE.Mesh(
          new THREE.BoxGeometry(w * 0.82, 0.3, 0.022),
          darkMat
        );
        grille.position.set(0, h - 0.26, d * 0.5 + 0.002);
        root.add(grille);

        const strip = new THREE.Mesh(
          new THREE.BoxGeometry(w * 0.5, 0.018, 0.025),
          ledMat
        );
        strip.position.set(0, h - 0.48, d * 0.5 + 0.004);
        root.add(strip);
      } else {
        // 오브제 타워 스타일: 중앙 버티컬 섀도우 갭 & 듀얼 슬림 에지 라이트
        const centerRecess = new THREE.Mesh(
          new THREE.BoxGeometry(w * 0.28, h * 0.54, 0.018),
          darkMat
        );
        centerRecess.position.set(0, h * 0.64, d * 0.5 + 0.001);
        root.add(centerRecess);

        for (const sx of [-w * 0.18, w * 0.18]) {
          const slit = new THREE.Mesh(
            new THREE.BoxGeometry(0.016, h * 0.5, 0.022),
            ledMat
          );
          slit.position.set(sx, h * 0.64, d * 0.5 + 0.004);
          root.add(slit);
        }
      }
    } else {
      // 라운드 모던 벽걸이 / 창문형 에어컨
      const body = new THREE.Mesh(createRoundedBoxGeo(w, h, d, 0.036), bodyMat);
      body.position.y = h * 0.5;
      body.castShadow = true;
      root.add(body);

      const louverPivot = new THREE.Group();
      const isWindow = spec.mountType === 'window';
      louverPivot.position.set(0, isWindow ? h * 0.66 : h * 0.22, d * 0.5 + 0.003);

      const blade = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.86, isWindow ? 0.14 : 0.038, 0.022),
        darkMat
      );
      louverPivot.add(blade);

      const ledBar = new THREE.Mesh(
        new THREE.BoxGeometry(w * 0.14, 0.012, 0.024),
        ledMat
      );
      ledBar.position.set(w * 0.3, isWindow ? h * 0.86 : h * 0.54, d * 0.5 + 0.004);
      root.add(louverPivot, ledBar);

      this.acAnimTargets.push({ ac, louverPivot });
    }

    // 절제된 미니멀 캡슐 상태 배지 + 투박한 원뿔 대신 우아한 곡선 기류 스트림 라인
    const badgeY = isCeilingFamily ? -0.22 : h + 0.2;
    if (ac.enabled) {
      const statusText = `${spec.shortName} · ${Number(ac.targetTemp).toFixed(0)}°`;
      const badge = makeTextBadgeSprite(
        statusText,
        'rgba(10, 16, 26, 0.84)',
        'rgba(255, 255, 255, 0.15)',
        '#f1f5f9',
        1.14,
        0.27,
        '#38bdf8'
      );
      badge.position.set(0, badgeY, 0);
      root.add(badge);

      const streamMat = new THREE.LineBasicMaterial({
        color: '#7dd3fc',
        transparent: true,
        opacity: 0.34,
      });

      if (spec.jetMode === 'ceiling-360') {
        const ringStream = new THREE.Mesh(
          new THREE.RingGeometry(w * 0.52, w * 0.72, 40),
          new THREE.MeshBasicMaterial({
            color: '#38bdf8',
            transparent: true,
            opacity: 0.12,
            side: THREE.DoubleSide,
            depthWrite: false,
          })
        );
        ringStream.rotation.x = Math.PI / 2;
        ringStream.position.y = -0.06;
        root.add(ringStream);
      } else if (spec.jetMode === 'ceiling-4way' || spec.jetMode === 'ceiling-2way') {
        const angles =
          spec.jetMode === 'ceiling-4way'
            ? [0, Math.PI / 2, Math.PI, (Math.PI * 3) / 2]
            : [0, Math.PI];
        for (const a of angles) {
          const sx = Math.sin(a) * (w * 0.38);
          const sz = Math.cos(a) * (d * 0.38);
          const curve = new THREE.QuadraticBezierCurve3(
            new THREE.Vector3(sx, -0.02, sz),
            new THREE.Vector3(sx * 1.9, -0.14, sz * 1.9),
            new THREE.Vector3(sx * 2.7, -0.36, sz * 2.7)
          );
          const line = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(curve.getPoints(12)),
            streamMat
          );
          root.add(line);
        }
      } else {
        const pitchRad =
          ((Number(ac.vanePitch) ?? spec.defaultVanePitch) * Math.PI) / 180;
        const startY =
          spec.mountType === 'ceiling'
            ? -0.04
            : spec.jetMode === 'portable'
            ? h * 0.96
            : spec.mountType === 'floor'
            ? h * 0.7
            : spec.mountType === 'window'
            ? h * 0.66
            : h * 0.22;

        for (const lat of [-w * 0.22, 0, w * 0.22]) {
          const p0 = new THREE.Vector3(lat, startY, d * 0.5 + 0.03);
          const p1 = new THREE.Vector3(
            lat * 1.25,
            startY + Math.sin(pitchRad) * 0.48,
            d * 0.5 + Math.cos(pitchRad) * 0.52
          );
          const p2 = new THREE.Vector3(
            lat * 1.6,
            startY + Math.sin(pitchRad) * 0.95 - 0.08,
            d * 0.5 + Math.cos(pitchRad) * 1.05
          );
          const curve = new THREE.QuadraticBezierCurve3(p0, p1, p2);
          const line = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints(curve.getPoints(14)),
            streamMat
          );
          root.add(line);
        }
      }
    } else {
      const offBadge = makeTextBadgeSprite(
        `${spec.shortName} · OFF`,
        'rgba(15, 21, 30, 0.78)',
        'rgba(255, 255, 255, 0.1)',
        '#94a3b8',
        1.05,
        0.26,
        '#64748b'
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

    const pillBg = 'rgba(11, 15, 23, 0.82)';
    const pillBorder = 'rgba(255, 255, 255, 0.14)';

    if (env.envKind === 'solar-window') {
      root.rotation.y = ((Number(env.rotation) || 0) * Math.PI) / 180;
      const glass = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, d * 0.6),
        new THREE.MeshPhysicalMaterial({
          color: '#fde68a',
          emissive: '#f59e0b',
          emissiveIntensity: 0.3,
          transparent: true,
          opacity: 0.32,
          roughness: 0.12,
        })
      );
      glass.position.y = h * 0.5;

      const frameMat = new THREE.MeshStandardMaterial({
        color: '#334155',
        roughness: 0.45,
        metalness: 0.35,
      });
      const sill = new THREE.Mesh(new THREE.BoxGeometry(w + 0.04, 0.03, d), frameMat);
      sill.position.y = 0.015;
      const head = sill.clone();
      head.position.y = h - 0.015;

      const badge = makeTextBadgeSprite(
        `일사창 +${env.heatWatts}W`,
        pillBg,
        pillBorder,
        '#fef3c7',
        1.02,
        0.26,
        '#fbbf24'
      );
      badge.position.y = h + 0.18;
      root.add(glass, sill, head, badge);
    } else if (env.envKind === 'open-door') {
      root.rotation.y = ((Number(env.rotation) || 0) * Math.PI) / 180;
      const frameMat = new THREE.MeshStandardMaterial({ color: '#475569', roughness: 0.6 });
      const opening = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, 0.04),
        new THREE.MeshBasicMaterial({
          color: '#fb923c',
          transparent: true,
          opacity: 0.16,
        })
      );
      opening.position.y = h * 0.5;

      const leaf = new THREE.Mesh(
        createRoundedBoxGeo(w * 0.92, h * 0.98, 0.042, 0.012),
        frameMat
      );
      leaf.position.set(-w * 0.18, h * 0.49, w * 0.36);
      leaf.rotation.y = 0.85;

      const badge = makeTextBadgeSprite(
        `외기 유입 +${env.heatWatts}W`,
        pillBg,
        pillBorder,
        '#ffedd5',
        1.14,
        0.26,
        '#fb923c'
      );
      badge.position.y = h + 0.18;
      root.add(opening, leaf, badge);
    } else if (env.envKind === 'ceiling-drop' || env.envKind === 'ceiling-beam') {
      const soffitMat = new THREE.MeshStandardMaterial({
        color: env.envKind === 'ceiling-drop' ? '#333e4f' : '#2b3444',
        roughness: 0.78,
        transparent: true,
        opacity: 0.84,
      });
      const block = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), soffitMat);
      block.position.y = h * 0.5;
      block.castShadow = true;

      const clearH = Math.max(0, room.height - h);
      const badge = makeTextBadgeSprite(
        env.envKind === 'ceiling-drop'
          ? `단내림 H ${clearH.toFixed(2)}m`
          : `들보 -${h.toFixed(2)}m`,
        pillBg,
        pillBorder,
        '#cbd5e1',
        1.08,
        0.25
      );
      badge.position.y = -0.16;
      root.add(block, badge);
    } else if (env.envKind === 'erv-diffuser') {
      const disc = new THREE.Mesh(
        new THREE.CylinderGeometry(w * 0.5, w * 0.44, h, 28),
        new THREE.MeshStandardMaterial({ color: '#e2e8f0', roughness: 0.3 })
      );
      disc.position.y = h * 0.5;
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(w * 0.26, w * 0.38, 28),
        new THREE.MeshBasicMaterial({ color: '#38bdf8', side: THREE.DoubleSide })
      );
      ring.rotation.x = Math.PI / 2;
      ring.position.y = -0.002;
      const badge = makeTextBadgeSprite(
        '환기 디퓨저',
        pillBg,
        pillBorder,
        '#e0f2fe',
        0.92,
        0.25,
        '#38bdf8'
      );
      badge.position.y = -0.2;
      root.add(disc, ring, badge);
    } else if (env.envKind === 'ceiling-light-heat') {
      const bar = new THREE.Mesh(
        createRoundedBoxGeo(w, h, d, 0.015),
        new THREE.MeshStandardMaterial({
          color: '#fef9c3',
          emissive: '#facc15',
          emissiveIntensity: 0.65,
        })
      );
      bar.position.y = h * 0.5;
      const badge = makeTextBadgeSprite(
        `조명 +${env.heatWatts}W`,
        pillBg,
        pillBorder,
        '#fef9c3',
        0.98,
        0.25,
        '#facc15'
      );
      badge.position.y = -0.2;
      root.add(bar, badge);
    } else {
      const body = new THREE.Mesh(
        createRoundedBoxGeo(w, h, d, 0.025),
        new THREE.MeshStandardMaterial({ color: '#27303f', roughness: 0.55 })
      );
      body.position.y = h * 0.5;
      body.castShadow = true;

      for (const bx of [-w * 0.22, w * 0.22]) {
        const burner = new THREE.Mesh(
          new THREE.RingGeometry(0.06, 0.11, 24),
          new THREE.MeshBasicMaterial({ color: '#fb923c', side: THREE.DoubleSide })
        );
        burner.rotation.x = -Math.PI / 2;
        burner.position.set(bx, h + 0.006, 0);
        root.add(burner);
      }

      const badge = makeTextBadgeSprite(
        `조리열 +${env.heatWatts}W`,
        pillBg,
        pillBorder,
        '#ffedd5',
        1.02,
        0.25,
        '#f97316'
      );
      badge.position.y = h + 0.2;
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
    root.rotation.y = -((Number(part.rotation) || 0) * Math.PI) / 180;

    if (part.material === 'glass') {
      const glassMat = new THREE.MeshPhysicalMaterial({
        color: '#bae6fd',
        transparent: true,
        opacity: 0.26,
        roughness: 0.08,
        metalness: 0.05,
        transmission: 0.45,
      });
      const panel = new THREE.Mesh(new THREE.BoxGeometry(w, h - 0.05, t * 0.55), glassMat);
      panel.position.y = h * 0.5;
      root.add(panel);

      // 슬림 매트 블랙 알루미늄 상하 채널 트랙
      const frameMat = new THREE.MeshStandardMaterial({
        color: '#1e2633',
        metalness: 0.65,
        roughness: 0.28,
      });
      const topTrack = new THREE.Mesh(new THREE.BoxGeometry(w, 0.026, t), frameMat);
      topTrack.position.y = h - 0.013;
      const botTrack = new THREE.Mesh(new THREE.BoxGeometry(w, 0.028, t), frameMat);
      botTrack.position.y = 0.014;
      root.add(topTrack, botTrack);
    } else if (part.material === 'louver') {
      const woodMat = new THREE.MeshStandardMaterial({
        color: part.color || '#9c7a5b',
        roughness: 0.62,
      });
      const slatCount = clamp(Math.floor(w / 0.105), 4, 40);
      const step = w / slatCount;
      for (let i = 0; i <= slatCount; i++) {
        const sx = -w * 0.5 + i * step;
        const slat = new THREE.Mesh(new THREE.BoxGeometry(0.028, h - 0.06, t * 0.92), woodMat);
        slat.position.set(sx, h * 0.5, 0);
        slat.castShadow = true;
        root.add(slat);
      }
      const railTop = new THREE.Mesh(new THREE.BoxGeometry(w + 0.02, 0.034, t), woodMat);
      railTop.position.y = h - 0.017;
      const railBot = new THREE.Mesh(new THREE.BoxGeometry(w + 0.02, 0.034, t), woodMat);
      railBot.position.y = 0.017;
      root.add(railTop, railBot);

      const hitBox = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, t),
        new THREE.MeshBasicMaterial({ visible: false })
      );
      hitBox.position.y = h * 0.5;
      root.add(hitBox);
    } else {
      const wallMat = new THREE.MeshStandardMaterial({
        color: '#b8c4d4',
        roughness: 0.8,
      });
      const wall = new THREE.Mesh(new THREE.BoxGeometry(w, h, t), wallMat);
      wall.position.y = h * 0.5;
      wall.castShadow = true;
      wall.receiveShadow = true;

      const trim = new THREE.Mesh(
        new THREE.BoxGeometry(w + 0.006, 0.05, t + 0.008),
        new THREE.MeshStandardMaterial({ color: '#334155', roughness: 0.6 })
      );
      trim.position.y = 0.025;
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
      color: obs.color || '#526075',
      roughness: 0.72,
      metalness: 0.06,
    });
    const darkMat = new THREE.MeshStandardMaterial({
      color: '#1a222e',
      roughness: 0.48,
      metalness: 0.3,
    });

    if (obs.kind === 'sofa') {
      // 모던 모듈형 라운지 소파 (슬림 금속 다리 + 라운드 시트·등받이 쿠션)
      const fabricMat = new THREE.MeshStandardMaterial({
        color: '#475569',
        roughness: 0.85,
      });
      const seat = new THREE.Mesh(
        createRoundedBoxGeo(w, h * 0.36, d * 0.94, 0.055),
        fabricMat
      );
      seat.position.y = h * 0.28;
      seat.castShadow = true;
      seat.receiveShadow = true;

      const back = new THREE.Mesh(
        createRoundedBoxGeo(w * 0.98, h * 0.52, d * 0.24, 0.055),
        fabricMat
      );
      back.position.set(0, h * 0.68, -d * 0.35);
      back.castShadow = true;

      const armGeo = createRoundedBoxGeo(w * 0.09, h * 0.54, d * 0.92, 0.04);
      const armL = new THREE.Mesh(armGeo, fabricMat);
      armL.position.set(-w * 0.455, h * 0.37, 0);
      const armR = new THREE.Mesh(armGeo, fabricMat);
      armR.position.set(w * 0.455, h * 0.37, 0);

      for (const lx of [-w * 0.42, w * 0.42]) {
        for (const lz of [-d * 0.38, d * 0.38]) {
          const leg = new THREE.Mesh(
            new THREE.CylinderGeometry(0.015, 0.012, h * 0.12, 10),
            darkMat
          );
          leg.position.set(lx, h * 0.06, lz);
          root.add(leg);
        }
      }
      root.add(seat, back, armL, armR);
    } else if (obs.kind === 'bed') {
      const frame = new THREE.Mesh(
        createRoundedBoxGeo(w, h * 0.36, d, 0.03),
        new THREE.MeshStandardMaterial({ color: '#334155', roughness: 0.72 })
      );
      frame.position.y = h * 0.18;

      const mattress = new THREE.Mesh(
        createRoundedBoxGeo(w * 0.94, h * 0.34, d * 0.92, 0.05),
        new THREE.MeshStandardMaterial({ color: '#dce4ee', roughness: 0.88 })
      );
      mattress.position.set(0, h * 0.52, 0.03);
      mattress.castShadow = true;

      const head = new THREE.Mesh(
        createRoundedBoxGeo(w, h * 1.35, 0.09, 0.03),
        new THREE.MeshStandardMaterial({ color: '#283242', roughness: 0.72 })
      );
      head.position.set(0, h * 0.68, -d * 0.46);

      const pillowMat = new THREE.MeshStandardMaterial({ color: '#f1f5f9', roughness: 0.82 });
      for (const px of [-w * 0.23, w * 0.23]) {
        const pillow = new THREE.Mesh(
          createRoundedBoxGeo(w * 0.34, 0.1, 0.28, 0.035),
          pillowMat
        );
        pillow.position.set(px, h * 0.73, -d * 0.26);
        root.add(pillow);
      }

      root.add(frame, mattress, head);
    } else if (obs.kind === 'desk' || obs.kind === 'table') {
      const topMat = new THREE.MeshStandardMaterial({
        color: obs.kind === 'table' ? '#8c6d53' : '#475569',
        roughness: 0.58,
      });
      const top = new THREE.Mesh(createRoundedBoxGeo(w, 0.042, d, 0.016), topMat);
      top.position.y = h - 0.021;
      top.castShadow = true;
      top.receiveShadow = true;
      root.add(top);

      for (const lx of [-w * 0.43, w * 0.43]) {
        for (const lz of [-d * 0.4, d * 0.4]) {
          const leg = new THREE.Mesh(
            new THREE.CylinderGeometry(0.022, 0.016, h - 0.04, 12),
            darkMat
          );
          leg.position.set(lx, (h - 0.04) * 0.5, lz);
          leg.castShadow = true;
          root.add(leg);
        }
      }

      if (obs.kind === 'desk') {
        const monitor = new THREE.Mesh(
          createRoundedBoxGeo(Math.min(0.6, w * 0.44), 0.34, 0.022, 0.012),
          darkMat
        );
        monitor.position.set(0, h + 0.24, -d * 0.22);
        const stand = new THREE.Mesh(
          new THREE.CylinderGeometry(0.018, 0.024, 0.12, 12),
          new THREE.MeshStandardMaterial({ color: '#94a3b8', metalness: 0.6, roughness: 0.3 })
        );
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
      // 건축 모형 스타일 매트 포세린 미니멀 인체 실루엣 (원색 파란 원통 제거)
      const clayMat = new THREE.MeshStandardMaterial({
        color: '#d8e0eb',
        roughness: 0.46,
        metalness: 0.04,
      });
      const baseClayMat = new THREE.MeshStandardMaterial({
        color: '#94a3b8',
        roughness: 0.58,
      });

      const lower = new THREE.Mesh(
        new THREE.CylinderGeometry(0.11, 0.085, h * 0.42, 20),
        baseClayMat
      );
      lower.position.y = h * 0.21;
      lower.castShadow = true;

      const torso = new THREE.Mesh(
        new THREE.CapsuleGeometry(0.135, Math.max(0.16, h * 0.24), 10, 20),
        clayMat
      );
      torso.position.y = h * 0.58;
      torso.scale.set(1.08, 1, 0.78);
      torso.castShadow = true;

      const head = new THREE.Mesh(new THREE.SphereGeometry(0.115, 22, 22), clayMat);
      head.position.y = h * 0.89;
      head.castShadow = true;

      const footRing = new THREE.Mesh(
        new THREE.RingGeometry(0.17, 0.2, 28),
        new THREE.MeshBasicMaterial({
          color: '#34d399',
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.65,
        })
      );
      footRing.rotation.x = -Math.PI / 2;
      footRing.position.y = 0.012;

      const badge = makeTextBadgeSprite(
        '체감 --°C',
        'rgba(10, 15, 24, 0.84)',
        'rgba(255, 255, 255, 0.15)',
        '#f8fafc',
        1.14,
        0.27,
        '#38bdf8'
      );
      badge.position.y = h + 0.24;

      const hit = new THREE.Mesh(
        new THREE.BoxGeometry(w, h, d),
        new THREE.MeshBasicMaterial({ visible: false })
      );
      hit.position.y = h * 0.5;

      root.add(footRing, lower, torso, head, badge, hit);
      this.occupantBadges.set(obs.id, { badge, footRing, obs });
    } else {
      const box = new THREE.Mesh(createRoundedBoxGeo(w, h, d, 0.026), mainMat);
      box.position.y = h * 0.5;
      box.castShadow = true;
      box.receiveShadow = true;
      root.add(box);

      if (obs.kind === 'fridge' || obs.kind === 'wardrobe') {
        const seam = new THREE.Mesh(
          new THREE.BoxGeometry(0.01, h * 0.9, 0.015),
          darkMat
        );
        seam.position.set(0, h * 0.5, d * 0.5 + 0.003);
        root.add(seam);
      } else if (obs.kind === 'server') {
        for (let k = 0; k < 3; k++) {
          const led = new THREE.Mesh(
            new THREE.BoxGeometry(w * 0.55, 0.014, 0.016),
            new THREE.MeshBasicMaterial({ color: '#fb923c' })
          );
          led.position.set(0, h * (0.36 + k * 0.16), d * 0.5 + 0.004);
          root.add(led);
        }
      }
    }

    if ((Number(obs.heatWatts) || 0) > 0 && obs.kind !== 'occupant') {
      const heatBadge = makeTextBadgeSprite(
        `+${obs.heatWatts}W`,
        'rgba(11, 15, 23, 0.82)',
        'rgba(255, 255, 255, 0.14)',
        '#fed7aa',
        0.78,
        0.24,
        '#fb923c'
      );
      heatBadge.position.y = h + 0.18;
      root.add(heatBadge);
    }

    return root;
  }

  /* ===================== 미니멀 선택 후광 & 바람 조준 레티클 ===================== */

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
      bh = spec.dimensions.h + 0.08;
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
      bd = Math.max(0.16, item.t + 0.1);
    } else if (type === 'obstacle') {
      const item = this.currentState.obstacles.find((o) => o.id === id);
      if (!item) return;
      bw = item.w + 0.08;
      bh = item.h + 0.08;
      bd = item.d + 0.08;
    }

    // 무거운 전체 와이어프레임 상자 대신 세련된 코너 브래킷 + 소프트 바닥 링 표시
    const hw = bw * 0.5;
    const hd = bd * 0.5;
    const cLenX = Math.min(0.18, hw * 0.55);
    const cLenZ = Math.min(0.18, hd * 0.55);
    const cornerPts = [];
    const baseY = -targetGroup.position.y + 0.018;

    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const cx = sx * hw;
        const cz = sz * hd;
        cornerPts.push(
          new THREE.Vector3(cx, baseY, cz),
          new THREE.Vector3(cx - sx * cLenX, baseY, cz),
          new THREE.Vector3(cx, baseY, cz),
          new THREE.Vector3(cx, baseY, cz - sz * cLenZ)
        );
      }
    }

    // 공중/벽걸이 객체는 자체 하단에 얇은 브래킷 추가
    if (targetGroup.position.y > 0.25) {
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const cx = sx * hw;
          const cz = sz * hd;
          cornerPts.push(
            new THREE.Vector3(cx, 0, cz),
            new THREE.Vector3(cx - sx * cLenX, 0, cz),
            new THREE.Vector3(cx, 0, cz),
            new THREE.Vector3(cx, bh * 0.35, cz)
          );
        }
      }
    }

    const brackets = new THREE.LineSegments(
      new THREE.BufferGeometry().setFromPoints(cornerPts),
      new THREE.LineBasicMaterial({
        color: '#38bdf8',
        transparent: true,
        opacity: 0.9,
      })
    );

    const ringRadius = Math.max(bw, bd) * 0.58;
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(ringRadius - 0.022, ringRadius, 48),
      new THREE.MeshBasicMaterial({
        color: '#38bdf8',
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.65,
      })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = baseY;

    const wrap = new THREE.Group();
    wrap.position.copy(targetGroup.position);
    wrap.rotation.copy(targetGroup.rotation);
    wrap.add(brackets, ring);
    this.selectionGroup.add(wrap);

    // 단일 방향 토출 에어컨: 심플한 동심원 레티클 과녁 핸들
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
        targetHandle.position.set(tx, 0.025, tz);
        targetHandle.userData.windAimAcId = selectedAc.id;

        const outerRing = new THREE.Mesh(
          new THREE.RingGeometry(0.24, 0.27, 40),
          new THREE.MeshBasicMaterial({
            color: '#38bdf8',
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.9,
          })
        );
        outerRing.rotation.x = -Math.PI / 2;

        const softGlow = new THREE.Mesh(
          new THREE.CircleGeometry(0.23, 32),
          new THREE.MeshBasicMaterial({
            color: '#38bdf8',
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.16,
          })
        );
        softGlow.rotation.x = -Math.PI / 2;
        softGlow.position.y = 0.002;

        const centerDot = new THREE.Mesh(
          new THREE.CircleGeometry(0.055, 24),
          new THREE.MeshBasicMaterial({
            color: '#e0f2fe',
            side: THREE.DoubleSide,
          })
        );
        centerDot.rotation.x = -Math.PI / 2;
        centerDot.position.y = 0.004;

        const hitDisc = new THREE.Mesh(
          new THREE.CylinderGeometry(0.42, 0.42, 0.18, 16),
          new THREE.MeshBasicMaterial({ visible: false })
        );
        hitDisc.position.y = 0.08;

        const aimBadge = makeTextBadgeSprite(
          '바람 조준',
          'rgba(10, 18, 28, 0.86)',
          'rgba(56, 189, 248, 0.38)',
          '#e0f2fe',
          0.84,
          0.24,
          '#38bdf8'
        );
        aimBadge.position.y = 0.26;

        targetHandle.add(outerRing, softGlow, centerDot, hitDisc, aimBadge);
        this.selectionGroup.add(targetHandle);
        this.windTargetHandles.push(targetHandle);

        const startVec = new THREE.Vector3(selectedAc.x, nozzleY, selectedAc.z);
        const midVec = new THREE.Vector3(
          (selectedAc.x + tx) * 0.5,
          Math.max(0.5, nozzleY * 0.68),
          (selectedAc.z + tz) * 0.5
        );
        const endVec = new THREE.Vector3(tx, 0.05, tz);
        const curve = new THREE.QuadraticBezierCurve3(startVec, midVec, endVec);
        const arcPts = curve.getPoints(24);
        const arcLine = new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(arcPts),
          new THREE.LineBasicMaterial({
            color: '#7dd3fc',
            transparent: true,
            opacity: 0.48,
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

    this.controls.target.set(0, H * 0.42, 0);
    if (preset === 'top') {
      this.camera.position.set(0, maxSpan * 1.5, 0.01);
      this.controls.target.set(0, 0, 0);
    } else if (preset === 'front') {
      this.camera.position.set(0, H * 0.52, maxSpan * 1.42);
    } else if (preset === 'side') {
      this.camera.position.set(maxSpan * 1.42, H * 0.52, 0);
    } else {
      this.camera.position.set(W * 0.9, H * 1.46 + maxSpan * 0.46, D * 1.1);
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

      // 1. 마우스로 칸막이 직접 그리기 모드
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

      // 3. 바람 방향 과녁 핸들 드래그 검사 (최우선)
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

      // B. 바람 방향 과녁 드래그 중 실시간 풍향 회전·상하 각도 조준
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
      new THREE.BoxGeometry(len, h, 0.085),
      new THREE.MeshBasicMaterial({
        color: '#34d399',
        transparent: true,
        opacity: 0.36,
      })
    );
    mesh.position.set(cx, h * 0.5, cz);
    mesh.rotation.y = -angle;

    const badge = makeTextBadgeSprite(
      `${len.toFixed(2)} m`,
      'rgba(10, 18, 26, 0.88)',
      'rgba(52, 211, 153, 0.45)',
      '#ecfdf5',
      0.86,
      0.25,
      '#34d399'
    );
    badge.position.set(cx, h + 0.22, cz);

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
      `${s.temp.toFixed(1)}°C · ${s.speed.toFixed(2)}m/s`,
      'rgba(10, 15, 24, 0.88)',
      'rgba(255, 255, 255, 0.18)',
      '#f8fafc',
      '#38bdf8'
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

  /* ===================== 프레임별 3D 열화상 · 미니멀 구역 온도 캡슐 업데이트 ===================== */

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
          `${z.temp.toFixed(1)}°`,
          'rgba(10, 15, 23, 0.8)',
          'rgba(255, 255, 255, 0.14)',
          '#f1f5f9',
          0.86,
          0.25,
          '#38bdf8'
        );
        this.zoneLabelsGroup.add(sprite);
        this.zoneBadgeMap.set(z.id, sprite);
      }
      sprite.position.set(z.x, 0.2, z.z);

      let dot = '#94a3b8';
      let txt = '#e2e8f0';
      if (z.temp <= 22.0) {
        dot = '#38bdf8';
        txt = '#e0f2fe';
      } else if (z.temp <= 25.2) {
        dot = '#34d399';
        txt = '#ecfdf5';
      } else if (z.temp >= 28.0) {
        dot = '#fb923c';
        txt = '#ffedd5';
      } else {
        dot = '#facc15';
      }

      sprite.userData.updateText(
        `${z.temp.toFixed(1)}°C`,
        'rgba(10, 15, 23, 0.8)',
        'rgba(255, 255, 255, 0.14)',
        txt,
        dot
      );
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

      let spd = 0.25;

      if (
        this.particleAge[i] >= this.particleMaxAge[i] ||
        outOfBounds ||
        (px === 0 && py === 0 && pz === 0)
      ) {
        this.particleAge[i] = 0;
        this.particleMaxAge[i] = 2.4 + Math.random() * 3.2;

        if (activeNozzles.length > 0 && Math.random() < 0.76) {
          const nzPt = activeNozzles[i % activeNozzles.length];
          px = clamp(nzPt.x + (Math.random() - 0.5) * 0.2, 0.08, room.width - 0.08);
          py = clamp(nzPt.y + (Math.random() - 0.5) * 0.12, 0.08, room.height - 0.08);
          pz = clamp(nzPt.z + (Math.random() - 0.5) * 0.2, 0.08, room.depth - 0.08);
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
        spd = Math.hypot(vx, vy, vz);

        const nextX = px + vx * dt * 0.92 + (Math.random() - 0.5) * 0.009;
        const nextY = py + vy * dt * 0.92 + (Math.random() - 0.5) * 0.006;
        const nextZ = pz + vz * dt * 0.92 + (Math.random() - 0.5) * 0.009;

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
          py = clamp(py + 0.018, 0.08, room.height - 0.08);
        } else {
          px = nextX;
          py = nextY;
          pz = nextZ;
        }
      }

      this.particlePos[i3] = px;
      this.particlePos[i3 + 1] = py;
      this.particlePos[i3 + 2] = pz;

      // 생성·소멸 시 튀지 않도록 사인 곡선 페이드 인/아웃 및 풍속 가중 휘도 적용
      const lifeRatio = clamp(this.particleAge[i] / this.particleMaxAge[i], 0, 1);
      const fade = Math.sin(lifeRatio * Math.PI) * clamp(0.32 + spd * 0.65, 0.32, 1.0);

      const t = this.solver.sampleFieldTrilinear(this.solver.temp, px, py, pz);
      const [r, g, b] = temperatureToRGB(t);
      this.particleCol[i3] = (r / 255) * fade;
      this.particleCol[i3 + 1] = (g / 255) * fade;
      this.particleCol[i3 + 2] = (b / 255) * fade;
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
          // 섬세하고 얇은 등온선 (1.5°C 간격)
          const isoDist = Math.abs(((t * 10) % 15) - 7.5);
          const isContour = isoDist < 0.34;

          // 외벽 가장자리 부드러운 페더링
          const edgeDist = Math.min(x, room.width - x, z, room.depth - z);
          const edgeAlpha = clamp(edgeDist / 0.14, 0.25, 1.0);

          data[idx4] = isContour ? Math.min(255, r + 32) : r;
          data[idx4 + 1] = isContour ? Math.min(255, g + 32) : g;
          data[idx4 + 2] = isContour ? Math.min(255, b + 32) : b;
          data[idx4 + 3] = Math.round((isContour ? 225 : 192) * edgeAlpha);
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
          const isContour = isoDist < 0.34;

          data[idx4] = isContour ? Math.min(255, r + 32) : r;
          data[idx4 + 1] = isContour ? Math.min(255, g + 32) : g;
          data[idx4 + 2] = isContour ? Math.min(255, b + 32) : b;
          data[idx4 + 3] = 200;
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
            const s = clamp(0.65 + speed * 0.35, 0.65, 2.0);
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
      const { badge, footRing, obs } = entry;
      const sampleY = clamp(
        (Number(obs.y) || 0) + 1.15,
        0.3,
        this.currentState.room.height - 0.2
      );
      const pt = this.solver.samplePoint(obs.x, sampleY, obs.z);
      const felt = pt.temp + humidityPenalty - Math.min(2.2, Math.sqrt(pt.speed) * 0.9);

      let dot = '#38bdf8';
      let txt = '#f1f5f9';
      if (felt >= 27.5) {
        dot = '#fb923c';
        txt = '#ffedd5';
      } else if (felt <= 25.2) {
        dot = '#34d399';
        txt = '#ecfdf5';
      }

      if (footRing) {
        footRing.material.color.set(dot);
      }

      badge.userData.updateText(
        `${felt.toFixed(1)}°C · ${pt.speed.toFixed(1)}m/s`,
        'rgba(10, 15, 24, 0.84)',
        'rgba(255, 255, 255, 0.16)',
        txt,
        dot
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
      const targetOpacity = dot > 0.12 ? 0.02 : 0.9;
      w.mesh.material.opacity += (targetOpacity - w.mesh.material.opacity) * 0.18;
      const isOpaque = w.mesh.material.opacity > 0.35;
      w.mesh.material.depthWrite = isOpaque;
      if (w.copingMesh) {
        w.copingMesh.visible = isOpaque;
        w.copingMesh.material.depthWrite = isOpaque;
        w.copingMesh.material.opacity = w.mesh.material.opacity;
      }
      if (w.baseboard) {
        w.baseboard.visible = isOpaque;
        w.baseboard.material.depthWrite = isOpaque;
        w.baseboard.material.opacity = w.mesh.material.opacity * 0.95;
      }
      if (w.windowMesh) {
        w.windowMesh.material.depthWrite = false;
        w.windowMesh.material.opacity = w.mesh.material.opacity * 0.34;
      }
    }

    if (this.ceilingSlabMesh && this.currentState) {
      const lookingUp = this.camera.position.y < this.currentState.room.height * 0.88;
      const targetCeilOp = lookingUp ? 0.42 : 0.06;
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
