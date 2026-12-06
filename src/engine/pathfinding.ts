import { MapData } from '../types/game';

export function isWalkable(map: MapData, x: number, y: number): boolean {
  const tx = Math.round(x);
  const ty = Math.round(y);
  if (tx < 0 || ty < 0 || tx >= map.w || ty >= map.h) return false;
  return map.walk[ty]?.[tx] === 1;
}

/**
 * Можно ли сместиться из (x, y) в (nx, ny). Для диагональных шагов обе соседние клетки
 * тоже должны быть проходимы — иначе сущность «протискивается» сквозь угол стен.
 */
export function canStepTo(map: MapData, x: number, y: number, nx: number, ny: number): boolean {
  if (!isWalkable(map, nx, ny)) return false;
  const tx = Math.round(x);
  const ty = Math.round(y);
  const ntx = Math.round(nx);
  const nty = Math.round(ny);
  if (tx !== ntx && ty !== nty) {
    return isWalkable(map, ntx, ty) && isWalkable(map, tx, nty);
  }
  return true;
}

/** Прямая видимость по проходимым клеткам (шаг 0.25 тайла, без срезания углов). */
export function hasLineOfSight(map: MapData, x0: number, y0: number, x1: number, y1: number): boolean {
  const dist = Math.hypot(x1 - x0, y1 - y0);
  if (dist < 0.001) return true;
  const steps = Math.max(1, Math.ceil(dist / 0.25));
  let px = x0;
  let py = y0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const cx = x0 + (x1 - x0) * t;
    const cy = y0 + (y1 - y0) * t;
    if (!canStepTo(map, px, py, cx, cy)) return false;
    px = cx;
    py = cy;
  }
  return true;
}

/**
 * Убирает «лесенку» из пути по клеткам: оставляет только те точки, между которыми
 * нет прямой видимости, чтобы персонаж шёл по прямой, а не зигзагом.
 */
export function smoothPath(
  map: MapData,
  startX: number,
  startY: number,
  path: [number, number][]
): [number, number][] {
  if (path.length <= 1) return path;
  const result: [number, number][] = [];
  let cx = startX;
  let cy = startY;
  let i = 0;
  while (i < path.length) {
    let far = i;
    for (let j = path.length - 1; j > i; j--) {
      if (hasLineOfSight(map, cx, cy, path[j][0], path[j][1])) {
        far = j;
        break;
      }
    }
    result.push(path[far]);
    cx = path[far][0];
    cy = path[far][1];
    i = far + 1;
  }
  return result;
}

export function findNearestWalkable(map: MapData, startX: number, startY: number): [number, number] {
  const sx = Math.max(0, Math.min(map.w - 1, Math.round(startX)));
  const sy = Math.max(0, Math.min(map.h - 1, Math.round(startY)));
  if (isWalkable(map, sx, sy)) return [sx, sy];

  for (let r = 1; r <= 12; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const nx = sx + dx;
        const ny = sy + dy;
        if (isWalkable(map, nx, ny)) return [nx, ny];
      }
    }
  }
  for (let y = 0; y < map.h; y++) {
    for (let x = 0; x < map.w; x++) {
      if (isWalkable(map, x, y)) return [x, y];
    }
  }
  return [1, 1];
}

export function computeReachableMask(map: MapData, startX: number, startY: number): Uint8Array {
  const mask = new Uint8Array(map.w * map.h);
  const [sx, sy] = findNearestWalkable(map, startX, startY);
  const startIdx = sy * map.w + sx;
  mask[startIdx] = 1;
  const queue: number[] = [startIdx];
  let head = 0;

  while (head < queue.length) {
    const cur = queue[head++];
    const cx = cur % map.w;
    const cy = Math.floor(cur / map.w);
    const neighbors = [
      [cx, cy - 1],
      [cx, cy + 1],
      [cx - 1, cy],
      [cx + 1, cy],
    ];
    for (const [nx, ny] of neighbors) {
      if (nx < 0 || ny < 0 || nx >= map.w || ny >= map.h) continue;
      if (map.walk[ny]?.[nx] !== 1) continue;
      const nIdx = ny * map.w + nx;
      if (mask[nIdx] === 0) {
        mask[nIdx] = 1;
        queue.push(nIdx);
      }
    }
  }
  return mask;
}

export function findNearestReachable(
  map: MapData,
  mask: Uint8Array,
  targetX: number,
  targetY: number
): [number, number] {
  const tx = Math.max(0, Math.min(map.w - 1, Math.round(targetX)));
  const ty = Math.max(0, Math.min(map.h - 1, Math.round(targetY)));
  if (mask[ty * map.w + tx] === 1) return [tx, ty];

  let bestX = tx;
  let bestY = ty;
  let bestDist = Infinity;

  for (let y = 0; y < map.h; y++) {
    for (let x = 0; x < map.w; x++) {
      if (mask[y * map.w + x] === 1) {
        const d = (x - tx) * (x - tx) + (y - ty) * (y - ty);
        if (d < bestDist) {
          bestDist = d;
          bestX = x;
          bestY = y;
        }
      }
    }
  }
  return [bestX, bestY];
}

export interface AStarResult {
  path: [number, number][];
  reached: boolean;
}

export function findPathAStarFull(
  map: MapData,
  startX: number,
  startY: number,
  goalX: number,
  goalY: number,
  maxSteps = 1200
): AStarResult {
  const [sx, sy] = findNearestWalkable(map, startX, startY);
  const [gx, gy] = findNearestWalkable(map, goalX, goalY);

  if (sx === gx && sy === gy) return { path: [], reached: true };

  const key = (x: number, y: number) => y * map.w + x;
  const startKey = key(sx, sy);
  const goalKey = key(gx, gy);

  const open: number[] = [startKey];
  const cameFrom = new Int32Array(map.w * map.h).fill(-1);
  const gScore = new Float32Array(map.w * map.h).fill(Infinity);
  const fScore = new Float32Array(map.w * map.h).fill(Infinity);
  const inOpen = new Uint8Array(map.w * map.h);

  gScore[startKey] = 0;
  fScore[startKey] = Math.abs(gx - sx) + Math.abs(gy - sy);
  inOpen[startKey] = 1;

  const dirs = [
    [0, -1],
    [0, 1],
    [-1, 0],
    [1, 0],
  ];

  let iter = 0;
  let bestKey = startKey;
  let bestDist = Math.abs(gx - sx) + Math.abs(gy - sy);

  while (open.length > 0 && iter < maxSteps) {
    iter++;
    let minIdx = 0;
    let minF = fScore[open[0]];
    for (let i = 1; i < open.length; i++) {
      if (fScore[open[i]] < minF) {
        minF = fScore[open[i]];
        minIdx = i;
      }
    }

    const current = open[minIdx];
    open[minIdx] = open[open.length - 1];
    open.pop();
    inOpen[current] = 0;

    if (current === goalKey) {
      return { path: reconstructPath(cameFrom, current, startKey, map.w), reached: true };
    }

    const cx = current % map.w;
    const cy = Math.floor(current / map.w);
    const distToGoal = Math.abs(gx - cx) + Math.abs(gy - cy);
    if (distToGoal < bestDist) {
      bestDist = distToGoal;
      bestKey = current;
    }

    for (const [dx, dy] of dirs) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= map.w || ny >= map.h) continue;
      if (map.walk[ny]?.[nx] !== 1) continue;

      const nk = key(nx, ny);
      const tentativeG = gScore[current] + 1;
      if (tentativeG < gScore[nk]) {
        cameFrom[nk] = current;
        gScore[nk] = tentativeG;
        fScore[nk] = tentativeG + Math.abs(gx - nx) + Math.abs(gy - ny);
        if (!inOpen[nk]) {
          open.push(nk);
          inOpen[nk] = 1;
        }
      }
    }
  }

  if (bestKey !== startKey) {
    return {
      path: reconstructPath(cameFrom, bestKey, startKey, map.w),
      reached: bestDist <= 1,
    };
  }
  return { path: [], reached: false };
}

export function findPathAStar(
  map: MapData,
  startX: number,
  startY: number,
  goalX: number,
  goalY: number,
  maxSteps = 1200
): [number, number][] {
  return findPathAStarFull(map, startX, startY, goalX, goalY, maxSteps).path;
}

function reconstructPath(
  cameFrom: Int32Array,
  current: number,
  startKey: number,
  width: number
): [number, number][] {
  const path: [number, number][] = [];
  let cur = current;
  let guard = 0;
  while (cur !== -1 && cur !== startKey && guard < 1200) {
    path.push([cur % width, Math.floor(cur / width)]);
    cur = cameFrom[cur];
    guard++;
  }
  path.reverse();
  return path;
}

export function findNextMapToward(maps: MapData[], fromMapId: number, targetMapId: number): number | null {
  if (fromMapId === targetMapId) return null;
  const visited = new Set<number>([fromMapId]);
  const queue: { mapId: number; firstHop: number | null }[] = [{ mapId: fromMapId, firstHop: null }];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const map = maps[cur.mapId];
    if (!map) continue;
    for (const p of map.portals) {
      const nextId = p[1];
      if (nextId < 1 || nextId >= maps.length) continue;
      const firstHop = cur.firstHop ?? nextId;
      if (nextId === targetMapId) return firstHop;
      if (!visited.has(nextId)) {
        visited.add(nextId);
        queue.push({ mapId: nextId, firstHop });
      }
    }
  }
  return null;
}
