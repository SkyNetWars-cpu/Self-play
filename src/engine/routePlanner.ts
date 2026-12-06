import { MapData } from '../types/game';

export type RouteTargetKind =
  | 'DANGER' | 'BOSS' | 'QUEST_NPC' | 'QUEST_ITEM' | 'ENEMY'
  | 'PORTAL' | 'RESOURCE' | 'LOOT' | 'MERCHANT' | 'EXPLORE' | 'FOLLOW';

export interface RouteTarget {
  id: string;
  kind: RouteTargetKind;
  x: number;
  y: number;
  priority?: number;
  urgency?: number;
}

export interface PlannedRoute extends RouteTarget {
  path: [number, number][];
  distance: number;
  score: number;
}

// Shared task priorities. Urgent threats and mandatory progression outrank
// optional collection; travel and exploration are deliberately low priority.
export const ROUTE_PRIORITY: Record<RouteTargetKind, number> = {
  DANGER: 120,
  BOSS: 108,
  QUEST_NPC: 100,
  QUEST_ITEM: 96,
  ENEMY: 82,
  PORTAL: 68,
  RESOURCE: 52,
  LOOT: 46,
  MERCHANT: 38,
  EXPLORE: 22,
  FOLLOW: 12,
};

export function buildRouteNetwork(
  map: MapData,
  startX: number,
  startY: number,
  targets: RouteTarget[],
): PlannedRoute[] {
  if (!map || map.w <= 0 || map.h <= 0 || targets.length === 0) return [];
  const sx = Math.max(0, Math.min(map.w - 1, Math.round(startX)));
  const sy = Math.max(0, Math.min(map.h - 1, Math.round(startY)));
  const total = map.w * map.h;
  const start = sy * map.w + sx;
  const previous = new Int32Array(total).fill(-1);
  const distance = new Int32Array(total).fill(-1);
  const queue = new Int32Array(total);
  let head = 0, tail = 0;
  if (map.walk[sy]?.[sx] !== 1) return [];
  queue[tail++] = start;
  distance[start] = 0;
  const dirs: [number, number][] = [[0,-1],[0,1],[-1,0],[1,0]];

  // One breadth-first traversal creates a reusable shortest-path tree for
  // every requested target on this map, rather than running A* per target.
  while (head < tail) {
    const key = queue[head++];
    const x = key % map.w, y = Math.floor(key / map.w);
    for (const [dx,dy] of dirs) {
      const nx=x+dx, ny=y+dy;
      if(nx<0 || ny<0 || nx>=map.w || ny>=map.h || map.walk[ny]?.[nx]!==1) continue;
      const next=ny*map.w+nx;
      if(distance[next] !== -1) continue;
      distance[next]=distance[key]+1;
      previous[next]=key;
      queue[tail++]=next;
    }
  }

  const routes: PlannedRoute[] = [];
  for (const target of targets) {
    const tx=Math.max(0,Math.min(map.w-1,Math.round(target.x)));
    const ty=Math.max(0,Math.min(map.h-1,Math.round(target.y)));
    let end=ty*map.w+tx;
    if(distance[end] < 0) {
      // Resolve blocked target coordinates to the nearest reachable tile.
      let best=-1, bestD=Infinity;
      for(let y=0;y<map.h;y++) for(let x=0;x<map.w;x++) {
        const k=y*map.w+x;
        if(distance[k] < 0) continue;
        const d=(x-tx)*(x-tx)+(y-ty)*(y-ty);
        if(d<bestD){bestD=d;best=k;}
      }
      end=best;
    }
    if(end < 0 || distance[end] < 0) continue;
    const path:[number,number][]=[];
    let cursor=end;
    while(cursor!==start && cursor>=0 && path.length<total) {
      path.push([cursor%map.w,Math.floor(cursor/map.w)]);
      cursor=previous[cursor];
    }
    if(cursor!==start) continue;
    path.reverse();
    const steps=distance[end];
    const priority=target.priority ?? ROUTE_PRIORITY[target.kind];
    const urgency=target.urgency ?? 0;
    routes.push({...target,path,distance:steps,score:priority+urgency-steps*0.72});
  }
  return routes.sort((a,b)=>b.score-a.score || a.distance-b.distance);
}

export function bestPriorityRoute(
  map: MapData,
  startX: number,
  startY: number,
  targets: RouteTarget[],
): PlannedRoute | null {
  return buildRouteNetwork(map,startX,startY,targets)[0] || null;
}
