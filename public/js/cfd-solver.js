import {
  getAcSpec,
  getFanMode,
  getInsulation,
  getRoofLoad,
  getVentilation,
  isPointOutsideRoom,
  computeRoomFloorArea,
} from './catalog.js';

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

/**
 * 3D Voxel Navier-Stokes Approximation & Advection-Diffusion Thermal/Humidity Solver
 * - 1.8m ~ 8.0m 가변 천장 층고 및 부분 단내림 천장·들보 복셀 차단
 * - 1-Way / 2-Way / 4-Way / 360 원형 / 현수형 / 이동식 / 항온항습기 전 토출 기류 지원
 * - 습도(잠열 제습 부하), 최상층 지붕 복사열, 환기율(ACH), 창문·열린 문 외기 유입 반영
 */
export class CoolingCFDSolver {
  constructor() {
    this.nx = 24;
    this.ny = 12;
    this.nz = 20;
    this.total = 0;
    this.dx = 0.25;
    this.dy = 0.24;
    this.dz = 0.25;
    this.room = null;

    this.temp = null;
    this.tempNext = null;
    this.u = null;
    this.v = null;
    this.w = null;
    this.uNext = null;
    this.vNext = null;
    this.wNext = null;
    this.div = null;
    this.pressure = null;
    this.blockage = null;
    this.outside = null;
    this.heatWatts = null;

    this.simTimeSec = 0;
    this.cumulativeKWh = 0;
    this.currentPowerKW = 0;
    this.currentCoolingWatts = 0;
    this.currentHumidity = 60;
    this.history = [];
    this._lastHistoryTime = -10;
    this._geometryDirty = true;
  }

  configureRoom(room) {
    this.room = { ...room };
    // 고층고(최대 8.0m)에서도 수직 성층화가 세밀하게 표현되도록 ny를 최대 24까지 자동 확장
    this.ny = clamp(Math.round(room.height / 0.24), 9, 24);
    const maxHoriz = this.ny > 18 ? 32 : 36;
    this.nx = clamp(Math.round(room.width / 0.26), 16, maxHoriz);
    this.nz = clamp(Math.round(room.depth / 0.26), 16, maxHoriz);

    this.dx = room.width / this.nx;
    this.dy = room.height / this.ny;
    this.dz = room.depth / this.nz;
    this.total = this.nx * this.ny * this.nz;

    this.temp = new Float32Array(this.total);
    this.tempNext = new Float32Array(this.total);
    this.u = new Float32Array(this.total);
    this.v = new Float32Array(this.total);
    this.w = new Float32Array(this.total);
    this.uNext = new Float32Array(this.total);
    this.vNext = new Float32Array(this.total);
    this.wNext = new Float32Array(this.total);
    this.div = new Float32Array(this.total);
    this.pressure = new Float32Array(this.total);
    this.blockage = new Float32Array(this.total);
    this.outside = new Uint8Array(this.total);
    this.heatWatts = new Float32Array(this.total);

    this.resetSimulation();
  }

  idx(ix, iy, iz) {
    return (iy * this.nz + iz) * this.nx + ix;
  }

  resetSimulation() {
    if (!this.room) return;
    const initT = Number(this.room.initialTemp) || 31.0;
    const stratScale = clamp(this.room.height / 2.5, 0.8, 2.4) * 0.45;

    for (let iy = 0; iy < this.ny; iy++) {
      const strat = ((iy + 0.5) / this.ny - 0.5) * stratScale;
      for (let iz = 0; iz < this.nz; iz++) {
        for (let ix = 0; ix < this.nx; ix++) {
          const i = this.idx(ix, iy, iz);
          this.temp[i] = initT + strat;
          this.tempNext[i] = initT + strat;
        }
      }
    }
    this.u.fill(0);
    this.v.fill(0);
    this.w.fill(0);
    this.uNext.fill(0);
    this.vNext.fill(0);
    this.wNext.fill(0);
    this.pressure.fill(0);

    this.simTimeSec = 0;
    this.cumulativeKWh = 0;
    this.currentPowerKW = 0;
    this.currentCoolingWatts = 0;
    this.currentHumidity = clamp(Number(this.room.humidity) || 60, 20, 95);
    this.history = [
      {
        t: 0,
        avgTemp: initT,
        comfortTemp: initT,
      },
    ];
    this._lastHistoryTime = 0;
    this._geometryDirty = true;
  }

  markGeometryDirty() {
    this._geometryDirty = true;
  }

  voxelizeScene(partitions, obstacles, envElements = []) {
    if (!this.room) return;
    this.blockage.fill(0);
    this.outside.fill(0);
    this.heatWatts.fill(0);

    const { nx, ny, nz, dx, dy, dz, room } = this;

    // 1. ㄱ자 컷아웃 외부 영역
    for (let iz = 0; iz < nz; iz++) {
      const z = (iz + 0.5) * dz;
      for (let ix = 0; ix < nx; ix++) {
        const x = (ix + 0.5) * dx;
        if (isPointOutsideRoom(room, x, z)) {
          for (let iy = 0; iy < ny; iy++) {
            const id = this.idx(ix, iy, iz);
            this.outside[id] = 1;
            this.blockage[id] = 1.0;
          }
        }
      }
    }

    // 2. 칸막이 (Partitions)
    const minHalfThick = 0.54 * Math.max(dx, dz);
    for (const part of partitions) {
      const rad = ((Number(part.rotation) || 0) * Math.PI) / 180;
      const cos = Math.cos(-rad);
      const sin = Math.sin(-rad);
      const halfW = Math.max(0.15, (Number(part.w) || 1.0) * 0.5);
      const effHalfT = Math.max((Number(part.t) || 0.08) * 0.5, minHalfThick);
      const yMin = Number(part.y) || 0;
      const yMax = yMin + (Number(part.h) || 2.0);
      const blockVal = clamp(1.0 - (Number(part.permeability) || 0), 0.15, 1.0);

      const boundR = Math.hypot(halfW, effHalfT) + Math.max(dx, dz);
      const ix0 = clamp(Math.floor((part.x - boundR) / dx), 0, nx - 1);
      const ix1 = clamp(Math.ceil((part.x + boundR) / dx), 0, nx - 1);
      const iz0 = clamp(Math.floor((part.z - boundR) / dz), 0, nz - 1);
      const iz1 = clamp(Math.ceil((part.z + boundR) / dz), 0, nz - 1);
      const iy0 = clamp(Math.floor(yMin / dy), 0, ny - 1);
      const iy1 = clamp(Math.ceil(yMax / dy) - 1, 0, ny - 1);

      for (let iz = iz0; iz <= iz1; iz++) {
        const rz = (iz + 0.5) * dz - part.z;
        for (let ix = ix0; ix <= ix1; ix++) {
          const rx = (ix + 0.5) * dx - part.x;
          const lx = rx * cos - rz * sin;
          const lz = rx * sin + rz * cos;
          if (Math.abs(lx) <= halfW && Math.abs(lz) <= effHalfT) {
            for (let iy = iy0; iy <= iy1; iy++) {
              const cy = (iy + 0.5) * dy;
              if (cy >= yMin - dy * 0.25 && cy <= yMax + dy * 0.25) {
                const id = this.idx(ix, iy, iz);
                if (blockVal > this.blockage[id]) {
                  this.blockage[id] = blockVal;
                }
              }
            }
          }
        }
      }
    }

    // 3. 장애물 & 가구 (Obstacles)
    for (const obs of obstacles) {
      this._voxelizeBoxAndHeat(obs, {
        isSolid: true,
        solidVal:
          obs.kind === 'desk' || obs.kind === 'table' || obs.kind === 'occupant'
            ? 0.65
            : 1.0,
      });
    }

    // 4. 환경 요소 & 천장 단차 구조물 (envElements)
    for (const env of envElements) {
      const isCeilingBlock =
        env.envKind === 'ceiling-drop' || env.envKind === 'ceiling-beam';
      const yBase =
        env.mount === 'ceiling'
          ? Math.max(0, room.height - (Number(env.h) || 0.3))
          : Number(env.y) || 0;
      const boxProxy = {
        ...env,
        y: yBase,
      };

      if (isCeilingBlock) {
        this._voxelizeBoxAndHeat(boxProxy, { isSolid: true, solidVal: 1.0 });
      } else if ((Number(env.heatWatts) || 0) > 0) {
        // 창문/열린문/조리열원/조명열원/환기구 열부하 주입
        this._voxelizeBoxAndHeat(boxProxy, {
          isSolid: env.envKind === 'kitchen-heat',
          solidVal: env.envKind === 'kitchen-heat' ? 0.95 : 0.0,
        });
      }
    }

    for (let i = 0; i < this.total; i++) {
      if (this.blockage[i] >= 0.99) {
        this.u[i] = 0;
        this.v[i] = 0;
        this.w[i] = 0;
      }
    }

    this._geometryDirty = false;
  }

  _voxelizeBoxAndHeat(item, { isSolid, solidVal }) {
    const { nx, ny, nz, dx, dy, dz } = this;
    const rad = ((Number(item.rotation) || 0) * Math.PI) / 180;
    const cos = Math.cos(-rad);
    const sin = Math.sin(-rad);
    const halfW = Math.max(0.14, (Number(item.w) || 0.6) * 0.5);
    const halfD = Math.max(0.14, (Number(item.d) || 0.4) * 0.5);
    const yMin = Number(item.y) || 0;
    const yMax = yMin + (Number(item.h) || 0.5);

    const boundR = Math.hypot(halfW, halfD) + Math.max(dx, dz) * 1.3;
    const ix0 = clamp(Math.floor((item.x - boundR) / dx), 0, nx - 1);
    const ix1 = clamp(Math.ceil((item.x + boundR) / dx), 0, nx - 1);
    const iz0 = clamp(Math.floor((item.z - boundR) / dz), 0, nz - 1);
    const iz1 = clamp(Math.ceil((item.z + boundR) / dz), 0, nz - 1);
    const iy0 = clamp(Math.floor(yMin / dy), 0, ny - 1);
    const iy1 = clamp(Math.ceil(yMax / dy) - 1, 0, ny - 1);

    const heatCells = [];

    for (let iz = iz0; iz <= iz1; iz++) {
      const rz = (iz + 0.5) * dz - item.z;
      for (let ix = ix0; ix <= ix1; ix++) {
        const rx = (ix + 0.5) * dx - item.x;
        const lx = rx * cos - rz * sin;
        const lz = rx * sin + rz * cos;

        if (Math.abs(lx) <= halfW && Math.abs(lz) <= halfD) {
          for (let iy = iy0; iy <= iy1; iy++) {
            const cy = (iy + 0.5) * dy;
            if (cy >= yMin - dy * 0.25 && cy <= yMax + dy * 0.25) {
              const id = this.idx(ix, iy, iz);
              if (isSolid && solidVal > this.blockage[id]) {
                this.blockage[id] = solidVal;
              }
              if (!isSolid && this.outside[id] === 0 && this.blockage[id] < 0.95) {
                heatCells.push(id);
              }
            }
          }
        } else if (
          (Number(item.heatWatts) || 0) > 0 &&
          Math.abs(lx) <= halfW + dx * 1.2 &&
          Math.abs(lz) <= halfD + dz * 1.2
        ) {
          for (let iy = iy0; iy <= Math.min(ny - 1, iy1 + 1); iy++) {
            const id = this.idx(ix, iy, iz);
            if (this.outside[id] === 0 && this.blockage[id] < 0.95) {
              heatCells.push(id);
            }
          }
        }
      }
    }

    const heat = Number(item.heatWatts) || 0;
    if (heat > 0) {
      if (heatCells.length > 0) {
        const perCell = heat / heatCells.length;
        for (const id of heatCells) {
          this.heatWatts[id] += perCell;
        }
      } else {
        const cx = clamp(Math.floor(item.x / dx), 0, nx - 1);
        const cz = clamp(Math.floor(item.z / dz), 0, nz - 1);
        const cy = clamp(iy0, 0, ny - 1);
        const id = this.idx(cx, cy, cz);
        if (!this.outside[id]) this.heatWatts[id] += heat;
      }
    }
  }

  /**
   * 모든 에어컨 타입(1-Way, 2-Way, 4-Way, 360 원형, 현수형, 벽걸이, 창문형, 이동식, 스탠드, 항온항습)의 3D 노즐 계산
   */
  getAcNozzles(ac) {
    const spec = getAcSpec(ac.modelId);
    const dim = spec.dimensions;
    const baseRot = ((Number(ac.rotation) || 0) * Math.PI) / 180;
    const swingYawOffset = ac.swingYaw
      ? Math.sin(this.simTimeSec * 0.65) * ((28 * Math.PI) / 180)
      : 0;
    const basePitchDeg = Number.isFinite(Number(ac.vanePitch))
      ? Number(ac.vanePitch)
      : spec.defaultVanePitch;
    const swingPitchOffsetDeg = ac.swingPitch
      ? Math.sin(this.simTimeSec * 0.8) * 14
      : 0;
    const pitchRad =
      (clamp(basePitchDeg + swingPitchOffsetDeg, -75, 45) * Math.PI) / 180;

    // 천장형도 사용자가 y(현수 하강 높이)를 직접 지정했으면 그 높이를 존중!
    const defaultY =
      spec.mountType === 'ceiling'
        ? this.room.height - dim.h
        : spec.mountType === 'ceiling-suspended'
        ? Math.max(1.8, this.room.height - dim.h - 0.65)
        : spec.defaultElevation || 0;

    const acY = Number.isFinite(Number(ac.y))
      ? clamp(Number(ac.y), 0, this.room.height - dim.h)
      : defaultY;

    const nozzles = [];

    if (spec.jetMode === 'ceiling-4way') {
      const offset = dim.w * 0.38;
      for (let k = 0; k < 4; k++) {
        const yaw = baseRot + k * (Math.PI / 2);
        const horiz = Math.cos(pitchRad);
        nozzles.push({
          x: ac.x + Math.sin(yaw) * offset,
          y: Math.max(0.18, acY - 0.04),
          z: ac.z + Math.cos(yaw) * offset,
          dx: Math.sin(yaw) * horiz,
          dy: Math.sin(pitchRad),
          dz: Math.cos(yaw) * horiz,
          spread: 0.28,
        });
      }
      return nozzles;
    }

    if (spec.jetMode === 'ceiling-2way') {
      const offset = dim.d * 0.38;
      for (const sign of [0, Math.PI]) {
        const yaw = baseRot + sign;
        const horiz = Math.cos(pitchRad);
        const rightX = Math.cos(yaw);
        const rightZ = -Math.sin(yaw);
        for (const side of [-dim.w * 0.24, dim.w * 0.24]) {
          nozzles.push({
            x: ac.x + Math.sin(yaw) * offset + rightX * side,
            y: Math.max(0.18, acY - 0.04),
            z: ac.z + Math.cos(yaw) * offset + rightZ * side,
            dx: Math.sin(yaw) * horiz,
            dy: Math.sin(pitchRad),
            dz: Math.cos(yaw) * horiz,
            spread: 0.26,
          });
        }
      }
      return nozzles;
    }

    if (spec.jetMode === 'ceiling-360') {
      // 360° 원형 카세트: 8방향 방사형 수평·경사 코안다 기류
      const radius = dim.w * 0.42;
      for (let k = 0; k < 8; k++) {
        const yaw = baseRot + k * (Math.PI / 4);
        const horiz = Math.cos(pitchRad);
        nozzles.push({
          x: ac.x + Math.sin(yaw) * radius,
          y: Math.max(0.18, acY - 0.03),
          z: ac.z + Math.cos(yaw) * radius,
          dx: Math.sin(yaw) * horiz,
          dy: Math.sin(pitchRad),
          dz: Math.cos(yaw) * horiz,
          spread: 0.32,
        });
      }
      return nozzles;
    }

    const yaw = baseRot + swingYawOffset;
    const fwdX = Math.sin(baseRot);
    const fwdZ = Math.cos(baseRot);
    const rightX = Math.cos(baseRot);
    const rightZ = -Math.sin(baseRot);

    const horiz = Math.cos(pitchRad);
    const jetDx = Math.sin(yaw) * horiz;
    const jetDz = Math.cos(yaw) * horiz;
    const jetDy = Math.sin(pitchRad);

    if (spec.jetMode === 'tower-dual' || spec.jetMode === 'triple-jet') {
      const heights = [dim.h * 0.58, dim.h * 0.74, dim.h * 0.9];
      for (const hRel of heights) {
        for (const side of [-dim.w * 0.26, dim.w * 0.26]) {
          nozzles.push({
            x: ac.x + fwdX * (dim.d * 0.55) + rightX * side,
            y: clamp(acY + hRel, 0.2, this.room.height - 0.12),
            z: ac.z + fwdZ * (dim.d * 0.55) + rightZ * side,
            dx: jetDx,
            dy: jetDy,
            dz: jetDz,
            spread: 0.24,
          });
        }
      }
    } else if (spec.jetMode === 'commercial-top') {
      for (const side of [-dim.w * 0.26, 0, dim.w * 0.26]) {
        nozzles.push({
          x: ac.x + fwdX * (dim.d * 0.56) + rightX * side,
          y: clamp(acY + dim.h * 0.88, 0.2, this.room.height - 0.12),
          z: ac.z + fwdZ * (dim.d * 0.56) + rightZ * side,
          dx: jetDx,
          dy: jetDy,
          dz: jetDz,
          spread: 0.3,
        });
      }
    } else if (spec.jetMode === 'ceiling-1way') {
      for (const side of [-dim.w * 0.28, 0, dim.w * 0.28]) {
        nozzles.push({
          x: ac.x + fwdX * (dim.d * 0.35) + rightX * side,
          y: Math.max(0.18, acY - 0.04),
          z: ac.z + fwdZ * (dim.d * 0.35) + rightZ * side,
          dx: jetDx,
          dy: jetDy,
          dz: jetDz,
          spread: 0.26,
        });
      }
    } else if (spec.jetMode === 'portable') {
      nozzles.push({
        x: ac.x + fwdX * (dim.d * 0.42),
        y: clamp(acY + dim.h * 0.95, 0.2, this.room.height - 0.12),
        z: ac.z + fwdZ * (dim.d * 0.42),
        dx: jetDx,
        dy: jetDy,
        dz: jetDz,
        spread: 0.26,
      });
    } else if (spec.jetMode === 'window') {
      nozzles.push({
        x: ac.x + fwdX * (dim.d * 0.58),
        y: clamp(acY + dim.h * 0.68, 0.2, this.room.height - 0.12),
        z: ac.z + fwdZ * (dim.d * 0.58),
        dx: jetDx,
        dy: jetDy,
        dz: jetDz,
        spread: 0.24,
      });
    } else {
      // 벽걸이형 또는 천장 현수형 전면 토출
      for (const side of [-dim.w * 0.28, 0, dim.w * 0.28]) {
        nozzles.push({
          x: ac.x + fwdX * (dim.d * 0.58) + rightX * side,
          y: clamp(acY + dim.h * 0.22, 0.15, this.room.height - 0.12),
          z: ac.z + fwdZ * (dim.d * 0.58) + rightZ * side,
          dx: jetDx,
          dy: jetDy,
          dz: jetDz,
          spread: 0.24,
        });
      }
    }

    return nozzles;
  }

  sampleFieldTrilinear(field, x, y, z) {
    const { nx, ny, nz, dx, dy, dz } = this;
    const gx = clamp(x / dx - 0.5, 0, nx - 1.001);
    const gy = clamp(y / dy - 0.5, 0, ny - 1.001);
    const gz = clamp(z / dz - 0.5, 0, nz - 1.001);

    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const z0 = Math.floor(gz);
    const x1 = Math.min(x0 + 1, nx - 1);
    const y1 = Math.min(y0 + 1, ny - 1);
    const z1 = Math.min(z0 + 1, nz - 1);

    const tx = gx - x0;
    const ty = gy - y0;
    const tz = gz - z0;

    const c000 = field[this.idx(x0, y0, z0)];
    const c100 = field[this.idx(x1, y0, z0)];
    const c010 = field[this.idx(x0, y1, z0)];
    const c110 = field[this.idx(x1, y1, z0)];
    const c001 = field[this.idx(x0, y0, z1)];
    const c101 = field[this.idx(x1, y0, z1)];
    const c011 = field[this.idx(x0, y1, z1)];
    const c111 = field[this.idx(x1, y1, z1)];

    const c00 = c000 * (1 - tx) + c100 * tx;
    const c10 = c010 * (1 - tx) + c110 * tx;
    const c01 = c001 * (1 - tx) + c101 * tx;
    const c11 = c011 * (1 - tx) + c111 * tx;

    const c0 = c00 * (1 - ty) + c10 * ty;
    const c1 = c01 * (1 - ty) + c11 * ty;

    return c0 * (1 - tz) + c1 * tz;
  }

  samplePoint(x, y, z) {
    if (!this.temp) return { temp: 26, speed: 0, vx: 0, vy: 0, vz: 0 };
    const t = this.sampleFieldTrilinear(this.temp, x, y, z);
    const vx = this.sampleFieldTrilinear(this.u, x, y, z);
    const vy = this.sampleFieldTrilinear(this.v, x, y, z);
    const vz = this.sampleFieldTrilinear(this.w, x, y, z);
    return {
      temp: t,
      vx,
      vy,
      vz,
      speed: Math.hypot(vx, vy, vz),
    };
  }

  step(realDt, speedMultiplier, acs, partitions, obstacles, envElements = []) {
    if (!this.room || !this.temp) return;
    if (this._geometryDirty) {
      this.voxelizeScene(partitions, obstacles, envElements);
    }

    const clampedRealDt = clamp(realDt, 0.004, 0.05);
    const totalSimDt = clampedRealDt * clamp(speedMultiplier, 1, 35);
    const subSteps = clamp(Math.ceil(totalSimDt / 0.35), 1, 6);
    const dt = totalSimDt / subSteps;

    this._updateVelocityField(clampedRealDt, acs, envElements);

    let accPowerKW = 0;
    let accCoolingW = 0;

    for (let s = 0; s < subSteps; s++) {
      this.simTimeSec += dt;
      const stepMetrics = this._stepTemperatureAndHumidity(dt, acs, envElements);
      accPowerKW += stepMetrics.powerKW;
      accCoolingW += stepMetrics.coolingWatts;
      this.cumulativeKWh += (stepMetrics.powerKW * dt) / 3600;
    }

    this.currentPowerKW = accPowerKW / subSteps;
    this.currentCoolingWatts = accCoolingW / subSteps;

    if (this.simTimeSec - this._lastHistoryTime >= 2.0) {
      const snap = this.computeMetrics(acs, obstacles, envElements);
      this.history.push({
        t: this.simTimeSec,
        avgTemp: snap.avgTemp,
        comfortTemp: snap.comfortTemp,
      });
      if (this.history.length > 180) {
        this.history.shift();
      }
      this._lastHistoryTime = this.simTimeSec;
    }
  }

  _updateVelocityField(flowDt, acs, envElements) {
    const { nx, ny, nz, dx, dy, dz, room } = this;
    const advDt = clamp(flowDt * 2.2, 0.02, 0.14);

    let sumT = 0;
    let cntT = 0;
    for (let i = 0; i < this.total; i++) {
      if (this.outside[i] === 0 && this.blockage[i] < 0.99) {
        sumT += this.temp[i];
        cntT++;
      }
    }
    const meanT = cntT > 0 ? sumT / cntT : 26.0;

    for (let iy = 0; iy < ny; iy++) {
      const y = (iy + 0.5) * dy;
      for (let iz = 0; iz < nz; iz++) {
        const z = (iz + 0.5) * dz;
        for (let ix = 0; ix < nx; ix++) {
          const i = this.idx(ix, iy, iz);
          const blk = this.blockage[i];
          if (blk >= 0.99) {
            this.uNext[i] = 0;
            this.vNext[i] = 0;
            this.wNext[i] = 0;
            continue;
          }

          const x = (ix + 0.5) * dx;
          const bx = clamp(x - this.u[i] * advDt, 0.5 * dx, (nx - 0.5) * dx);
          const by = clamp(y - this.v[i] * advDt, 0.5 * dy, (ny - 0.5) * dy);
          const bz = clamp(z - this.w[i] * advDt, 0.5 * dz, (nz - 0.5) * dz);

          let nu = this.sampleFieldTrilinear(this.u, bx, by, bz) * 0.955;
          let nv = this.sampleFieldTrilinear(this.v, bx, by, bz) * 0.955;
          let nw = this.sampleFieldTrilinear(this.w, bx, by, bz) * 0.955;

          const dT = this.temp[i] - meanT;
          nv += clamp(dT * 0.042, -0.28, 0.28);

          if (blk > 0) {
            const pass = 1.0 - blk;
            nu *= pass;
            nv *= pass;
            nw *= pass;
          }

          this.uNext[i] = clamp(nu, -8.5, 8.5);
          this.vNext[i] = clamp(nv, -6.5, 6.5);
          this.wNext[i] = clamp(nw, -8.5, 8.5);
        }
      }
    }

    // 환경 요소 유입 기류 (열린 출입문 침기 기류 및 천장 전열교환 환기 디퓨저)
    for (const env of envElements) {
      const spd = Number(env.airflowSpeed) || 0;
      if (spd <= 0.02) continue;

      if (env.envKind === 'open-door') {
        const rad = ((Number(env.rotation) || 0) * Math.PI) / 180;
        const fx = Math.sin(rad) * spd;
        const fz = Math.cos(rad) * spd;
        const ix = clamp(Math.floor((env.x + Math.sin(rad) * 0.25) / dx), 0, nx - 1);
        const iz = clamp(Math.floor((env.z + Math.cos(rad) * 0.25) / dz), 0, nz - 1);
        const iyMax = clamp(Math.ceil(((Number(env.h) || 2.0) + (Number(env.y) || 0)) / dy) - 1, 0, ny - 1);
        for (let iy = 0; iy <= iyMax; iy++) {
          const id = this.idx(ix, iy, iz);
          if (this.blockage[id] < 0.9) {
            this.uNext[id] = this.uNext[id] * 0.5 + fx * 0.5;
            this.wNext[id] = this.wNext[id] * 0.5 + fz * 0.5;
          }
        }
      } else if (env.envKind === 'erv-diffuser') {
        const ix = clamp(Math.floor(env.x / dx), 0, nx - 1);
        const iz = clamp(Math.floor(env.z / dz), 0, nz - 1);
        const iy = clamp(ny - 2, 0, ny - 1);
        const id = this.idx(ix, iy, iz);
        if (this.blockage[id] < 0.9) {
          this.vNext[id] = -spd;
        }
      }
    }

    // 에어컨 제트 기류 주입
    for (const ac of acs) {
      if (!ac.enabled) continue;
      const spec = getAcSpec(ac.modelId);
      const fan = getFanMode(ac.fanMode);
      const cmm = Number(ac.airflowCMM) || spec.airflowCMM;
      const baseSpeed =
        ac.fanMode === 'windfree'
          ? 0.65
          : clamp((1.55 + cmm * 0.135) * fan.speedFactor, 1.2, 7.5);

      const nozzles = this.getAcNozzles(ac);
      for (const nzPt of nozzles) {
        for (let step = 0; step < 3; step++) {
          const dist = step * Math.min(dx, dz) * 0.8;
          const px = nzPt.x + nzPt.dx * dist;
          const py = nzPt.y + nzPt.dy * dist;
          const pz = nzPt.z + nzPt.dz * dist;

          const ix = Math.floor(px / dx);
          const iy = Math.floor(py / dy);
          const iz = Math.floor(pz / dz);
          if (ix < 0 || ix >= nx || iy < 0 || iy >= ny || iz < 0 || iz >= nz) break;

          const id = this.idx(ix, iy, iz);
          if (this.blockage[id] >= 0.95) break;

          const weight = step === 0 ? 0.88 : step === 1 ? 0.65 : 0.4;
          const pass = 1.0 - this.blockage[id];
          this.uNext[id] =
            this.uNext[id] * (1 - weight) + nzPt.dx * baseSpeed * pass * weight;
          this.vNext[id] =
            this.vNext[id] * (1 - weight) + nzPt.dy * baseSpeed * pass * weight;
          this.wNext[id] =
            this.wNext[id] * (1 - weight) + nzPt.dz * baseSpeed * pass * weight;
        }
      }

      // 흡입 귀환 유동
      const acY = clamp(Number(ac.y) ?? (room.height - spec.dimensions.h), 0, room.height - 0.1);
      const intakeY = clamp(acY + spec.dimensions.h * 0.85, 0.25, room.height - 0.12);
      const iix = clamp(Math.floor(ac.x / dx), 1, nx - 2);
      const iiy = clamp(Math.floor(intakeY / dy), 1, ny - 2);
      const iiz = clamp(Math.floor(ac.z / dz), 1, nz - 2);

      for (let oz = -1; oz <= 1; oz++) {
        for (let ox = -1; ox <= 1; ox++) {
          if (ox === 0 && oz === 0) continue;
          const tid = this.idx(iix + ox, iiy, iiz + oz);
          if (this.blockage[tid] < 0.9) {
            this.uNext[tid] -= ox * 0.18 * fan.speedFactor;
            this.wNext[tid] -= oz * 0.18 * fan.speedFactor;
          }
        }
      }
    }

    this.u.set(this.uNext);
    this.v.set(this.vNext);
    this.w.set(this.wNext);

    this._projectIncompressible(7);
  }

  _projectIncompressible(iterations) {
    const { nx, ny, nz, dx, dy, dz } = this;
    const inv2dx = 0.5 / dx;
    const inv2dy = 0.5 / dy;
    const inv2dz = 0.5 / dz;
    const strideY = nx * nz;

    for (let iy = 0; iy < ny; iy++) {
      for (let iz = 0; iz < nz; iz++) {
        for (let ix = 0; ix < nx; ix++) {
          const id = this.idx(ix, iy, iz);
          if (this.blockage[id] >= 0.99) {
            this.div[id] = 0;
            this.pressure[id] = 0;
            continue;
          }

          const xm = ix > 0 && this.blockage[id - 1] < 0.99 ? this.u[id - 1] : 0;
          const xp = ix < nx - 1 && this.blockage[id + 1] < 0.99 ? this.u[id + 1] : 0;
          const ym = iy > 0 && this.blockage[id - strideY] < 0.99 ? this.v[id - strideY] : 0;
          const yp = iy < ny - 1 && this.blockage[id + strideY] < 0.99 ? this.v[id + strideY] : 0;
          const zm = iz > 0 && this.blockage[id - nx] < 0.99 ? this.w[id - nx] : 0;
          const zp = iz < nz - 1 && this.blockage[id + nx] < 0.99 ? this.w[id + nx] : 0;

          this.div[id] = (xp - xm) * inv2dx + (yp - ym) * inv2dy + (zp - zm) * inv2dz;
          this.pressure[id] *= 0.6;
        }
      }
    }

    const h2 = (dx * dx + dy * dy + dz * dz) / 3;

    for (let it = 0; it < iterations; it++) {
      for (let iy = 0; iy < ny; iy++) {
        for (let iz = 0; iz < nz; iz++) {
          for (let ix = 0; ix < nx; ix++) {
            const id = this.idx(ix, iy, iz);
            if (this.blockage[id] >= 0.99) continue;

            let sumP = 0;
            let neighbors = 0;

            if (ix > 0 && this.blockage[id - 1] < 0.99) {
              sumP += this.pressure[id - 1];
              neighbors++;
            }
            if (ix < nx - 1 && this.blockage[id + 1] < 0.99) {
              sumP += this.pressure[id + 1];
              neighbors++;
            }
            if (iz > 0 && this.blockage[id - nx] < 0.99) {
              sumP += this.pressure[id - nx];
              neighbors++;
            }
            if (iz < nz - 1 && this.blockage[id + nx] < 0.99) {
              sumP += this.pressure[id + nx];
              neighbors++;
            }
            if (iy > 0 && this.blockage[id - strideY] < 0.99) {
              sumP += this.pressure[id - strideY];
              neighbors++;
            }
            if (iy < ny - 1 && this.blockage[id + strideY] < 0.99) {
              sumP += this.pressure[id + strideY];
              neighbors++;
            }

            if (neighbors > 0) {
              this.pressure[id] = (sumP - this.div[id] * h2) / neighbors;
            }
          }
        }
      }
    }

    for (let iy = 0; iy < ny; iy++) {
      for (let iz = 0; iz < nz; iz++) {
        for (let ix = 0; ix < nx; ix++) {
          const id = this.idx(ix, iy, iz);
          if (this.blockage[id] >= 0.99) {
            this.u[id] = 0;
            this.v[id] = 0;
            this.w[id] = 0;
            continue;
          }

          const pCenter = this.pressure[id];
          const pXm = ix > 0 && this.blockage[id - 1] < 0.99 ? this.pressure[id - 1] : pCenter;
          const pXp = ix < nx - 1 && this.blockage[id + 1] < 0.99 ? this.pressure[id + 1] : pCenter;
          const pZm = iz > 0 && this.blockage[id - nx] < 0.99 ? this.pressure[id - nx] : pCenter;
          const pZp = iz < nz - 1 && this.blockage[id + nx] < 0.99 ? this.pressure[id + nx] : pCenter;
          const pYm = iy > 0 && this.blockage[id - strideY] < 0.99 ? this.pressure[id - strideY] : pCenter;
          const pYp = iy < ny - 1 && this.blockage[id + strideY] < 0.99 ? this.pressure[id + strideY] : pCenter;

          this.u[id] -= (pXp - pXm) * inv2dx * 0.85;
          this.v[id] -= (pYp - pYm) * inv2dy * 0.85;
          this.w[id] -= (pZp - pZm) * inv2dz * 0.85;

          if (ix === 0 && this.u[id] < 0) this.u[id] = 0;
          if (ix === nx - 1 && this.u[id] > 0) this.u[id] = 0;
          if (iy === 0 && this.v[id] < 0) this.v[id] = 0;
          if (iy === ny - 1 && this.v[id] > 0) this.v[id] = 0;
          if (iz === 0 && this.w[id] < 0) this.w[id] = 0;
          if (iz === nz - 1 && this.w[id] > 0) this.w[id] = 0;
        }
      }
    }
  }

  _stepTemperatureAndHumidity(dt, acs, envElements) {
    const { nx, ny, nz, dx, dy, dz, room } = this;
    const cellVol = dx * dy * dz;
    const cellHeatCap = 1.2 * 1005 * cellVol * 2.15;
    const ins = getInsulation(room.insulation);
    const roof = getRoofLoad(room.roofLoad);
    const vent = getVentilation(room.ventilation);
    const outdoorT = Number(room.outdoorTemp) || 35.0;
    const strideY = nx * nz;

    const diffAlpha = clamp((0.065 * dt) / ((dx * dx + dz * dz) * 0.5), 0.002, 0.14);
    // 시간당 환기회수(ACH)에 의한 실내 전역 외기 침투율
    const ventExchangeFrac = (vent.ach / 3600) * dt;

    for (let iy = 0; iy < ny; iy++) {
      const y = (iy + 0.5) * dy;
      for (let iz = 0; iz < nz; iz++) {
        const z = (iz + 0.5) * dz;
        for (let ix = 0; ix < nx; ix++) {
          const id = this.idx(ix, iy, iz);
          if (this.outside[id]) {
            this.tempNext[id] = outdoorT;
            continue;
          }

          const curT = this.temp[id];
          if (this.blockage[id] >= 0.99) {
            this.tempNext[id] = curT;
            continue;
          }

          const x = (ix + 0.5) * dx;
          const ux = this.u[id];
          const uy = this.v[id];
          const uz = this.w[id];
          let advT = curT;

          if (Math.abs(ux) + Math.abs(uy) + Math.abs(uz) > 0.015) {
            const spd = Math.hypot(ux, uy, uz);
            const traceDt = Math.min(dt, 0.95 / Math.max(0.25, spd));
            const minBx = ix > 0 ? 1.15 * dx : 0.5 * dx;
            const maxBx = ix < nx - 1 ? (nx - 1.15) * dx : (nx - 0.5) * dx;
            const minBz = iz > 0 ? 1.15 * dz : 0.5 * dz;
            const maxBz = iz < nz - 1 ? (nz - 1.15) * dz : (nz - 0.5) * dz;

            const backX = clamp(x - ux * traceDt, minBx, maxBx);
            const backY = clamp(y - uy * traceDt, 0.5 * dy, (ny - 0.55) * dy);
            const backZ = clamp(z - uz * traceDt, minBz, maxBz);

            const midIx = clamp(Math.floor(((x + backX) * 0.5) / dx), 0, nx - 1);
            const midIy = clamp(Math.floor(((y + backY) * 0.5) / dy), 0, ny - 1);
            const midIz = clamp(Math.floor(((z + backZ) * 0.5) / dz), 0, nz - 1);
            const targetIx = clamp(Math.floor(backX / dx), 0, nx - 1);
            const targetIy = clamp(Math.floor(backY / dy), 0, ny - 1);
            const targetIz = clamp(Math.floor(backZ / dz), 0, nz - 1);

            if (
              !this.outside[this.idx(targetIx, targetIy, targetIz)] &&
              this.blockage[this.idx(midIx, midIy, midIz)] < 0.95 &&
              this.blockage[this.idx(targetIx, targetIy, targetIz)] < 0.95
            ) {
              advT = this.sampleFieldTrilinear(this.temp, backX, backY, backZ);
            }
          }

          let sumNbr = 0;
          let wNbr = 0;
          if (ix > 0 && this.blockage[id - 1] < 0.99) {
            const perm = 1 - this.blockage[id - 1] * 0.85;
            sumNbr += this.temp[id - 1] * perm;
            wNbr += perm;
          }
          if (ix < nx - 1 && this.blockage[id + 1] < 0.99) {
            const perm = 1 - this.blockage[id + 1] * 0.85;
            sumNbr += this.temp[id + 1] * perm;
            wNbr += perm;
          }
          if (iz > 0 && this.blockage[id - nx] < 0.99) {
            const perm = 1 - this.blockage[id - nx] * 0.85;
            sumNbr += this.temp[id - nx] * perm;
            wNbr += perm;
          }
          if (iz < nz - 1 && this.blockage[id + nx] < 0.99) {
            const perm = 1 - this.blockage[id + nx] * 0.85;
            sumNbr += this.temp[id + nx] * perm;
            wNbr += perm;
          }
          if (iy > 0 && this.blockage[id - strideY] < 0.99) {
            sumNbr += this.temp[id - strideY];
            wNbr += 1;
          }
          if (iy < ny - 1 && this.blockage[id + strideY] < 0.99) {
            sumNbr += this.temp[id + strideY];
            wNbr += 1;
          }

          let nextT = wNbr > 0 ? advT + diffAlpha * (sumNbr / wNbr - advT) : advT;

          // 환기(ACH)에 의한 미세 외기 혼합
          nextT += (outdoorT - nextT) * ventExchangeFrac;

          let boundaryHeatW = 0;
          if (ix === 0) {
            boundaryHeatW += ins.uFactor * (dy * dz) * (outdoorT - nextT);
            if (room.windowWall === 'west' && y > 0.6 && y < room.height - 0.3) {
              boundaryHeatW += 95 * (dy * dz);
            }
          }
          if (ix === nx - 1) {
            boundaryHeatW += ins.uFactor * (dy * dz) * (outdoorT - nextT);
            if (room.windowWall === 'east' && y > 0.6 && y < room.height - 0.3) {
              boundaryHeatW += 70 * (dy * dz);
            }
          }
          if (iz === 0) {
            boundaryHeatW += ins.uFactor * (dx * dy) * (outdoorT - nextT);
            if (room.windowWall === 'north' && y > 0.6 && y < room.height - 0.3) {
              boundaryHeatW += 45 * (dx * dy);
            }
          }
          if (iz === nz - 1) {
            boundaryHeatW += ins.uFactor * (dx * dy) * (outdoorT - nextT);
            if (room.windowWall === 'south' && y > 0.5 && y < room.height - 0.25) {
              boundaryHeatW += 110 * (dx * dy);
            }
          }
          if (iy === ny - 1) {
            // 최상층 지붕 / 박공 지붕 천장 복사열 반영
            boundaryHeatW +=
              ins.uFactor * roof.roofFactor * (dx * dz) * (outdoorT - nextT) +
              roof.roofSolarW * (dx * dz);
          }

          const totalHeatW = boundaryHeatW + this.heatWatts[id];
          nextT += (totalHeatW * dt) / cellHeatCap;

          this.tempNext[id] = clamp(nextT, 12.0, 45.0);
        }
      }
    }

    // 습도에 따른 현열비(SHF: Sensible Heat Factor) 계산: 고습도일수록 제습(잠열)에 에너지가 일부 소모됨
    const latentShare = clamp((this.currentHumidity - 44) * 0.0065, 0, 0.28);
    const sensibleFactor = 1.0 - latentShare;

    let roomTempSum = 0;
    let roomTempCnt = 0;
    for (let i = 0; i < this.total; i++) {
      if (!this.outside[i] && this.blockage[i] < 0.95) {
        roomTempSum += this.tempNext[i];
        roomTempCnt++;
      }
    }
    const meanRoomT = roomTempCnt > 0 ? roomTempSum / roomTempCnt : Number(room.initialTemp) || 30.0;

    let stepPowerKW = 0;
    let stepCoolingW = 0;
    let dehumidifyTotalW = 0;
    let unspentCoolingJoules = 0;
    let activeTargetSum = 0;
    let activeAcCount = 0;

    for (const ac of acs) {
      if (!ac.enabled) continue;
      const spec = getAcSpec(ac.modelId);
      const fan = getFanMode(ac.fanMode);
      const ratedWatts = Number(ac.coolingWatts) || spec.coolingWatts;
      const ratedPowerKW = Number(ac.powerKW) || spec.powerKW;
      const targetT = Number(ac.targetTemp) || 24.0;
      activeTargetSum += targetT;
      activeAcCount++;

      const acY = clamp(Number(ac.y) ?? (room.height - spec.dimensions.h), 0, room.height - 0.1);
      const intakeY = clamp(acY + spec.dimensions.h * 0.85, 0.25, room.height - 0.12);
      const localIntakeT = this.sampleFieldTrilinear(
        this.tempNext,
        clamp(ac.x, 0.15, room.width - 0.15),
        intakeY,
        clamp(ac.z, 0.15, room.depth - 0.15)
      );
      // 토출구 냉기가 인접 보셀에 번져 흡입 온도 센서가 조기 단속되는 현상 방지 (실내 귀환 공기 반영)
      const intakeT = Math.max(localIntakeT, meanRoomT * 0.74 + localIntakeT * 0.26);

      const tempDiff = intakeT - targetT;
      let inverterRatio = 0.08;
      let activeCoolingW = 0;

      if (tempDiff > -0.4) {
        inverterRatio = clamp((tempDiff + 0.6) / 3.0, 0.18, 1.0);
        activeCoolingW = ratedWatts * fan.capacityFactor * inverterRatio;
      }

      const unitPowerKW =
        activeCoolingW > 0
          ? ratedPowerKW * fan.capacityFactor * (0.15 + 0.85 * Math.pow(inverterRatio, 1.15))
          : 0.035;

      stepPowerKW += unitPowerKW;
      stepCoolingW += activeCoolingW;
      dehumidifyTotalW += activeCoolingW * (spec.dehumidifyFactor || 1.0);

      if (activeCoolingW <= 0) continue;

      const sensibleWatts = activeCoolingW * sensibleFactor;
      const totalSensibleJoules = sensibleWatts * dt;
      const nozzles = this.getAcNozzles(ac);
      const cellWeightMap = new Map();

      for (const nzPt of nozzles) {
        for (let step = 0; step < 9; step++) {
          const dist = step * Math.min(dx, dz) * 0.78;
          const px = nzPt.x + nzPt.dx * dist;
          const py = nzPt.y + nzPt.dy * dist;
          const pz = nzPt.z + nzPt.dz * dist;
          const ix = Math.floor(px / dx);
          const iy = Math.floor(py / dy);
          const iz = Math.floor(pz / dz);
          if (ix < 0 || ix >= nx || iy < 0 || iy >= ny || iz < 0 || iz >= nz) break;
          const id = this.idx(ix, iy, iz);
          if (this.blockage[id] >= 0.95 || this.outside[id]) break;

          const coreW = Math.max(0.16, 1.0 - step * 0.1);
          cellWeightMap.set(id, (cellWeightMap.get(id) || 0) + coreW);

          if (step >= 2) {
            const sideW = coreW * 0.35;
            if (ix > 0) {
              const sid = id - 1;
              if (!this.outside[sid] && this.blockage[sid] < 0.92) {
                cellWeightMap.set(sid, (cellWeightMap.get(sid) || 0) + sideW);
              }
            }
            if (ix < nx - 1) {
              const sid = id + 1;
              if (!this.outside[sid] && this.blockage[sid] < 0.92) {
                cellWeightMap.set(sid, (cellWeightMap.get(sid) || 0) + sideW);
              }
            }
            if (iz > 0) {
              const sid = id - nx;
              if (!this.outside[sid] && this.blockage[sid] < 0.92) {
                cellWeightMap.set(sid, (cellWeightMap.get(sid) || 0) + sideW);
              }
            }
            if (iz < nz - 1) {
              const sid = id + nx;
              if (!this.outside[sid] && this.blockage[sid] < 0.92) {
                cellWeightMap.set(sid, (cellWeightMap.get(sid) || 0) + sideW);
              }
            }
          }
        }
      }

      let absorbedJoules = 0;
      if (cellWeightMap.size > 0) {
        let sumW = 0;
        for (const w of cellWeightMap.values()) sumW += w;
        const minSupplyTemp = Math.max(13.5, targetT - 7.5);
        for (const [cid, cw] of cellWeightMap.entries()) {
          const prevT = this.tempNext[cid];
          const shareJoules = totalSensibleJoules * (cw / sumW);
          const nextT = Math.max(minSupplyTemp, prevT - shareJoules / cellHeatCap);
          this.tempNext[cid] = nextT;
          absorbedJoules += Math.max(0, prevT - nextT) * cellHeatCap;
        }
      }

      unspentCoolingJoules += Math.max(0, totalSensibleJoules - absorbedJoules);
    }

    // 코어 노즐 주변에서 포화되고 남은 순환 냉방 에너지를 실제 바람(spd > 0.04m/s)이 닿는 구역에만 비례 분배
    // (칸막이로 막혀 바람이 0인 사각지대는 대류 냉방이 차단되어 실제처럼 더운 구역으로 남음)
    if (unspentCoolingJoules > 1.0 && activeAcCount > 0) {
      const meanTarget = activeTargetSum / activeAcCount;
      const mixFloorT = Math.max(15.5, meanTarget - 1.0);
      let totalFlowWeight = 0;

      for (let i = 0; i < this.total; i++) {
        if (this.outside[i] || this.blockage[i] >= 0.95) continue;
        const excess = this.tempNext[i] - mixFloorT;
        if (excess <= 0) continue;
        const spd = Math.hypot(this.u[i], this.v[i], this.w[i]);
        if (spd <= 0.04) continue;
        totalFlowWeight += Math.min(3.2, (spd - 0.04) * 2.2) * excess;
      }

      if (totalFlowWeight > 1e-5) {
        const invTotalW = 1.0 / totalFlowWeight;
        const maxMixDrop = 0.35 * dt;
        for (let i = 0; i < this.total; i++) {
          if (this.outside[i] || this.blockage[i] >= 0.95) continue;
          const excess = this.tempNext[i] - mixFloorT;
          if (excess <= 0) continue;
          const spd = Math.hypot(this.u[i], this.v[i], this.w[i]);
          if (spd <= 0.04) continue;
          const w = Math.min(3.2, (spd - 0.04) * 2.2) * excess;
          const cellJoules = unspentCoolingJoules * (w * invTotalW);
          const drop = Math.min(excess, maxMixDrop, cellJoules / cellHeatCap);
          this.tempNext[i] -= drop;
        }
      }
    }

    // 실내 상대습도 동적 변화 (에어컨 제습 vs 환기/열린문/조리 수증기 유입)
    const roomVolume = Math.max(15, computeRoomFloorArea(room) * room.height);
    const openDoorsCount = envElements.filter((e) => e.envKind === 'open-door').length;
    const cookingCount = envElements.filter((e) => e.envKind === 'kitchen-heat').length;
    const outdoorRH = clamp(Number(room.humidity) || 60, 35, 92);

    const dehumidDropRate = (dehumidifyTotalW / (roomVolume * 1650)) * dt;
    const moistureGainRate =
      ((vent.ach * 0.45 + openDoorsCount * 0.8) / 3600) * (outdoorRH - this.currentHumidity) * dt +
      (cookingCount * 0.018 * dt);

    this.currentHumidity = clamp(
      this.currentHumidity - dehumidDropRate * Math.max(0, this.currentHumidity - 38) + moistureGainRate,
      34,
      92
    );

    this.temp.set(this.tempNext);
    return { powerKW: stepPowerKW, coolingWatts: stepCoolingW };
  }

  /**
   * 기다리지 않고 N초(예: 600초 = 10분) 후 냉방 결과를 즉시 시뮬레이션
   */
  fastForward(seconds, acs, partitions, obstacles, envElements = []) {
    if (!this.room || !this.temp) return;
    if (this._geometryDirty) {
      this.voxelizeScene(partitions, obstacles, envElements);
    }

    for (let k = 0; k < 16; k++) {
      this._updateVelocityField(0.06, acs, envElements);
    }

    const dt = 3.5;
    const steps = clamp(Math.round(seconds / dt), 1, 600);
    let lastPower = 0;
    let lastCooling = 0;

    for (let s = 0; s < steps; s++) {
      if (s % 22 === 0) {
        this._updateVelocityField(0.06, acs, envElements);
      }
      this.simTimeSec += dt;
      const res = this._stepTemperatureAndHumidity(dt, acs, envElements);
      lastPower = res.powerKW;
      lastCooling = res.coolingWatts;
      this.cumulativeKWh += (res.powerKW * dt) / 3600;

      if (this.simTimeSec - this._lastHistoryTime >= 20.0 || s === steps - 1) {
        const snap = this.computeMetrics(acs, obstacles, envElements);
        this.history.push({
          t: this.simTimeSec,
          avgTemp: snap.avgTemp,
          comfortTemp: snap.comfortTemp,
        });
        if (this.history.length > 180) this.history.shift();
        this._lastHistoryTime = this.simTimeSec;
      }
    }

    this.currentPowerKW = lastPower;
    this.currentCoolingWatts = lastCooling;
  }

  computeMetrics(acs, obstacles, envElements = []) {
    if (!this.room || !this.temp) {
      return {
        avgTemp: 31,
        comfortTemp: 31,
        ceilingTemp: 31,
        humidity: 60,
        minTemp: 31,
        maxTemp: 31,
        comfortMin: 31,
        comfortMax: 31,
        uniformity: 100,
        deadZoneRatio: 0,
        stagnantRatio: 0,
        cooledRatio: 0,
        recommendedWatts: 0,
        installedWatts: 0,
        capacityStatus: 'empty',
        occupantReadings: [],
        zoneReadings: [],
        plainAdvice: {
          tone: 'warn',
          title: '공간 준비 중',
          detail: '에어컨을 배치하고 냉방 시작을 눌러 보세요.',
        },
      };
    }

    const { nx, ny, nz, dx, dy, dz, room } = this;
    const activeAcs = acs.filter((a) => a.enabled);
    const avgTarget =
      activeAcs.length > 0
        ? activeAcs.reduce((s, a) => s + (Number(a.targetTemp) || 24), 0) / activeAcs.length
        : 24.0;

    let sumAll = 0;
    let cntAll = 0;
    let sumComfort = 0;
    let cntComfort = 0;
    let sumCeiling = 0;
    let cntCeiling = 0;
    let minT = 99;
    let maxT = -99;
    let comfortMin = 99;
    let comfortMax = -99;
    let hotCount = 0;
    let cooledCount = 0;

    for (let iy = 0; iy < ny; iy++) {
      const y = (iy + 0.5) * dy;
      const inComfortBand = y >= 0.25 && y <= 1.75;
      const inCeilingBand = iy >= ny - 2;
      for (let iz = 0; iz < nz; iz++) {
        for (let ix = 0; ix < nx; ix++) {
          const id = this.idx(ix, iy, iz);
          if (this.outside[id] || this.blockage[id] >= 0.99) continue;
          const t = this.temp[id];
          sumAll += t;
          cntAll++;
          if (t < minT) minT = t;
          if (t > maxT) maxT = t;

          if (inComfortBand) {
            sumComfort += t;
            cntComfort++;
            if (t < comfortMin) comfortMin = t;
            if (t > comfortMax) comfortMax = t;
            if (t > avgTarget + 2.6) hotCount++;
            if (t <= avgTarget + 1.2) cooledCount++;
          }
          if (inCeilingBand) {
            sumCeiling += t;
            cntCeiling++;
          }
        }
      }
    }

    const avgTemp = cntAll > 0 ? sumAll / cntAll : room.initialTemp;
    const comfortTemp = cntComfort > 0 ? sumComfort / cntComfort : avgTemp;
    const ceilingTemp = cntCeiling > 0 ? sumCeiling / cntCeiling : avgTemp;
    if (cntAll === 0) {
      minT = avgTemp;
      maxT = avgTemp;
    }
    if (cntComfort === 0) {
      comfortMin = comfortTemp;
      comfortMax = comfortTemp;
    }

    let varSum = 0;
    let stagnantCount = 0;
    if (cntComfort > 0) {
      for (let iy = 0; iy < ny; iy++) {
        const y = (iy + 0.5) * dy;
        if (y < 0.25 || y > 1.75) continue;
        for (let iz = 0; iz < nz; iz++) {
          for (let ix = 0; ix < nx; ix++) {
            const id = this.idx(ix, iy, iz);
            if (this.outside[id] || this.blockage[id] >= 0.99) continue;
            const t = this.temp[id];
            const d = t - comfortTemp;
            varSum += d * d;
            // 평균보다 1.5°C 이상 더 뜨겁고 희망온도보다 1.8°C 이상 높은 실제 막힌 사각지대
            if (t > comfortTemp + 1.5 && t > avgTarget + 1.8) {
              stagnantCount++;
            }
          }
        }
      }
    }
    const stdDev = cntComfort > 0 ? Math.sqrt(varSum / cntComfort) : 0;
    const uniformity = clamp(Math.round(100 - stdDev * 16), 35, 100);
    const deadZoneRatio = cntComfort > 0 ? Math.round((hotCount / cntComfort) * 100) : 0;
    const stagnantRatio = cntComfort > 0 ? Math.round((stagnantCount / cntComfort) * 100) : 0;
    const cooledRatio = cntComfort > 0 ? Math.round((cooledCount / cntComfort) * 100) : 0;

    // 3D 바닥에 직관적으로 숫자를 띄우기 위한 구역별 온도 샘플링 (3×2 또는 3×3 격자)
    const cols = room.width >= 5.0 ? 3 : 2;
    const rows = room.depth >= 5.6 ? 3 : 2;
    const colNames = cols === 3 ? ['좌측', '중앙', '우측'] : ['좌측', '우측'];
    const rowNames = rows === 3 ? ['후면', '중간', '전면'] : ['안쪽', '앞쪽'];
    const sampleIy = clamp(Math.floor(1.05 / dy), 1, ny - 2);
    const zoneReadings = [];

    for (let rz = 0; rz < rows; rz++) {
      for (let cx = 0; cx < cols; cx++) {
        const zx = ((cx + 0.5) / cols) * room.width;
        const zz = ((rz + 0.5) / rows) * room.depth;
        if (isPointOutsideRoom(room, zx, zz)) continue;

        const baseIx = clamp(Math.floor(zx / dx), 0, nx - 1);
        const baseIz = clamp(Math.floor(zz / dz), 0, nz - 1);
        let zSum = 0;
        let zSpd = 0;
        let zCnt = 0;

        for (let oz = -1; oz <= 1; oz++) {
          for (let ox = -1; ox <= 1; ox++) {
            const tix = clamp(baseIx + ox, 0, nx - 1);
            const tiz = clamp(baseIz + oz, 0, nz - 1);
            const tid = this.idx(tix, sampleIy, tiz);
            if (!this.outside[tid] && this.blockage[tid] < 0.95) {
              zSum += this.temp[tid];
              zSpd += Math.hypot(this.u[tid], this.v[tid], this.w[tid]);
              zCnt++;
            }
          }
        }

        if (zCnt > 0) {
          const zTemp = zSum / zCnt;
          let status = 'ok';
          if (zTemp <= avgTarget + 1.3) status = 'cool';
          else if (zTemp > comfortTemp + 1.4 && zTemp > avgTarget + 1.8) status = 'hot';
          zoneReadings.push({
            id: `zone-${cx}-${rz}`,
            label: `${colNames[cx]} ${rowNames[rz]}`,
            x: zx,
            z: zz,
            temp: zTemp,
            speed: zSpd / zCnt,
            status,
          });
        }
      }
    }

    // 권장 냉방 용량 계산
    const floorArea = computeRoomFloorArea(room);
    const pyeong = (floorArea / 3.3058).toFixed(1);
    const heightFactor = Math.max(0.92, Math.pow(room.height / 2.45, 0.88));
    const insMap = { high: 105, normal: 132, poor: 168, curtainwall: 205 };
    const insFactor = insMap[room.insulation] || 132;
    const roofBonus = room.roofLoad === 'panel' ? 1.24 : room.roofLoad === 'top' ? 1.12 : 1.0;
    const ventBonus = room.ventilation === 'leaky' ? 1.18 : 1.0;
    const humidityBonus = 1 + Math.max(0, ((Number(room.humidity) || 60) - 55) * 0.004);

    const internalHeat =
      obstacles.reduce((s, o) => s + (Number(o.heatWatts) || 0), 0) +
      envElements.reduce((s, e) => s + (Number(e.heatWatts) || 0), 0);
    const windowLoad = room.windowWall && room.windowWall !== 'none' ? 450 : 0;

    const recommendedWatts = Math.round(
      (floorArea * insFactor * heightFactor * roofBonus * ventBonus + internalHeat * 1.15 + windowLoad) *
        humidityBonus
    );

    const installedWatts = activeAcs.reduce((s, a) => {
      const spec = getAcSpec(a.modelId);
      return s + (Number(a.coolingWatts) || spec.coolingWatts);
    }, 0);

    let capacityStatus = 'adequate';
    if (activeAcs.length === 0) capacityStatus = 'none';
    else if (installedWatts < recommendedWatts * 0.82) capacityStatus = 'under';
    else if (installedWatts > recommendedWatts * 1.48) capacityStatus = 'over';

    const humidityPenalty = (this.currentHumidity - 50) * 0.035;

    const occupantReadings = obstacles
      .filter((o) => o.kind === 'occupant')
      .map((occ) => {
        const sampleY = clamp((Number(occ.y) || 0) + 1.15, 0.3, room.height - 0.2);
        const pt = this.samplePoint(occ.x, sampleY, occ.z);
        const feltTemp = pt.temp + humidityPenalty - Math.min(2.2, Math.sqrt(pt.speed) * 0.9);
        return {
          id: occ.id,
          name: occ.name,
          airTemp: pt.temp,
          feltTemp,
          windSpeed: pt.speed,
        };
      });

    // 초보자 눈높이의 쉬운 한글 진단 및 행동 가이드 생성
    let plainAdvice;
    const hottestZone =
      zoneReadings.length > 0
        ? [...zoneReadings].sort((a, b) => b.temp - a.temp)[0]
        : null;
    const coolestZone =
      zoneReadings.length > 0
        ? [...zoneReadings].sort((a, b) => a.temp - b.temp)[0]
        : null;

    if (activeAcs.length === 0) {
      plainAdvice = {
        tone: 'warn',
        title: '켜져 있는 에어컨이 없습니다',
        detail: `'✨ 맞춤 에어컨 자동 배치' 버튼을 누르면 ${pyeong}평 공간에 알맞은 상용 모델을 골라 바로 놓아 드립니다.`,
      };
    } else if (capacityStatus === 'under') {
      const needPyeong = Math.max(6, Math.round(recommendedWatts / 400));
      plainAdvice = {
        tone: 'warn',
        title: `방 크기(${pyeong}평)에 비해 에어컨 용량이 부족합니다`,
        detail: `최소 ${needPyeong}평형급 이상 모델로 교체하거나, 덜 시원한 구역에 6평형 보조 벽걸이를 한 대 더 추가해 보세요.`,
      };
    } else if (this.simTimeSec < 45 && comfortTemp > avgTarget + 3.0) {
      plainAdvice = {
        tone: 'tip',
        title: '방 안으로 찬 바람이 퍼지기 시작했습니다',
        detail: `기다리지 않고 결과를 바로 확인하려면 상단의 '⚡ 10분 후 결과' 버튼을 눌러 보세요.`,
      };
    } else if (
      hottestZone &&
      coolestZone &&
      hottestZone.temp - coolestZone.temp >= 2.8 &&
      hottestZone.temp > avgTarget + 1.8
    ) {
      plainAdvice = {
        tone: 'warn',
        title: `${hottestZone.label} 구역(${hottestZone.temp.toFixed(1)}°C)에 바람이 덜 닿습니다`,
        detail: `시원한 곳(${coolestZone.temp.toFixed(1)}°C)과 온도 차가 큽니다. 에어컨의 파란 '🎯 바람 과녁'을 ${hottestZone.label} 쪽으로 끌어당기거나 칸막이 위치를 조정해 보세요.`,
      };
    } else if (comfortTemp <= avgTarget + 1.3) {
      plainAdvice = {
        tone: 'good',
        title: `방 전체가 시원하고 고르게 냉방되었습니다 (${comfortTemp.toFixed(1)}°C)`,
        detail: `현재 에어컨 배치와 풍향이 이 공간 구조에 잘 맞습니다.`,
      };
    } else {
      plainAdvice = {
        tone: 'tip',
        title: `희망 온도(${avgTarget.toFixed(0)}°C)를 향해 순조롭게 식는 중입니다`,
        detail: `'⚡ 10분 후 결과'를 누르면 충분히 냉방된 뒤의 최종 온도 분포를 바로 볼 수 있습니다.`,
      };
    }

    return {
      avgTemp,
      comfortTemp,
      ceilingTemp,
      humidity: this.currentHumidity,
      minTemp: minT,
      maxTemp: maxT,
      comfortMin,
      comfortMax,
      uniformity,
      deadZoneRatio,
      stagnantRatio,
      cooledRatio,
      avgTarget,
      recommendedWatts,
      installedWatts,
      capacityStatus,
      occupantReadings,
      zoneReadings,
      hottestZone,
      coolestZone,
      plainAdvice,
    };
  }
}

export function temperatureToRGB(tempC) {
  const stops = [
    { t: 16.5, r: 29, g: 112, b: 247 },
    { t: 20.5, r: 14, g: 196, b: 242 },
    { t: 24.0, r: 34, g: 211, b: 158 },
    { t: 27.5, r: 244, g: 202, b: 68 },
    { t: 30.5, r: 249, g: 115, b: 36 },
    { t: 34.0, r: 225, g: 45, b: 57 },
  ];

  if (tempC <= stops[0].t) return [stops[0].r, stops[0].g, stops[0].b];
  const last = stops[stops.length - 1];
  if (tempC >= last.t) return [last.r, last.g, last.b];

  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (tempC >= a.t && tempC <= b.t) {
      const f = (tempC - a.t) / (b.t - a.t);
      return [
        Math.round(a.r + (b.r - a.r) * f),
        Math.round(a.g + (b.g - a.g) * f),
        Math.round(a.b + (b.b - a.b) * f),
      ];
    }
  }
  return [200, 200, 200];
}
