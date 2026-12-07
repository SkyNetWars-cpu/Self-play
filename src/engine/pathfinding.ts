import { MapData } from '../types/game';

export function isWalkable(map: MapData, x: number, y: number): boolean {
  const tx = Math.round(x);
  const ty = Math.round(y);
  if (tx < 0 || ty < 0 || tx >= map.w || ty >= map.h) return false;
  return map.walk[ty]?.[tx] === 1;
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

export function computeMapHops(
  maps: MapData[],
  fromMapId: number,
  allowedFirstHops?: Set<number>
): Map<number, { hops: number; firstHop: number }> {
  const result = new Map<number, { hops: number; firstHop: number }>();
  const visited = new Set<number>([fromMapId]);
  const queue: { mapId: number; hops: number; firstHop: number | null }[] = [
    { mapId: fromMapId, hops: 0, firstHop: null },
  ];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const map = maps[cur.mapId];
    if (!map) continue;
    for (const p of map.portals) {
      const nextId = p[1];
      if (nextId < 1 || nextId >= maps.length) continue;
      if (cur.hops === 0 && allowedFirstHops && !allowedFirstHops.has(nextId)) continue;
      const firstHop = cur.firstHop ?? nextId;
      if (!visited.has(nextId)) {
        visited.add(nextId);
        const nextHops = cur.hops + 1;
        result.set(nextId, { hops: nextHops, firstHop });
        queue.push({ mapId: nextId, hops: nextHops, firstHop });
      }
    }
  }
  return result;
}

export function findNextMapToward(maps: MapData[], fromMapId: number, targetMapId: number): number | null {
  if (fromMapId === targetMapId) return null;
  return computeMapHops(maps, fromMapId).get(targetMapId)?.firstHop ?? null;
}
