import {
  AdaptiveTactic,
  BotDecisionState,
  EnemyEntity,
  GameDatabase,
  MapData,
  PortalPoint,
  SimulationState,
  VirtualKey,
} from '../types/game';
import { computeReachableMask, findPathAStarFull, isWalkable } from './pathfinding';
import { buildRouteNetwork, PlannedRoute, RouteTarget } from './routePlanner';
import {
  buyRecommendedSupplies,
  completeCurrentQuest,
  countPotions,
  dirFromDelta,
  equipBestFromInventory,
  pushLog,
  upgradeAdaptiveSkill,
} from './rpgEngine';
import {
  ALLY_ATTACK_INTERVAL,
  CombatProfile,
  DestinationPlan,
  enemyHitDamage,
  enemyRisk,
  planDestination,
  profileOf,
} from './aiPlanner';

export interface HumanBotMemory {
  lastMapId: number;
  humanPauseTimer: number;
  lastState: BotDecisionState;
  lastTargetUid: string;
  cachedGoalTag: string;
  cachedGoalPos: [number, number];
  cachedPath: [number, number][];
  repathTimer: number;
  exploreGoal: [number, number] | null;
  lastShopVisitSec: number;
  lastGearCheckSec: number;
  portalLockTimer: number;
  questWaitTimer: number;
  kiteUntil: number;
  escapeTimer: number;
  dodgeCooldownTimer: number;
  escapeKey: VirtualKey;
  progressOrigin: [number, number];
  moveIntentTime: number;
  lastMoveKey: VirtualKey;
  lastGoalTag: string;
  reversalCount: number;
  reversalWindowTimer: number;
  unreachableUntil: Map<string, number>;
  progressGoalTag: string;
  progressBestDistance: number;
  noProgressTimer: number;
  anchorPos: [number, number];
  anchorTimer: number;
  lastPortalAttemptDst: number;
  portalFailCount: number;
  committedObjectiveTag: string;
  /** hero.deaths seen last tick, to notice a death and remember where it happened */
  lastDeaths?: number;
  /** mapId -> game time until which the bot keeps away from that map */
  avoidMapUntil?: Record<string, number>;
  /** resting until HP recovers before the next pull */
  resting?: boolean;
  /** last destination decision, shown in the bot's thoughts */
  lastPlanReason?: string;
}

export function createBotMemory(): HumanBotMemory {
  return {
    lastMapId: -1,
    humanPauseTimer: 0,
    lastState: 'IDLE_THINK',
    lastTargetUid: '',
    cachedGoalTag: '',
    cachedGoalPos: [0, 0],
    cachedPath: [],
    repathTimer: 0,
    exploreGoal: null,
    lastShopVisitSec: -99,
    lastGearCheckSec: -99,
    portalLockTimer: 0,
    questWaitTimer: 0,
    kiteUntil: 0,
    escapeTimer: 0,
    dodgeCooldownTimer: 0,
    escapeKey: 'NONE',
    progressOrigin: [0, 0],
    moveIntentTime: 0,
    lastMoveKey: 'NONE',
    lastGoalTag: '',
    reversalCount: 0,
    reversalWindowTimer: 0,
    unreachableUntil: new Map<string, number>(),
    progressGoalTag: '',
    progressBestDistance: Infinity,
    noProgressTimer: 0,
    anchorPos: [0, 0],
    anchorTimer: 0,
    lastPortalAttemptDst: -1,
    portalFailCount: 0,
    committedObjectiveTag: '',
    lastDeaths: 0,
    avoidMapUntil: {},
    resting: false,
    lastPlanReason: '',
  };
}

export function isMoveKey(k: VirtualKey): boolean {
  return k === 'UP' || k === 'DOWN' || k === 'LEFT' || k === 'RIGHT';
}

function isOppositeMoveKey(a: VirtualKey, b: VirtualKey): boolean {
  return (
    (a === 'LEFT' && b === 'RIGHT') ||
    (a === 'RIGHT' && b === 'LEFT') ||
    (a === 'UP' && b === 'DOWN') ||
    (a === 'DOWN' && b === 'UP')
  );
}

/**
 * Corner-aware steering toward a single walkable waypoint tile (tx, ty).
 * Avoids hitting tile-boundary wall edges when slightly off-center on a corridor.
 */
function steerTowardTile(map: MapData, hx: number, hy: number, tx: number, ty: number): VirtualKey | null {
  const dx = tx - hx;
  const dy = ty - hy;
  if (Math.abs(dx) < 0.08 && Math.abs(dy) < 0.08) return null;

  const dirX = Math.sign(dx);
  const dirY = Math.sign(dy);
  const xBlockedAhead = Math.abs(dx) >= 0.14 && !isWalkable(map, hx + dirX * 0.52, hy);
  const yBlockedAhead = Math.abs(dy) >= 0.14 && !isWalkable(map, hx, hy + dirY * 0.52);

  if (xBlockedAhead && !yBlockedAhead && Math.abs(dy) >= 0.08) {
    return dy > 0 ? 'DOWN' : 'UP';
  }
  if (yBlockedAhead && !xBlockedAhead && Math.abs(dx) >= 0.08) {
    return dx > 0 ? 'RIGHT' : 'LEFT';
  }

  if (Math.abs(dx) >= 0.14 && Math.abs(dy) >= 0.14) {
    const canX = isWalkable(map, hx + dirX * 0.24, hy);
    const canY = isWalkable(map, hx, hy + dirY * 0.24);
    if (canX && !canY) return dx > 0 ? 'RIGHT' : 'LEFT';
    if (canY && !canX) return dy > 0 ? 'DOWN' : 'UP';
  }

  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? 'RIGHT' : 'LEFT';
  }
  return dy >= 0 ? 'DOWN' : 'UP';
}

/**
 * O(1) substep path follower run every 35 ms physics tick while moving.
 * Eliminates corner overshoots caused by holding a single key across 140 ms planner intervals.
 */
export function stepCachedPathSteering(
  state: SimulationState,
  map: MapData,
  mem: HumanBotMemory,
  currentKey: VirtualKey
): { key: VirtualKey; shouldReplan: boolean } {
  if (!isMoveKey(currentKey) || mem.escapeTimer > 0) {
    return { key: currentKey, shouldReplan: false };
  }

  const { hero } = state;

  // Trigger an immediate planner tick if we entered action range of our cached target
  if (mem.cachedGoalTag) {
    const distToGoal = Math.hypot(mem.cachedGoalPos[0] - hero.x, mem.cachedGoalPos[1] - hero.y);
    if (
      (mem.cachedGoalTag.startsWith('enemy:') && distToGoal <= 1.52) ||
      ((mem.cachedGoalTag.startsWith('res:') ||
        mem.cachedGoalTag.startsWith('drop:') ||
        mem.cachedGoalTag.startsWith('npc:')) &&
        distToGoal <= 1.42) ||
      (mem.cachedGoalTag.startsWith('portal:') && distToGoal <= 1.42)
    ) {
      return { key: 'NONE', shouldReplan: true };
    }
  }

  const path = mem.cachedPath;
  if (!path || path.length === 0) {
    return { key: currentKey, shouldReplan: true };
  }

  while (path.length > 0 && Math.hypot(path[0][0] - hero.x, path[0][1] - hero.y) < 0.22) {
    path.shift();
  }

  if (path.length === 0) {
    return { key: 'NONE', shouldReplan: true };
  }

  const [tx, ty] = path[0];
  const steered = steerTowardTile(map, hero.x, hero.y, tx, ty);
  return { key: steered || currentKey, shouldReplan: false };
}

function pickClearEscapeKey(map: MapData, x: number, y: number): VirtualKey {
  const candidates: { key: VirtualKey; dx: number; dy: number }[] = [
    { key: 'UP', dx: 0, dy: -1 },
    { key: 'DOWN', dx: 0, dy: 1 },
    { key: 'LEFT', dx: -1, dy: 0 },
    { key: 'RIGHT', dx: 1, dy: 0 },
  ];
  let bestKey: VirtualKey = 'NONE';
  let bestScore = -1;
  for (const c of candidates) {
    if (!isWalkable(map, x + c.dx * 0.45, y + c.dy * 0.45)) continue;
    let clearance = 0;
    for (let step = 1; step <= 3; step++) {
      if (isWalkable(map, Math.round(x) + c.dx * step, Math.round(y) + c.dy * step)) {
        clearance++;
      } else {
        break;
      }
    }
    if (clearance > bestScore) {
      bestScore = clearance;
      bestKey = c.key;
    }
  }
  return bestKey;
}

function findNearestUnexploredCell(
  state: SimulationState,
  map: MapData,
  mem: HumanBotMemory
): [number, number] | null {
  const explored = new Set(state.exploredCells[map.id] || []);
  const hx = Math.round(state.hero.x);
  const hy = Math.round(state.hero.y);
  const reachable = computeReachableMask(map, state.hero.x, state.hero.y);
  let best: [number, number] | null = null;
  let bestDist = Infinity;
  for (let y = 1; y < map.h - 1; y++) {
    for (let x = 1; x < map.w - 1; x++) {
      if (reachable[y * map.w + x] !== 1 || explored.has(`${x},${y}`)) continue;
      const tag = `explore:${x},${y}`;
      if ((mem.unreachableUntil.get(tag) || 0) > state.elapsedSec) continue;
      const dist = Math.hypot(x - hx, y - hy);
      if (dist > 1.35 && dist < bestDist) {
        bestDist = dist;
        best = [x, y];
      }
    }
  }
  if (!best) {
    let farthest = 4.5;
    for (let y = 1; y < map.h - 1; y++) {
      for (let x = 1; x < map.w - 1; x++) {
        if (reachable[y * map.w + x] !== 1) continue;
        const dist = Math.hypot(x - hx, y - hy);
        if (dist > farthest) {
          farthest = dist;
          best = [x, y];
        }
      }
    }
  }
  return best;
}

function findWalkableRetreatTile(
  map: MapData,
  hx: number,
  hy: number,
  threats: EnemyEntity[]
): [number, number] | null {
  const cx = Math.round(hx);
  const cy = Math.round(hy);
  const nearbyThreats = threats.filter(
    (enemy) => enemy.hp > 0 && Math.hypot(enemy.x - hx, enemy.y - hy) <= 5.5
  );
  if (nearbyThreats.length === 0) return null;

  let best: [number, number] | null = null;
  let bestScore = -Infinity;

  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      if (dx === 0 && dy === 0) continue;
      const nx = cx + dx;
      const ny = cy + dy;
      const travelDistance = Math.hypot(nx - hx, ny - hy);
      if (travelDistance < 1.15 || travelDistance > 2.85) continue;
      if (!isWalkable(map, nx, ny)) continue;

      const route = findPathAStarFull(map, hx, hy, nx, ny, 100);
      if (!route.reached || route.path.length === 0) continue;

      const distances = nearbyThreats.map((enemy) => Math.hypot(nx - enemy.x, ny - enemy.y));
      const nearestAfterDodge = Math.min(...distances);
      const currentNearest = Math.min(
        ...nearbyThreats.map((enemy) => Math.hypot(hx - enemy.x, hy - enemy.y))
      );

      let weightedSafety = 0;
      for (let i = 0; i < nearbyThreats.length; i++) {
        const enemy = nearbyThreats[i];
        const urgency = enemy.attackCooldown <= 0.9 ? 1.8 : 1.0;
        weightedSafety += Math.min(5, distances[i]) * urgency;
      }

      const improvesNearestThreat = nearestAfterDodge - currentNearest;
      const routeCost = route.path.length * 0.09;
      const score =
        weightedSafety +
        nearestAfterDodge * 1.4 +
        improvesNearestThreat * 1.2 -
        routeCost -
        travelDistance * 0.12;

      if (score > bestScore) {
        bestScore = score;
        best = [nx, ny];
      }
    }
  }

  return best;
}

function selectAdaptiveTactic(
  state: SimulationState,
  db: GameDatabase,
  nearbyCount: number,
  hasBossNearby: boolean
): { tactic: AdaptiveTactic; reason: string } {
  const { hero } = state;
  const hpRatio = hero.hp / Math.max(1, hero.maxHp);
  const hpPots = countPotions(hero, db, 'HP');
  const heavyDps = state.recentDamageTaken > hero.maxHp * 0.28;

  if (
    hpRatio < 0.48 ||
    (hasBossNearby && hpRatio < 0.72) ||
    (nearbyCount >= 3 && hpRatio < 0.65) ||
    heavyDps ||
    hpPots <= 1
  ) {
    const reason =
      hpPots <= 1
        ? 'Мало зелий — экономлю здоровье'
        : hasBossNearby
        ? 'Бой с боссом — осторожное маневрирование'
        : heavyDps
        ? 'Высокий входящий урон — отхожу и контролирую врагов'
        : 'Низкий запас здоровья — играю осторожно';
    return { tactic: 'CAUTIOUS', reason };
  }

  if (state.questTurnInReady || !state.questAccepted) {
    return {
      tactic: 'QUEST_HUNTER',
      reason: state.questTurnInReady ? 'Задание готово — возвращаюсь сдать отчёт' : 'Приоритет сюжетного задания',
    };
  }

  if (hpRatio > 0.76 && (hero.titanPowerTimer > 0 || nearbyCount >= 1) && !hasBossNearby) {
    return {
      tactic: 'BERSERK',
      reason: 'Полное здоровье и преимущество — давлю атаками и навыками',
    };
  }

  const uncollectedResources = state.resources.some((r) => !r.collected);
  if (nearbyCount === 0 && (state.drops.length > 0 || uncollectedResources)) {
    return {
      tactic: 'QUEST_HUNTER',
      reason: 'Путь свободен — собираю ресурсы, сундуки и добычу',
    };
  }

  return {
    tactic: 'BALANCED',
    reason: 'Умеренный темп: зачистка локации и выполнение квестов',
  };
}

function chooseBestSkillForCombat(
  state: SimulationState,
  db: GameDatabase,
  tactic: AdaptiveTactic,
  nearbyCount: number,
  nearestDist: number,
  hasBossNearby: boolean
): VirtualKey | null {
  const { hero } = state;

  if (
    (hero.skillLevels[13] || 0) > 0 &&
    (hero.regenerationTimer || 0) <= 0 &&
    hero.skillCooldowns[13] <= 0 &&
    hero.mp >= (db.skills[13]?.mpCost || 38) &&
    hero.hp <= hero.maxHp * 0.72
  ) return 'SKILL_R';

  if (
    (hero.skillLevels[15] || 0) > 0 &&
    hero.skillCooldowns[15] <= 0 &&
    hero.mp >= (db.skills[15]?.mpCost || 32) &&
    nearestDist >= 1.7 &&
    nearestDist <= 4.8
  ) return 'SKILL_G';

  if (
    (hero.skillLevels[14] || 0) > 0 &&
    hero.skillCooldowns[14] <= 0 &&
    hero.mp >= (db.skills[14]?.mpCost || 28) &&
    nearestDist >= 2.2 &&
    nearestDist <= 6.0
  ) return 'SKILL_F';

  if (
    !hero.lightningShieldOn &&
    (hero.skillLevels[4] || 0) > 0 &&
    hero.skillCooldowns[4] <= 0 &&
    hero.mp > hero.maxMp * 0.55 &&
    (nearbyCount >= 2 || hasBossNearby)
  ) {
    return 'SKILL_Q';
  }

  if (
    hero.titanPowerTimer <= 0 &&
    (hero.skillLevels[1] || 0) > 0 &&
    hero.skillCooldowns[1] <= 0 &&
    hero.mp >= (db.skills[1]?.mpCost || 35) &&
    (hasBossNearby || nearbyCount >= 2 || tactic === 'BERSERK')
  ) {
    return 'SKILL_3';
  }

  if (
    (hero.skillLevels[5] || 0) > 0 &&
    hero.skillCooldowns[5] <= 0 &&
    hero.mp >= (db.skills[5]?.mpCost || 50) &&
    (hasBossNearby || nearbyCount >= 3)
  ) {
    return 'SKILL_E';
  }

  if (
    (hero.skillLevels[2] || 0) > 0 &&
    hero.skillCooldowns[2] <= 0 &&
    hero.mp >= (db.skills[2]?.mpCost || 25) &&
    nearestDist <= 2.4 &&
    (tactic === 'CAUTIOUS' || nearbyCount >= 2 || hasBossNearby)
  ) {
    return 'SKILL_7';
  }

  if (
    (hero.skillLevels[0] || 0) > 0 &&
    hero.skillCooldowns[0] <= 0 &&
    hero.mp >= (db.skills[0]?.mpCost || 20) &&
    nearestDist <= 2.6 &&
    (nearbyCount >= 2 || hasBossNearby || tactic === 'BERSERK')
  ) {
    return 'SKILL_1';
  }

  if (
    (hero.skillLevels[3] || 0) > 0 &&
    hero.skillCooldowns[3] <= 0 &&
    hero.mp >= (db.skills[3]?.mpCost || 22) &&
    nearestDist >= 1.6 &&
    nearestDist <= 4.8
  ) {
    return 'SKILL_9';
  }

  return null;
}

export function computeHumanBotAction(
  state: SimulationState,
  maps: MapData[],
  db: GameDatabase,
  mem: HumanBotMemory,
  dt: number
): VirtualKey {
  const map = maps[state.currentMapId];
  if (!map || state.phase !== 'PLAYING') return 'NONE';

  const { hero } = state;

  // Remember where the hero died and keep away from that map for a while.
  if (mem.lastDeaths === undefined) mem.lastDeaths = hero.deaths;
  if (!mem.avoidMapUntil) mem.avoidMapUntil = {};
  if (hero.deaths > mem.lastDeaths) {
    if (mem.lastMapId > 0 && mem.lastMapId !== state.currentMapId) {
      const prev = mem.avoidMapUntil[mem.lastMapId] ?? 0;
      // Each repeated death on the same map doubles the stay-away time (up to 40 min of game time).
      const span = prev > state.elapsedSec ? Math.min(2400, (prev - state.elapsedSec) * 2 + 300) : 300;
      mem.avoidMapUntil[mem.lastMapId] = state.elapsedSec + span;
      pushLog(state, 'BOT', `Погиб в этой локации — обхожу её стороной, пока не стану сильнее`);
    }
    mem.lastDeaths = hero.deaths;
    mem.resting = false;
  }

  if (mem.lastMapId !== state.currentMapId) {
    mem.lastMapId = state.currentMapId;
    mem.portalLockTimer = 1.6;
    mem.cachedGoalTag = '';
    mem.cachedPath = [];
    mem.exploreGoal = null;
    mem.kiteUntil = 0;
    mem.escapeTimer = 0;
    mem.moveIntentTime = 0;
    mem.reversalCount = 0;
    mem.lastMoveKey = 'NONE';
    mem.progressOrigin = [hero.x, hero.y];
    mem.progressGoalTag = '';
    mem.progressBestDistance = Infinity;
    mem.noProgressTimer = 0;
    mem.anchorPos = [hero.x, hero.y];
    mem.anchorTimer = 0;
    mem.lastPortalAttemptDst = -1;
    mem.portalFailCount = 0;
    mem.committedObjectiveTag = '';
    mem.unreachableUntil.clear();
  }

  mem.humanPauseTimer = Math.max(0, mem.humanPauseTimer - dt);
  mem.repathTimer = Math.max(0, mem.repathTimer - dt);
  mem.portalLockTimer = Math.max(0, mem.portalLockTimer - dt);
  mem.escapeTimer = Math.max(0, mem.escapeTimer - dt);
  mem.dodgeCooldownTimer = Math.max(0, (mem.dodgeCooldownTimer || 0) - dt);
  mem.reversalWindowTimer = Math.max(0, mem.reversalWindowTimer - dt);
  if (mem.reversalWindowTimer <= 0) {
    mem.reversalCount = 0;
  }

  if (mem.humanPauseTimer > 0) {
    mem.moveIntentTime = 0;
    mem.progressOrigin = [hero.x, hero.y];
    state.botIntent.lastKey = 'NONE';
    return 'NONE';
  }

  if (mem.escapeTimer > 0 && isMoveKey(mem.escapeKey)) {
    state.botIntent.lastKey = mem.escapeKey;
    return mem.escapeKey;
  }

  const isBlacklisted = (tag: string): boolean => {
    const until = mem.unreachableUntil.get(tag);
    return until !== undefined && until > state.elapsedSec;
  };

  const blacklistTag = (tag: string, duration = 12): void => {
    // Keep blacklist short on active combat targets so the hero never skips enemies on the map.
    const actualDuration = tag.startsWith('enemy:') ? Math.min(duration, 3.0) : duration;
    mem.unreachableUntil.set(tag, state.elapsedSec + actualDuration);
    if (mem.cachedGoalTag === tag) {
      mem.cachedGoalTag = '';
      mem.cachedPath = [];
    }
  };

  // Single-pass shortest-path network for all entities on the current map.
  const activeQuest = db.quests[state.activeQuestIdx];
  const onQuestMap = activeQuest ? activeQuest.targetMap === state.currentMapId : false;
  const needQuestItems = onQuestMap && state.questItemsFound < state.questItemsNeeded;

  const networkTargets: RouteTarget[] = [];
  for (const e of state.enemies) {
    if (e.hp <= 0) continue;
    networkTargets.push({
      id: `enemy:${e.uid}`,
      kind: e.isBoss ? 'BOSS' : 'ENEMY',
      x: e.x,
      y: e.y,
      urgency: (e.uid === mem.lastTargetUid ? 8 : 0) + (e.aggro ? 6 : 0),
    });
  }
  for (const r of state.resources) {
    if (r.collected) continue;
    networkTargets.push({
      id: `res:${r.uid}`,
      kind: r.kind === 'RELIC' && onQuestMap ? 'QUEST_ITEM' : 'RESOURCE',
      x: r.x,
      y: r.y,
    });
  }
  for (const d of state.drops) {
    networkTargets.push({
      id: `drop:${d.uid}`,
      kind: 'LOOT',
      x: d.x,
      y: d.y,
      urgency: d.isChest ? 6 : 0,
    });
  }
  for (const n of state.npcs) {
    networkTargets.push({
      id: `npc:${n.uid}`,
      kind: n.role === 'MERCHANT' ? 'MERCHANT' : 'QUEST_NPC',
      x: n.x,
      y: n.y,
    });
  }
  for (const p of state.portals) {
    networkTargets.push({
      id: `portal:${p.dstMap}`,
      kind: 'PORTAL',
      x: p.x,
      y: p.y,
    });
  }

  const allRoutes = buildRouteNetwork(map, hero.x, hero.y, networkTargets);
  const routeById = new Map<string, PlannedRoute>();
  for (const r of allRoutes) {
    routeById.set(r.id, r);
  }

  const followRoute = (
    goalTag: string,
    gx: number,
    gy: number,
    precomputed?: PlannedRoute
  ): { key: VirtualKey; path: [number, number][] } | null => {
    if (isBlacklisted(goalTag)) return null;

    const goalChanged = mem.cachedGoalTag !== goalTag;
    const targetDrifted = Math.hypot(gx - mem.cachedGoalPos[0], gy - mem.cachedGoalPos[1]) >= 1.4;
    const isDynamicTarget =
      goalTag.startsWith('enemy:') || goalTag.startsWith('dodge:') || goalTag === 'kite';

    if (goalChanged || mem.cachedPath.length === 0 || targetDrifted || (isDynamicTarget && mem.repathTimer <= 0)) {
      const route =
        precomputed ||
        routeById.get(goalTag) ||
        buildRouteNetwork(map, hero.x, hero.y, [
          {
            id: goalTag,
            kind: goalTag === 'kite' || goalTag.startsWith('dodge:') ? 'DANGER' : 'EXPLORE',
            x: gx,
            y: gy,
            urgency: goalTag === 'kite' || goalTag.startsWith('dodge:') ? 24 : 0,
          },
        ])[0];

      if (!route) {
        blacklistTag(goalTag, 10);
        return null;
      }
      mem.cachedGoalTag = goalTag;
      mem.cachedGoalPos = [gx, gy];
      mem.cachedPath = [...route.path];
      mem.repathTimer = isDynamicTarget ? 0.36 : 1.5;
    }

    const path = mem.cachedPath;
    while (path.length > 0 && Math.hypot(path[0][0] - hero.x, path[0][1] - hero.y) < 0.22) {
      path.shift();
    }

    if (path.length === 0) {
      const key = steerTowardTile(map, hero.x, hero.y, gx, gy);
      return key ? { key, path: [[gx, gy]] } : null;
    }

    const [tx, ty] = path[0];
    const key = steerTowardTile(map, hero.x, hero.y, tx, ty);
    if (!key) return null;
    return { key, path };
  };

  const commitAction = (
    botState: BotDecisionState,
    thought: string,
    targetLabel: string,
    key: VirtualKey,
    path: [number, number][] = [],
    goalTag = mem.cachedGoalTag
  ): VirtualKey => {
    let finalKey = key;

    if (isMoveKey(finalKey)) {
      if (path.length > 0 && goalTag) {
        // Measure progress along the BFS path (never Euclidean distance, which increases when walking around walls!)
        const pathHeadDist = Math.hypot(path[0][0] - hero.x, path[0][1] - hero.y);
        const targetDistance = Math.max(0, path.length - 1) + pathHeadDist;
        if (mem.progressGoalTag !== goalTag) {
          mem.progressGoalTag = goalTag;
          mem.progressBestDistance = targetDistance;
          mem.noProgressTimer = 0;
        } else if (targetDistance < mem.progressBestDistance - 0.1) {
          mem.progressBestDistance = targetDistance;
          mem.noProgressTimer = 0;
        } else {
          mem.noProgressTimer += dt;
        }

        if (mem.noProgressTimer >= 2.2) {
          blacklistTag(goalTag, 8);
          if (mem.committedObjectiveTag === goalTag) mem.committedObjectiveTag = '';
          mem.progressGoalTag = '';
          mem.progressBestDistance = Infinity;
          mem.noProgressTimer = 0;
          mem.exploreGoal = null;
          mem.moveIntentTime = 0;
          mem.progressOrigin = [hero.x, hero.y];
          mem.reversalCount = 0;
          const escape = pickClearEscapeKey(map, hero.x, hero.y);
          if (escape !== 'NONE') {
            mem.escapeTimer = 0.22;
            mem.escapeKey = escape;
            finalKey = escape;
          } else {
            finalKey = 'NONE';
          }
        }
      } else {
        mem.progressGoalTag = '';
        mem.progressBestDistance = Infinity;
        mem.noProgressTimer = 0;
      }

      if (goalTag === mem.lastGoalTag && isOppositeMoveKey(finalKey, mem.lastMoveKey) && mem.reversalWindowTimer > 0) {
        mem.reversalCount += 1;
      } else if (!isOppositeMoveKey(finalKey, mem.lastMoveKey)) {
        mem.reversalCount = Math.max(0, mem.reversalCount - 1);
      }
      mem.lastMoveKey = finalKey;
      mem.lastGoalTag = goalTag;
      mem.reversalWindowTimer = 0.85;
      mem.moveIntentTime += dt;

      if (mem.moveIntentTime >= 0.85 || mem.reversalCount >= 5) {
        const moved = Math.hypot(hero.x - mem.progressOrigin[0], hero.y - mem.progressOrigin[1]);
        if (moved < 0.18 || mem.reversalCount >= 5) {
          if (goalTag) blacklistTag(goalTag, 8);
          if (mem.committedObjectiveTag === goalTag) mem.committedObjectiveTag = '';
          mem.exploreGoal = null;
          mem.kiteUntil = 0;
          mem.moveIntentTime = 0;
          mem.reversalCount = 0;
          mem.progressOrigin = [hero.x, hero.y];
          const esc = pickClearEscapeKey(map, hero.x, hero.y);
          if (esc !== 'NONE') {
            mem.escapeTimer = 0.22;
            mem.escapeKey = esc;
            finalKey = esc;
          } else {
            finalKey = 'NONE';
          }
        } else {
          mem.moveIntentTime = 0;
          mem.progressOrigin = [hero.x, hero.y];
        }
      }

      // Global anti-oscillation watchdog: catches ping-ponging across alternating goal tags
      const anchorDist = Math.hypot(hero.x - mem.anchorPos[0], hero.y - mem.anchorPos[1]);
      if (anchorDist < 1.65) {
        mem.anchorTimer += dt;
      } else {
        mem.anchorPos = [hero.x, hero.y];
        mem.anchorTimer = 0;
      }

      if (mem.anchorTimer >= 2.6) {
        if (goalTag) blacklistTag(goalTag, 6);
        if (mem.lastGoalTag && mem.lastGoalTag !== goalTag) blacklistTag(mem.lastGoalTag, 6);
        mem.cachedGoalTag = '';
        mem.cachedPath = [];
        mem.committedObjectiveTag = '';
        mem.exploreGoal = null;
        mem.anchorTimer = 0;
        mem.anchorPos = [hero.x, hero.y];
        mem.progressGoalTag = '';
        mem.progressBestDistance = Infinity;
        mem.noProgressTimer = 0;
        mem.moveIntentTime = 0;
        mem.reversalCount = 0;
        const esc = pickClearEscapeKey(map, hero.x, hero.y);
        if (esc !== 'NONE') {
          mem.escapeTimer = 0.28;
          mem.escapeKey = esc;
          finalKey = esc;
        }
      }
    } else {
      mem.moveIntentTime = 0;
      mem.reversalCount = 0;
      mem.progressOrigin = [hero.x, hero.y];
      mem.progressGoalTag = '';
      mem.progressBestDistance = Infinity;
      mem.noProgressTimer = 0;
      if (finalKey !== 'NONE') {
        mem.anchorPos = [hero.x, hero.y];
        mem.anchorTimer = 0;
      }
    }

    if (
      goalTag &&
      (goalTag.startsWith('res:') ||
        goalTag.startsWith('drop:') ||
        goalTag.startsWith('npc:') ||
        goalTag.startsWith('enemy:') ||
        goalTag.startsWith('portal:'))
    ) {
      mem.committedObjectiveTag = goalTag;
    }

    mem.lastState = botState;
    state.botIntent.state = botState;
    state.botIntent.thought = thought;
    state.botIntent.targetLabel = targetLabel;
    state.botIntent.lastKey = finalKey;
    state.botIntent.pathPreview = path.slice(0, 12);
    return finalKey;
  };

  // Use true shortest-path reachability from buildRouteNetwork for enemies!
  // Party context: the companion fights alongside when it is on this map.
  const ally = state.companion?.hero;
  const allyHere = Boolean(ally && ally.hp > 0 && state.companion.lastMapId === state.currentMapId);
  const heroProfile: CombatProfile = profileOf(hero);
  const partnerProfile: CombatProfile | null = allyHere && ally ? profileOf(ally, ALLY_ATTACK_INTERVAL) : null;
  const hpPotions = countPotions(hero, db, 'HP');
  const potionHeal = hero.maxHp * 0.4; // usePotion always restores at least 40% max HP

  const allLivingEnemies = state.enemies.filter((e) => e.hp > 0);
  // An enemy is "unwinnable" if killing it would cost more HP than the hero has plus what
  // potions can restore. Such enemies (usually bosses of later maps) are never pulled.
  const winBudget = hero.hp + Math.min(3, hpPotions) * potionHeal * 0.8;
  const unwinnable = new Set(
    allLivingEnemies
      .filter((e) => enemyRisk(heroProfile, e, partnerProfile).taken > winBudget)
      .map((e) => e.uid)
  );
  const reachableEnemies = allLivingEnemies
    .filter((e) => routeById.has(`enemy:${e.uid}`))
    .filter((e) => !unwinnable.has(e.uid) || (e.aggro && Math.hypot(e.x - hero.x, e.y - hero.y) <= 1.6))
    .sort((a, b) => {
      const ra = routeById.get(`enemy:${a.uid}`)!;
      const rb = routeById.get(`enemy:${b.uid}`)!;
      const aBlack = isBlacklisted(`enemy:${a.uid}`) ? 1 : 0;
      const bBlack = isBlacklisted(`enemy:${b.uid}`) ? 1 : 0;
      if (aBlack !== bBlack) return aBlack - bBlack;
      return ra.distance - rb.distance;
    });

  const closestEnemy = reachableEnemies[0] || null;
  const previousTarget = reachableEnemies.find((e) => e.uid === mem.lastTargetUid && !isBlacklisted(`enemy:${e.uid}`)) || null;
  const closestDist = closestEnemy ? Math.hypot(closestEnemy.x - hero.x, closestEnemy.y - hero.y) : Infinity;
  const previousTargetDist = previousTarget ? Math.hypot(previousTarget.x - hero.x, previousTarget.y - hero.y) : Infinity;
  // Help the companion first when something is hitting it and it is hurt.
  const allyHpRatio = allyHere && ally ? ally.hp / Math.max(1, ally.maxHp) : 1;
  const allyAttacker =
    allyHere && ally && allyHpRatio < 0.7
      ? reachableEnemies
          .filter((e) => e.aggro && Math.hypot(e.x - ally.x, e.y - ally.y) <= 1.9)
          .filter((e) => (routeById.get(`enemy:${e.uid}`)?.distance ?? Infinity) <= 14)
          .sort((a, b) => a.hp - b.hp)[0] || null
      : null;
  const assistingAlly = Boolean(allyAttacker && (!previousTarget || previousTarget.uid !== allyAttacker.uid));
  const nearestEnemy =
    allyAttacker && !(previousTarget && Math.hypot(previousTarget.x - hero.x, previousTarget.y - hero.y) <= 1.6)
      ? allyAttacker
      : previousTarget && previousTargetDist <= closestDist + 0.85
      ? previousTarget
      : closestEnemy;
  const nearestDist = nearestEnemy ? Math.hypot(nearestEnemy.x - hero.x, nearestEnemy.y - hero.y) : Infinity;
  const nearbyPack = reachableEnemies.filter((e) => Math.hypot(e.x - hero.x, e.y - hero.y) <= 3.0);
  const hasBossNearby = nearbyPack.some((e) => e.isBoss);

  const { tactic, reason } = selectAdaptiveTactic(state, db, nearbyPack.length, hasBossNearby);
  state.botIntent.tactic = tactic;
  state.botIntent.tacticReason = reason;

  const hpRatio = hero.hp / Math.max(1, hero.maxHp);
  const mpRatio = hero.mp / Math.max(1, hero.maxMp);

  const hpThreshold = tactic === 'CAUTIOUS' ? 0.76 : tactic === 'BERSERK' ? 0.58 : 0.70;
  const kiteThreshold = tactic === 'CAUTIOUS' ? 0.40 : 0.28;


  // Enemies actually hitting (or about to hit) the hero, and how hard.
  const engagedEnemies = allLivingEnemies.filter(
    (e) => e.aggro && Math.hypot(e.x - hero.x, e.y - hero.y) <= 3.2
  );
  const inCombat = engagedEnemies.length > 0;
  const incomingDps = engagedEnemies
    .filter((e) => Math.hypot(e.x - hero.x, e.y - hero.y) <= 2.6)
    .reduce((sum, e) => sum + enemyHitDamage(e.atk, heroProfile) / (e.isBoss ? 1.05 : 1.35), 0);

  // 1. SURVIVAL: HP potion only when it matters. In a fight: before the next few hits could
  //    become lethal. Out of a fight: natural regen, herbs and rest are free, potions are not.
  const missingHp = hero.maxHp - hero.hp;
  const combatDrinkLine = Math.max(incomingDps * 3.2 + hero.maxHp * 0.18, hero.maxHp * (tactic === 'CAUTIOUS' ? 0.5 : 0.4));
  const shouldDrinkHp =
    hero.potionCooldown <= 0 &&
    hpPotions > 0 &&
    missingHp >= potionHeal * 0.6 &&
    (inCombat ? hero.hp < combatDrinkLine : hpRatio < 0.3 || (hpRatio < 0.45 && hpPotions >= 8));
  if (shouldDrinkHp) {
    mem.resting = false;
    return commitAction(
      'HEAL_POTION',
      inCombat
        ? `Здоровье ${Math.round(hpRatio * 100)}% под ударами — пью зелье лечения`
        : `Здоровье ${Math.round(hpRatio * 100)}% — пью зелье, чтобы не терять время`,
      'Лечение',
      'POTION_HP'
    );
  }

  // 1b. THREAT-AWARE DODGE
  const incomingThreats = allLivingEnemies
    .filter((enemy) => {
      const distance = Math.hypot(enemy.x - hero.x, enemy.y - hero.y);
      return distance <= 2.25 && enemy.attackCooldown <= 0.58;
    })
    .sort((a, b) => {
      const aDistance = Math.hypot(a.x - hero.x, a.y - hero.y);
      const bDistance = Math.hypot(b.x - hero.x, b.y - hero.y);
      const aUrgency = a.attackCooldown <= 0.9 ? 1 : 0;
      const bUrgency = b.attackCooldown <= 0.9 ? 1 : 0;
      return (bUrgency * 2 - aUrgency * 2) || aDistance - bDistance;
    });

  if (incomingThreats.length > 0 && mem.dodgeCooldownTimer <= 0) {
    mem.dodgeCooldownTimer = 0.78;
    const dodgeTile = findWalkableRetreatTile(map, hero.x, hero.y, incomingThreats);
    const threatTag = incomingThreats.slice(0, 3).map((enemy) => enemy.uid).sort().join(':');
    const goalTag = `dodge:${threatTag}`;
    const dodgeStep = dodgeTile ? followRoute(goalTag, dodgeTile[0], dodgeTile[1]) : null;
    if (dodgeStep) {
      mem.escapeTimer = Math.max(mem.escapeTimer, 0.24);
      mem.escapeKey = dodgeStep.key;
      const names = incomingThreats.slice(0, 2).map((enemy) => enemy.name).join(' и ');
      return commitAction(
        'KITE_RETREAT',
        `Уклоняюсь от угрозы: ${names}`,
        names,
        dodgeStep.key,
        dodgeStep.path,
        goalTag
      );
    }

    const emergencyKey = pickClearEscapeKey(map, hero.x, hero.y);
    if (emergencyKey !== 'NONE') {
      mem.escapeTimer = Math.max(mem.escapeTimer, 0.18);
      mem.escapeKey = emergencyKey;
      const name = incomingThreats[0].name;
      return commitAction(
        'KITE_RETREAT',
        `Экстренно уклоняюсь от «${name}»`,
        name,
        emergencyKey,
        [],
        goalTag
      );
    }
  }

  // 2. SURVIVAL: Kite Retreat
  if (nearestEnemy && nearestDist < 2.0 && hpRatio < kiteThreshold && (hero.potionCooldown > 0 || hpPotions === 0)) {
    mem.kiteUntil = state.elapsedSec + 1.25;
  }
  if (
    nearestEnemy &&
    state.elapsedSec < mem.kiteUntil &&
    nearestDist < 3.4 &&
    hpRatio < hpThreshold &&
    hero.potionCooldown > 0 &&
    !isBlacklisted('kite')
  ) {
    const safeTile = findWalkableRetreatTile(map, hero.x, hero.y, [nearestEnemy]);
    if (safeTile) {
      const step = followRoute('kite', safeTile[0], safeTile[1]);
      if (step) {
        return commitAction(
          'KITE_RETREAT',
          `Отступаю от «${nearestEnemy.name}», жду откат зелья`,
          nearestEnemy.name,
          step.key,
          step.path,
          'kite'
        );
      }
    }
    mem.kiteUntil = 0;
  }

  // 3. MANA SUSTAIN
  const fightIsLong = engagedEnemies.some((e) => e.isBoss || e.hp > heroProfile.atk * 6) || engagedEnemies.length >= 3;
  if (mpRatio < 0.22 && inCombat && fightIsLong && hero.potionCooldown <= 0 && countPotions(hero, db, 'MP') > 0) {
    return commitAction(
      'HEAL_POTION',
      'Восстанавливаю ману для боевых умений',
      'Зелье маны',
      'POTION_MP'
    );
  }

  // 4. GEAR / RUNES / SKILLS ADAPTATION
  if (nearestDist > 1.85 && state.elapsedSec - mem.lastGearCheckSec > 1.5) {
    mem.lastGearCheckSec = state.elapsedSec;
    if (hero.skillPoints > 0 && upgradeAdaptiveSkill(state, db, tactic, hero)) {
      mem.humanPauseTimer = 0.16;
      return commitAction('MANAGE_GEAR', 'Вкладываю очко навыков под текущую тактику', 'Навыки', 'NONE');
    }
    if (equipBestFromInventory(state, db, hero)) {
      mem.humanPauseTimer = 0.16;
      return commitAction('MANAGE_GEAR', 'Оцениваю трофеи — надеваю лучшее снаряжение и поглощаю лишние руны', 'Инвентарь', 'NONE');
    }
  }

  // 5. QUEST NPC INTERACTION
  const questNpc = state.npcs.find((n) => n.role === 'QUEST' && routeById.has(`npc:${n.uid}`) && !isBlacklisted(`npc:${n.uid}`));
  if (questNpc && (!state.questAccepted || state.questTurnInReady)) {
    const dNpc = Math.hypot(questNpc.x - hero.x, questNpc.y - hero.y);
    if (dNpc <= 1.7) {
      mem.humanPauseTimer = 0.35;
      return commitAction(
        'QUEST_TALK',
        state.questTurnInReady ? `Сдаю выполненное задание ${questNpc.name}` : `Беру задание у ${questNpc.name}`,
        questNpc.name,
        'INTERACT'
      );
    }
    const step = followRoute(`npc:${questNpc.uid}`, questNpc.x, questNpc.y, routeById.get(`npc:${questNpc.uid}`));
    if (step) {
      return commitAction(
        'QUEST_TALK',
        state.questTurnInReady ? `Несу отчёт ${questNpc.name}` : `Иду за заданием к ${questNpc.name}`,
        questNpc.name,
        step.key,
        step.path,
        `npc:${questNpc.uid}`
      );
    }
  }

  if (state.questTurnInReady && !questNpc) {
    mem.questWaitTimer += dt;
    if (mem.questWaitTimer > 10) {
      mem.questWaitTimer = 0;
      completeCurrentQuest(state, db);
      mem.humanPauseTimer = 0.25;
      return commitAction('QUEST_TALK', 'Отправляю отчёт о задании в лагерь', 'Задание', 'NONE');
    }
  } else {
    mem.questWaitTimer = 0;
  }

  const activeObjTag =
    mem.committedObjectiveTag &&
    routeById.has(mem.committedObjectiveTag) &&
    !isBlacklisted(mem.committedObjectiveTag)
      ? mem.committedObjectiveTag
      : mem.cachedGoalTag;

  const committedToEnemy = Boolean(
    nearestEnemy &&
      activeObjTag === `enemy:${nearestEnemy.uid}` &&
      routeById.has(activeObjTag)
  );
  const committedToPortal = Boolean(
    activeObjTag.startsWith('portal:') &&
      routeById.has(activeObjTag) &&
      (!nearestEnemy || nearestDist > 2.4)
  );
  const committedToPickup = Boolean(
    (activeObjTag.startsWith('res:') || activeObjTag.startsWith('drop:')) &&
      routeById.has(activeObjTag) &&
      !isBlacklisted(activeObjTag)
  );

  // 6 & 7. UNIFIED NEAREST RESOURCE / CHEST / LOOT PICKUP (with commitment lock & mob priority)
  // Resource value depends on need: herbs heal and add a potion, rune shrines refill mana.
  const resourceUrgency = (kind: string): number => {
    if (kind === 'HERB') return hpRatio < 0.6 || hpPotions < 3 ? 8 : 0;
    if (kind === 'RUNE_SHRINE') return mpRatio < 0.5 ? 8 : 0;
    return 0;
  };
  // While hurt, don't walk into enemies to grab loot.
  const pickupIsGuarded = (x: number, y: number): boolean =>
    hpRatio < 0.55 && allLivingEnemies.some((e) => Math.hypot(e.x - x, e.y - y) <= 3.2);
  const activeResources = state.resources
    .filter((r) => !r.collected && routeById.has(`res:${r.uid}`) && !isBlacklisted(`res:${r.uid}`))
    .filter((r) => !needQuestItems || r.kind === 'RELIC')
    .filter((r) => !pickupIsGuarded(r.x, r.y))
    .sort(
      (a, b) =>
        routeById.get(`res:${a.uid}`)!.distance - resourceUrgency(a.kind) -
        (routeById.get(`res:${b.uid}`)!.distance - resourceUrgency(b.kind))
    );
  const nearestRes = activeResources[0] || null;
  const nearestResRouteDist = nearestRes ? routeById.get(`res:${nearestRes.uid}`)!.distance : Infinity;

  const nearestDrop = [...state.drops]
    .filter((d) => routeById.has(`drop:${d.uid}`) && !isBlacklisted(`drop:${d.uid}`))
    .filter((d) => !pickupIsGuarded(d.x, d.y))
    .sort((a, b) => routeById.get(`drop:${a.uid}`)!.distance - routeById.get(`drop:${b.uid}`)!.distance)[0] || null;
  const nearestDropRouteDist = nearestDrop ? routeById.get(`drop:${nearestDrop.uid}`)!.distance : Infinity;

  const nearestEnemyPathDist = nearestEnemy ? routeById.get(`enemy:${nearestEnemy.uid}`)?.distance ?? nearestDist : Infinity;

  // Pick between committed pickup, closer pickup, or clearing mobs first so the hero never ping-pongs
  type PickupCandidate =
    | { kind: 'RES'; tag: string; res: typeof activeResources[number]; routeDist: number; directDist: number }
    | { kind: 'DROP'; tag: string; drop: NonNullable<typeof nearestDrop>; routeDist: number; directDist: number };

  const pickupCandidates: PickupCandidate[] = [];
  if (nearestRes) {
    pickupCandidates.push({
      kind: 'RES',
      tag: `res:${nearestRes.uid}`,
      res: nearestRes,
      routeDist: nearestResRouteDist,
      directDist: Math.hypot(nearestRes.x - hero.x, nearestRes.y - hero.y),
    });
  }
  if (nearestDrop) {
    pickupCandidates.push({
      kind: 'DROP',
      tag: `drop:${nearestDrop.uid}`,
      drop: nearestDrop,
      routeDist: nearestDropRouteDist,
      directDist: Math.hypot(nearestDrop.x - hero.x, nearestDrop.y - hero.y),
    });
  }

  let chosenPickup: PickupCandidate | null = null;
  if (pickupCandidates.length > 0 && !committedToPortal) {
    const committedCandidate = committedToPickup
      ? pickupCandidates.find((c) => c.tag === activeObjTag) || null
      : null;
    if (committedCandidate) {
      chosenPickup = committedCandidate;
    } else {
      pickupCandidates.sort((a, b) => {
        const aQuest = (a.kind === 'RES' && a.res.kind === 'RELIC' && needQuestItems ? -6 : 0) - (a.kind === 'RES' ? resourceUrgency(a.res.kind) : 0);
        const bQuest = (b.kind === 'RES' && b.res.kind === 'RELIC' && needQuestItems ? -6 : 0) - (b.kind === 'RES' ? resourceUrgency(b.res.kind) : 0);
        return a.routeDist + aQuest - (b.routeDist + bQuest);
      });
      chosenPickup = pickupCandidates[0];
    }
  }

  if (chosenPickup) {
    const isUrgentQuestRelic =
      chosenPickup.kind === 'RES' &&
      ((chosenPickup.res.kind === 'RELIC' && needQuestItems) || resourceUrgency(chosenPickup.res.kind) > 0);
    const isRightHere = chosenPickup.directDist <= 1.48;
    const isCloseOrMapCleared =
      reachableEnemies.length === 0 ||
      isUrgentQuestRelic ||
      chosenPickup.routeDist <= 6 ||
      chosenPickup.routeDist <= nearestEnemyPathDist - 1;
    const minEnemyClear =
      chosenPickup.tag === activeObjTag ? 2.6 : isUrgentQuestRelic ? 2.6 : 5.2;

    if (
      isRightHere ||
      (isCloseOrMapCleared &&
        (!nearestEnemy || nearestDist > minEnemyClear) &&
        !(committedToEnemy && nearestDist <= 5.5))
    ) {
      if (chosenPickup.kind === 'RES') {
        const targetRes = chosenPickup.res;
        if (chosenPickup.directDist <= 1.48) {
          mem.humanPauseTimer = 0.16;
          return commitAction('HARVEST_RESOURCE', `Собираю: ${targetRes.label}`, targetRes.label, 'INTERACT');
        }
        const step = followRoute(chosenPickup.tag, targetRes.x, targetRes.y, routeById.get(chosenPickup.tag));
        if (step) {
          return commitAction('HARVEST_RESOURCE', `Направляюсь к: ${targetRes.label}`, targetRes.label, step.key, step.path, chosenPickup.tag);
        }
      } else {
        const targetDrop = chosenPickup.drop;
        if (chosenPickup.directDist <= 1.48) {
          mem.humanPauseTimer = 0.14;
          return commitAction(
            'COLLECT_LOOT',
            targetDrop.isChest ? 'Открываю сундук с сокровищами' : 'Подбираю трофей',
            targetDrop.isChest ? 'Сундук' : 'Трофей',
            'INTERACT'
          );
        }
        const step = followRoute(chosenPickup.tag, targetDrop.x, targetDrop.y, routeById.get(chosenPickup.tag));
        if (step) {
          return commitAction(
            'COLLECT_LOOT',
            targetDrop.isChest ? 'Иду к сундуку' : 'Иду за выпавшей добычей',
            targetDrop.isChest ? 'Сундук' : 'Добыча',
            step.key,
            step.path,
            chosenPickup.tag
          );
        }
      }
    }
  }

  // 8. MERCHANT SHOPPING
  const merchantNpc = state.npcs.find((n) => n.role === 'MERCHANT' && routeById.has(`npc:${n.uid}`) && !isBlacklisted(`npc:${n.uid}`));
  const needSupplies = countPotions(hero, db, 'HP') < 4 || countPotions(hero, db, 'MP') < 2;
  const shopEnemyClearDist = activeObjTag.startsWith('npc:') ? 3.6 : 8.5;
  if (
    merchantNpc &&
    !committedToPortal &&
    (needSupplies || hero.inventory.length > 10) &&
    (!nearestEnemy || nearestDist > shopEnemyClearDist) &&
    !(committedToEnemy && nearestDist <= 8.5) &&
    hero.gold >= 80 &&
    state.elapsedSec - mem.lastShopVisitSec > 18
  ) {
    const dMerch = Math.hypot(merchantNpc.x - hero.x, merchantNpc.y - hero.y);
    if (dMerch <= 1.85) {
      mem.lastShopVisitSec = state.elapsedSec;
      buyRecommendedSupplies(state, db, hero);
      mem.humanPauseTimer = 0.3;
      return commitAction(
        'SHOPPING',
        'Торгую с купцом: продаю лишнее, беру зелья и экипировку',
        merchantNpc.name,
        'INTERACT'
      );
    }
    const tag = `npc:${merchantNpc.uid}`;
    const step = followRoute(tag, merchantNpc.x, merchantNpc.y, routeById.get(tag));
    if (step) {
      return commitAction('SHOPPING', 'Захожу к торговцу за припасами', merchantNpc.name, step.key, step.path, tag);
    }
  }

  // 9. COMBAT (path-aware across the whole reachable map — no blind spot!)
  if (nearestEnemy && !committedToPortal) {
    state.botIntent.focusUid = nearestEnemy.uid;
    // Before pulling a new enemy, make sure there is enough HP for that fight.
    if (!nearestEnemy.aggro && !inCombat) {
      const cost = enemyRisk(heroProfile, nearestEnemy, partnerProfile).taken / hero.maxHp;
      const needed = Math.min(0.9, cost * 1.6 + 0.12);
      if (hpRatio < needed || (mem.resting && hpRatio < Math.min(0.9, needed + 0.25))) {
        if (hero.potionCooldown <= 0 && hpPotions > 2 && missingHp >= potionHeal) {
          return commitAction('HEAL_POTION', 'Подлечиваюсь перед следующим боем', 'Лечение', 'POTION_HP');
        }
        mem.resting = true;
        return commitAction('REST', `Восстанавливаю силы перед боем с «${nearestEnemy.name}»`, nearestEnemy.name, 'NONE');
      }
      mem.resting = false;
    }
    if (mem.lastTargetUid !== nearestEnemy.uid) {
      mem.lastTargetUid = nearestEnemy.uid;
      mem.cachedPath = [];
    }

    const skillKey = chooseBestSkillForCombat(
      state,
      db,
      tactic,
      nearbyPack.length,
      nearestDist,
      hasBossNearby
    );
    if (skillKey) {
      hero.dir = dirFromDelta(nearestEnemy.x - hero.x, nearestEnemy.y - hero.y);
      return commitAction(
        'COMBAT_SKILL',
        `Применяю боевое умение против «${nearestEnemy.name}»`,
        nearestEnemy.name,
        skillKey
      );
    }

    if (nearestDist <= 1.55) {
      hero.dir = dirFromDelta(nearestEnemy.x - hero.x, nearestEnemy.y - hero.y);
      if (hero.attackCooldown <= 0) {
        return commitAction(
          'ENGAGE_ENEMY',
          `Атакую: ${nearestEnemy.name} (${Math.max(0, Math.round(nearestEnemy.hp))} HP)`,
          nearestEnemy.name,
          'ATTACK'
        );
      }
      return commitAction('ENGAGE_ENEMY', `В бою с «${nearestEnemy.name}»`, nearestEnemy.name, 'NONE');
    }

    const tag = `enemy:${nearestEnemy.uid}`;
    const step = followRoute(tag, nearestEnemy.x, nearestEnemy.y, routeById.get(tag));
    if (step) {
      return commitAction(
        assistingAlly ? 'ASSIST_ALLY' : 'ENGAGE_ENEMY',
        assistingAlly ? `Иду на помощь Тарену — бью «${nearestEnemy.name}»` : `Иду к противнику «${nearestEnemy.name}»`,
        nearestEnemy.name,
        step.key,
        step.path,
        tag
      );
    }
  }

  // 10. WORLD TRAVEL — planned with the threat model (aiPlanner.ts): only through maps the
  //     party survives, hubs for supplies/quests, new maps in order of difficulty, else grind.
  const validPortals = state.portals.filter(
    (p) => routeById.has(`portal:${p.dstMap}`) && !isBlacklisted(`portal:${p.dstMap}`)
  );
  const avoid = new Set<number>(
    Object.entries(mem.avoidMapUntil || {})
      .filter(([, until]) => until > state.elapsedSec)
      .map(([id]) => Number(id))
  );
  const deadlyAggro = allLivingEnemies.some(
    (e) => unwinnable.has(e.uid) && e.aggro && Math.hypot(e.x - hero.x, e.y - hero.y) <= 5
  );
  if (deadlyAggro) {
    avoid.add(state.currentMapId);
    mem.avoidMapUntil![state.currentMapId] = state.elapsedSec + 240;
  }
  const needSuppliesRun = hpPotions <= 1 && hero.gold >= 120 && !state.npcs.some((n) => n.role === 'MERCHANT');
  const needQuestGiver = (state.questTurnInReady || !state.questAccepted) && !questNpc;
  const readyToLeaveMap =
    reachableEnemies.length === 0 &&
    state.mapClearTimeSec > 3.0 &&
    mem.portalLockTimer <= 0 &&
    validPortals.length > 0;
  let destination: DestinationPlan | null = null;
  if (validPortals.length > 0 && (readyToLeaveMap || needSuppliesRun || deadlyAggro || avoid.has(state.currentMapId))) {
    destination = planDestination({
      maps,
      db,
      fromMapId: state.currentMapId,
      actor: heroProfile,
      partner: allyHere ? partnerProfile : null,
      potions: hpPotions,
      visited: state.visitedMaps,
      questTargetMap:
        activeQuest && state.questAccepted && !state.questTurnInReady ? activeQuest.targetMap : null,
      wantHub: needSuppliesRun ? 'SUPPLIES' : needQuestGiver && readyToLeaveMap ? 'QUEST_TURN_IN' : null,
      avoid,
      currentCleared: readyToLeaveMap,
    });
  }
  const leaveNow =
    destination &&
    (readyToLeaveMap || destination.reason === 'SUPPLIES' || destination.reason === 'RETREAT');
  let targetPortal: PortalPoint | null = leaveNow
    ? validPortals.find((p) => p.dstMap === destination!.nextHop) || null
    : null;
  if (destination && targetPortal && mem.lastPlanReason !== `${destination.reason}:${destination.targetMap}`) {
    mem.lastPlanReason = `${destination.reason}:${destination.targetMap}`;
    const why: Record<string, string> = {
      SUPPLIES: 'за припасами к торговцу',
      QUEST_TURN_IN: 'к квестовому NPC',
      QUEST: 'в локацию задания',
      EXPLORE: 'в новую локацию по силам',
      GRIND: 'на лучшую для прокачки локацию',
      RETREAT: 'отступаю в безопасную локацию',
      REGROUP: 'к напарнику',
    };
    pushLog(state, 'BOT', `Маршрут: ${maps[destination.targetMap]?.name ?? destination.targetMap} — ${why[destination.reason]}`);
  }
  if (targetPortal) {
    const dPortal = Math.hypot(targetPortal.x - hero.x, targetPortal.y - hero.y);
    if (dPortal <= 1.48) {
      if (mem.lastPortalAttemptDst === targetPortal.dstMap) {
        mem.portalFailCount += 1;
      } else {
        mem.lastPortalAttemptDst = targetPortal.dstMap;
        mem.portalFailCount = 1;
      }
      if (mem.portalFailCount >= 4) {
        blacklistTag(`portal:${targetPortal.dstMap}`, 5);
        mem.portalFailCount = 0;
      } else {
        mem.humanPauseTimer = 0.2;
        mem.cachedPath = [];
        mem.cachedGoalTag = '';
        mem.exploreGoal = null;
        pushLog(state, 'BOT', `Переход через портал в «${targetPortal.dstMapName}»`);
        return commitAction(
          'TRAVEL_PORTAL',
          `Вхожу в портал -> ${targetPortal.dstMapName}`,
          targetPortal.dstMapName,
          'INTERACT'
        );
      }
    } else {
      const tag = `portal:${targetPortal.dstMap}`;
      const step = followRoute(tag, targetPortal.x, targetPortal.y, routeById.get(tag));
      if (step) {
        return commitAction(
          'TRAVEL_PORTAL',
          `Направляюсь к порталу в «${targetPortal.dstMapName}»`,
          targetPortal.dstMapName,
          step.key,
          step.path,
          tag
        );
      }
    }
  }

  // 11. MAP EXPLORATION
  if (!mem.exploreGoal || Math.hypot(mem.exploreGoal[0] - hero.x, mem.exploreGoal[1] - hero.y) < 1.2) {
    mem.exploreGoal = findNearestUnexploredCell(state, map, mem);
  }

  if (mem.exploreGoal) {
    const tag = `explore:${mem.exploreGoal[0]},${mem.exploreGoal[1]}`;
    const step = followRoute(tag, mem.exploreGoal[0], mem.exploreGoal[1]);
    if (step) {
      return commitAction(
        'EXPLORE_MAP',
        `Исследую локацию «${map.name}»`,
        map.name,
        step.key,
        step.path,
        tag
      );
    }
    mem.exploreGoal = null;
  }

  mem.exploreGoal = null;
  mem.cachedGoalTag = '';
  mem.cachedPath = [];
  mem.humanPauseTimer = 0.35;
  return commitAction(
    'IDLE_THINK',
    `Локация «${map.name}» осмотрена — ожидаю следующий маршрут`,
    map.name,
    'NONE'
  );
}
