import { AtlasData, MapData } from '../types/game';

export interface PlacedMapProp {
  actorId: number;
  x: number;
  y: number;
  scale: number;
  animated: boolean;
  sortOffsetY: number;
  isLarge: boolean;
}

// Prop actors that belong to portals / ground pads / ambient markers rather than obstacle clusters
const PORTAL_OR_MARKER_ACTORS = new Set([7, 31, 32, 33]);

// Large architectural / monumental props that look best on multi-tile blocked clusters
const LARGE_STRUCTURAL_ACTORS = new Set([9, 21, 22, 23, 24, 29, 30, 76]);

// Tall forest/tree/pillar props (narrow base footprint, tall canopy extending upward)
const TALL_TREE_OR_PILLAR_ACTORS = new Set([1, 2, 3, 4, 8, 17, 27, 28, 86, 88]);

// Animated flame / brazier / glowing prop actors
const ANIMATED_PROP_ACTORS = new Set([26, 31, 33]);

function hashCoord(mapId: number, x: number, y: number, salt = 0): number {
  let h = (mapId * 73856093) ^ (x * 19349663) ^ (y * 83492791) ^ (salt * 2654435761);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b);
  return (h ^ (h >>> 16)) >>> 0;
}

function getActorDimensions(atlas: AtlasData, actorId: number): { w: number; h: number; animated: boolean } {
  const act = atlas.actors[actorId];
  if (!act || act.length === 0) return { w: 0, h: 0, animated: false };
  const frames = act[0];
  if (!frames || frames.length === 0) return { w: 0, h: 0, animated: false };
  const comp = atlas.composites[frames[0]] || [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [spIdx, dx, dy] of comp) {
    if (Math.abs(dx) > 220 || Math.abs(dy) > 220) continue;
    const sp = atlas.sprites[spIdx];
    if (!sp) continue;
    const x0 = dx - sp[4] / 2;
    const y0 = dy - sp[5] / 2;
    minX = Math.min(minX, x0);
    minY = Math.min(minY, y0);
    maxX = Math.max(maxX, x0 + sp[4]);
    maxY = Math.max(maxY, y0 + sp[5]);
  }
  if (!Number.isFinite(minX)) return { w: 0, h: 0, animated: false };
  return {
    w: maxX - minX,
    h: maxY - minY,
    animated: frames.length > 1 || ANIMATED_PROP_ACTORS.has(actorId),
  };
}

interface Walk0Cluster {
  tiles: [number, number][];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function extractBlockedClusters(map: MapData): Walk0Cluster[] {
  const visited = new Uint8Array(map.w * map.h);
  const clusters: Walk0Cluster[] = [];

  for (let y = 0; y < map.h; y++) {
    for (let x = 0; x < map.w; x++) {
      if (map.walk[y]?.[x] !== 0) continue;
      const startIdx = y * map.w + x;
      if (visited[startIdx]) continue;

      const queue: [number, number][] = [[x, y]];
      visited[startIdx] = 1;
      const tiles: [number, number][] = [];
      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;

      let head = 0;
      while (head < queue.length) {
        const [cx, cy] = queue[head++];
        tiles.push([cx, cy]);
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        const neighbors = [
          [cx, cy - 1],
          [cx, cy + 1],
          [cx - 1, cy],
          [cx + 1, cy],
        ];
        for (const [nx, ny] of neighbors) {
          if (nx < 0 || ny < 0 || nx >= map.w || ny >= map.h) continue;
          if (map.walk[ny]?.[nx] !== 0) continue;
          const nIdx = ny * map.w + nx;
          if (!visited[nIdx]) {
            visited[nIdx] = 1;
            queue.push([nx, ny]);
          }
        }
      }

      clusters.push({ tiles, minX, maxX, minY, maxY });
    }
  }

  return clusters;
}

function isAdjacentToWalkable(map: MapData, x: number, y: number): boolean {
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dy === 0) continue;
      const nx = x + dx;
      const ny = y + dy;
      if (nx >= 0 && ny >= 0 && nx < map.w && ny < map.h && map.walk[ny]?.[nx] === 1) {
        return true;
      }
    }
  }
  return false;
}

const mapPropsCache = new WeakMap<MapData, PlacedMapProp[]>();

export function getMapPlacedProps(map: MapData, atlas: AtlasData): PlacedMapProp[] {
  const cached = mapPropsCache.get(map);
  if (cached) return cached;

  const rawActors = (map.actors || []).filter((id) => {
    if (PORTAL_OR_MARKER_ACTORS.has(id)) return false;
    const dims = getActorDimensions(atlas, id);
    return dims.w > 0 && dims.h > 0;
  });

  if (rawActors.length === 0) {
    mapPropsCache.set(map, []);
    return [];
  }

  const dimsById = new Map<number, { w: number; h: number; animated: boolean }>();
  for (const id of rawActors) {
    dimsById.set(id, getActorDimensions(atlas, id));
  }

  const largePool = rawActors.filter((id) => {
    const d = dimsById.get(id)!;
    return LARGE_STRUCTURAL_ACTORS.has(id) || d.w >= 52;
  });
  const tallPool = rawActors.filter((id) => TALL_TREE_OR_PILLAR_ACTORS.has(id));
  const detailPool = rawActors.filter(
    (id) => !LARGE_STRUCTURAL_ACTORS.has(id) && !TALL_TREE_OR_PILLAR_ACTORS.has(id)
  );
  const compactPool = [...tallPool, ...tallPool, ...detailPool]; // Favor lush trees/pillars alongside rocks/crates

  const placed: PlacedMapProp[] = [];
  const hasTooClose = (x: number, y: number, minDist: number, onlyLarge = false): boolean => {
    for (const p of placed) {
      if (onlyLarge && !p.isLarge) continue;
      if (Math.hypot(p.x - x, p.y - y) < minDist) return true;
    }
    return false;
  };

  const addProp = (actorId: number, x: number, y: number) => {
    const dims = dimsById.get(actorId);
    if (!dims) return;
    const isLarge = LARGE_STRUCTURAL_ACTORS.has(actorId) || dims.w >= 52 || dims.h >= 70;
    const scale = dims.w >= 90 ? 1.55 : isLarge ? 1.65 : 1.75;
    // Dragon ribcage (22) is center-anchored; push sort slightly downward to its lower teeth/ribs
    const sortOffsetY = actorId === 22 ? 18 : 6;
    placed.push({
      actorId,
      x,
      y,
      scale,
      animated: dims.animated,
      sortOffsetY,
      isLarge,
    });
  };

  const clusters = extractBlockedClusters(map);

  for (const cluster of clusters) {
    const bw = cluster.maxX - cluster.minX + 1;
    const bh = cluster.maxY - cluster.minY + 1;
    const size = cluster.tiles.length;

    if (size === 1) {
      const [tx, ty] = cluster.tiles[0];
      const pool = compactPool.length > 0 ? compactPool : rawActors;
      const pick = pool[hashCoord(map.id, tx, ty, 1) % pool.length];
      addProp(pick, tx, ty);
      continue;
    }

    if (size <= 12 && bw <= 5 && bh <= 5) {
      // Compact cluster: pick bottom-middle tile so upward-anchored trees/houses cover the cluster naturally
      const bottomTiles = cluster.tiles
        .filter(([, ty]) => ty >= cluster.maxY - 1)
        .sort((a, b) => a[0] - b[0]);
      const midTile = bottomTiles[Math.floor(bottomTiles.length / 2)] || cluster.tiles[0];
      const [ax, ay] = midTile;

      const useLarge = size >= 4 && largePool.length > 0 && !hasTooClose(ax, ay, 3.2, true);
      const pool = useLarge ? largePool : compactPool.length > 0 ? compactPool : rawActors;
      const pick = pool[hashCoord(map.id, ax, ay, 2) % pool.length];
      addProp(pick, ax, ay);

      // Add a small secondary accent prop if cluster is wide enough (e.g., 4x2 fence/shrub + tree)
      if (size >= 5 && detailPool.length > 0) {
        const altTile = cluster.tiles.find(([tx, ty]) => Math.hypot(tx - ax, ty - ay) >= 2.2);
        if (altTile && !hasTooClose(altTile[0], altTile[1], 1.8)) {
          const detailPick = detailPool[hashCoord(map.id, altTile[0], altTile[1], 3) % detailPool.length];
          addProp(detailPick, altTile[0], altTile[1]);
        }
      }
      continue;
    }

    // Large cluster (village block, forest border, canyon cliff, camp perimeter):
    // 1) Place architectural structures / dragon bones / tents inside multi-tile interior spots
    if (largePool.length > 0) {
      const interiorCandidates = cluster.tiles.filter(
        ([tx, ty]) =>
          tx > cluster.minX &&
          tx < cluster.maxX &&
          ty > cluster.minY &&
          ty < cluster.maxY &&
          (tx + ty) % 2 === 0
      );
      for (const [tx, ty] of interiorCandidates) {
        if (hasTooClose(tx, ty, 4.2)) continue;
        if (hashCoord(map.id, tx, ty, 4) % 3 !== 0) continue;
        const pick = largePool[hashCoord(map.id, tx, ty, 5) % largePool.length];
        addProp(pick, tx, ty);
      }
    }

    // 2) Frame edges adjacent to walkable terrain with trees, rocks, lanterns, banners, and crates
    const edgeTiles = cluster.tiles.filter(([tx, ty]) => isAdjacentToWalkable(map, tx, ty));
    for (const [tx, ty] of edgeTiles) {
      if (hasTooClose(tx, ty, 2.35)) continue;
      if (hashCoord(map.id, tx, ty, 6) % 5 === 0) continue; // Keep natural gaps so walls don't look uniform
      const pool = compactPool.length > 0 ? compactPool : rawActors;
      const pick = pool[hashCoord(map.id, tx, ty, 7) % pool.length];
      addProp(pick, tx, ty);
    }
  }

  // Place a signpost (actor 32) near the primary portal if this map uses signposts
  if (map.actors.includes(32)) {
    const signDims = getActorDimensions(atlas, 32);
    if (signDims.w > 0) {
      const refPortal = map.portals?.[0];
      const refX = refPortal ? refPortal[2] : Math.floor(map.w / 2);
      const refY = refPortal ? refPortal[3] : Math.floor(map.h / 2);
      // Prefer an unoccupied blocked tile near the portal, or just skip if everything is far/crowded
      let bestTile: [number, number] | null = null;
      let bestD = Infinity;
      for (let y = 0; y < map.h; y++) {
        for (let x = 0; x < map.w; x++) {
          if (map.walk[y]?.[x] !== 0) continue;
          const d = Math.hypot(x - refX, y - refY);
          if (d >= 1.5 && d <= 8 && d < bestD && !hasTooClose(x, y, 1.4)) {
            bestD = d;
            bestTile = [x, y];
          }
        }
      }
      if (bestTile) {
        addProp(32, bestTile[0], bestTile[1]);
      }
    }
  }

  placed.sort((a, b) => a.y - b.y || a.x - b.x);
  mapPropsCache.set(map, placed);
  return placed;
}
