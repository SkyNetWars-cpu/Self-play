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
import { computeReachableMask, findNextMapToward, findPathAStarFull, isWalkable } from './pathfinding';
import { buildRouteNetwork } from './routePlanner';
import {
  buyRecommendedSupplies,
  completeCurrentQuest,
  countPotions,
  dirFromDelta,
  equipBestFromInventory,
  pushLog,
  upgradeAdaptiveSkill,
} from './rpgEngine';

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
  };
}

function isMoveKey(k: VirtualKey): boolean {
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
  // Only choose cells in the hero's connected walkable component.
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
  // A fully revealed map is not a reason for the autonomous player to stop.
  // Patrol the farthest reachable tile, then choose another after arrival.
  if (!best) {
    let farthest = 4.5;
    for (let y = 1; y < map.h - 1; y++) {
      for (let x = 1; x < map.w - 1; x++) {
        if (reachable[y * map.w + x] !== 1) continue;
        const dist = Math.hypot(x - hx, y - hy);
        if (dist > farthest) { farthest = dist; best = [x, y]; }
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

  // Search a compact ring around the hero. Candidate positions must be
  // reachable, not merely walkable, so the dodge never asks for a wall-crossing.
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

      // Give extra weight to enemies whose next melee attack is close.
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

  // Reset navigation cache cleanly when transitioning maps
  if (mem.lastMapId !== state.currentMapId) {
    mem.lastMapId = state.currentMapId;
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
    mem.unreachableUntil.set(tag, state.elapsedSec + duration);
    if (mem.cachedGoalTag === tag) {
      mem.cachedGoalTag = '';
      mem.cachedPath = [];
    }
  };

  const steerTowardTile = (tx: number, ty: number): VirtualKey | null => {
    const dx = tx - hero.x;
    const dy = ty - hero.y;
    if (Math.abs(dx) < 0.08 && Math.abs(dy) < 0.08) return null;

    if (Math.abs(dx) >= 0.14 && Math.abs(dy) >= 0.14) {
      const canX = isWalkable(map, hero.x + Math.sign(dx) * 0.24, hero.y);
      const canY = isWalkable(map, hero.x, hero.y + Math.sign(dy) * 0.24);
      if (canX && !canY) return dx > 0 ? 'RIGHT' : 'LEFT';
      if (canY && !canX) return dy > 0 ? 'DOWN' : 'UP';
    }

    if (Math.abs(dx) >= Math.abs(dy)) {
      return dx >= 0 ? 'RIGHT' : 'LEFT';
    }
    return dy >= 0 ? 'DOWN' : 'UP';
  };

  const followGoal = (
    goalTag: string,
    gx: number,
    gy: number,
    maxSteps = 1200
  ): { key: VirtualKey; path: [number, number][] } | null => {
    if (isBlacklisted(goalTag)) return null;

    const goalChanged = mem.cachedGoalTag !== goalTag;
    const targetDrifted = Math.hypot(gx - mem.cachedGoalPos[0], gy - mem.cachedGoalPos[1]) >= 1.4;

    if (goalChanged || mem.cachedPath.length === 0 || targetDrifted || mem.repathTimer <= 0) {
      const kind = goalTag.startsWith('enemy:') ? 'ENEMY'
        : goalTag.startsWith('npc:') ? (state.npcs.find(n => `npc:${n.uid}` === goalTag)?.role === 'MERCHANT' ? 'MERCHANT' : 'QUEST_NPC')
        : goalTag.startsWith('drop:') ? 'LOOT'
        : goalTag.startsWith('res:') ? 'RESOURCE'
        : goalTag.startsWith('portal:') ? 'PORTAL'
        : goalTag === 'kite' || goalTag.startsWith('dodge:') ? 'DANGER'
        : 'EXPLORE';
      const route = buildRouteNetwork(map, hero.x, hero.y, [{
        id: goalTag, kind, x: gx, y: gy,
        urgency: kind === 'DANGER' ? 24 : 0,
      }])[0];
      if (!route) {
        blacklistTag(goalTag, 12);
        return null;
      }
      mem.cachedGoalTag = goalTag;
      mem.cachedGoalPos = [gx, gy];
      mem.cachedPath = route.path;
      mem.repathTimer = 0.45;
    }

    const path = mem.cachedPath;
    while (path.length > 0 && Math.hypot(path[0][0] - hero.x, path[0][1] - hero.y) < 0.24) {
      path.shift();
    }

    if (path.length === 0) {
      const key = steerTowardTile(gx, gy);
      return key ? { key, path: [[gx, gy]] } : null;
    }

    const [tx, ty] = path[0];
    const key = steerTowardTile(tx, ty);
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
      // Detect circling/oscillation: position can change while distance to the
      // actual destination does not. The old displacement-only watchdog missed it.
      if (path.length > 0 && goalTag) {
        const targetDistance = Math.hypot(
          mem.cachedGoalPos[0] - hero.x,
          mem.cachedGoalPos[1] - hero.y
        );
        if (mem.progressGoalTag !== goalTag) {
          mem.progressGoalTag = goalTag;
          mem.progressBestDistance = targetDistance;
          mem.noProgressTimer = 0;
        } else if (targetDistance < mem.progressBestDistance - 0.05) {
          mem.progressBestDistance = targetDistance;
          mem.noProgressTimer = 0;
        } else {
          mem.noProgressTimer += dt;
        }

        if (mem.noProgressTimer >= 1.35) {
          blacklistTag(goalTag, 10);
          mem.progressGoalTag = '';
          mem.progressBestDistance = Infinity;
          mem.noProgressTimer = 0;
          mem.exploreGoal = null;
          mem.moveIntentTime = 0;
          mem.progressOrigin = [hero.x, hero.y];
          mem.reversalCount = 0;
          const escape = pickClearEscapeKey(map, hero.x, hero.y);
          if (escape !== 'NONE') {
            mem.escapeTimer = 0.24;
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

      if (mem.moveIntentTime >= 0.65 || mem.reversalCount >= 3) {
        const moved = Math.hypot(hero.x - mem.progressOrigin[0], hero.y - mem.progressOrigin[1]);
        if (moved < 0.24 || mem.reversalCount >= 3) {
          if (goalTag) blacklistTag(goalTag, 10);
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
    } else {
      mem.moveIntentTime = 0;
      mem.reversalCount = 0;
      mem.progressOrigin = [hero.x, hero.y];
      mem.progressGoalTag = '';
      mem.progressBestDistance = Infinity;
      mem.noProgressTimer = 0;
    }

    mem.lastState = botState;
    state.botIntent.state = botState;
    state.botIntent.thought = thought;
    state.botIntent.targetLabel = targetLabel;
    state.botIntent.lastKey = finalKey;
    state.botIntent.pathPreview = path.slice(0, 12);
    return finalKey;
  };

  const aliveEnemies = state.enemies
    .filter((e) => e.hp > 0 && !isBlacklisted(`enemy:${e.uid}`))
    .sort((a, b) => Math.hypot(a.x - hero.x, a.y - hero.y) - Math.hypot(b.x - hero.x, b.y - hero.y));
  const closestEnemy = aliveEnemies[0] || null;
  const previousTarget = aliveEnemies.find((e) => e.uid === mem.lastTargetUid) || null;
  const closestDist = closestEnemy ? Math.hypot(closestEnemy.x - hero.x, closestEnemy.y - hero.y) : Infinity;
  const previousTargetDist = previousTarget ? Math.hypot(previousTarget.x - hero.x, previousTarget.y - hero.y) : Infinity;
  // Keep attacking the same living target unless another enemy is clearly closer.
  // This prevents rapid target switching when two mobs are side by side.
  const nearestEnemy =
    previousTarget && previousTargetDist <= closestDist + 0.75
      ? previousTarget
      : closestEnemy;
  const nearestDist = nearestEnemy ? Math.hypot(nearestEnemy.x - hero.x, nearestEnemy.y - hero.y) : Infinity;
  const nearbyPack = aliveEnemies.filter((e) => Math.hypot(e.x - hero.x, e.y - hero.y) <= 3.0);
  const hasBossNearby = nearbyPack.some((e) => e.isBoss);

  const { tactic, reason } = selectAdaptiveTactic(state, db, nearbyPack.length, hasBossNearby);
  state.botIntent.tactic = tactic;
  state.botIntent.tacticReason = reason;

  const hpRatio = hero.hp / Math.max(1, hero.maxHp);
  const mpRatio = hero.mp / Math.max(1, hero.maxMp);

  // Heal before the hero enters the lethal range; one potion restores roughly 40% max HP.
  const hpThreshold = tactic === 'CAUTIOUS' ? 0.72 : tactic === 'BERSERK' ? 0.50 : 0.62;
  const kiteThreshold = tactic === 'CAUTIOUS' ? 0.34 : 0.22;

  // 1. SURVIVAL: HP Potion
  if (hpRatio < hpThreshold && hero.potionCooldown <= 0 && countPotions(hero, db, 'HP') > 0) {
    return commitAction(
      'HEAL_POTION',
      `Здоровье ${Math.round(hpRatio * 100)}% — использую зелье лечения`,
      'Лечение',
      'POTION_HP'
    );
  }

  // 1b. THREAT-AWARE DODGE.
  // Enemies strike as soon as they are in melee range and their cooldown expires.
  // Start moving earlier, and score escape cells against the whole nearby pack.
  const incomingThreats = state.enemies
    .filter((enemy) => enemy.hp > 0)
    .filter((enemy) => {
      const distance = Math.hypot(enemy.x - hero.x, enemy.y - hero.y);
      // Anticipate an incoming strike. Waiting until cooldown reaches zero
      // is too late because the enemy attacks later in the same simulation step.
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
    const dodgeStep = dodgeTile
      ? followGoal(goalTag, dodgeTile[0], dodgeTile[1], 180)
      : null;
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

    // If pathfinding cannot find a retreat tile (for example, in a narrow room),
    // make a short collision-checked escape attempt instead of standing still.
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

  // 2. SURVIVAL: Hysteresis-locked walkable Kite Retreat
  if (nearestEnemy && nearestDist < 2.0 && hpRatio < kiteThreshold && hero.potionCooldown > 0) {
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
      const step = followGoal('kite', safeTile[0], safeTile[1], 120);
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
  if (mpRatio < 0.25 && nearestDist < 5.0 && hero.potionCooldown <= 0 && countPotions(hero, db, 'MP') > 0) {
    return commitAction(
      'HEAL_POTION',
      'Восстанавливаю ману для боевых умений',
      'Зелье маны',
      'POTION_MP'
    );
  }

  // 4. GEAR / RUNES / SKILLS ADAPTATION
  if (nearestDist > 4.0 && state.elapsedSec - mem.lastGearCheckSec > 2.0) {
    mem.lastGearCheckSec = state.elapsedSec;
    if (hero.skillPoints > 0 && upgradeAdaptiveSkill(state, db, tactic)) {
      mem.humanPauseTimer = 0.2;
      return commitAction('MANAGE_GEAR', 'Вкладываю очко навыков под текущую тактику', 'Навыки', 'NONE');
    }
    if (equipBestFromInventory(state, db)) {
      mem.humanPauseTimer = 0.18;
      return commitAction('MANAGE_GEAR', 'Оцениваю трофеи — надеваю лучшее снаряжение и руны', 'Инвентарь', 'NONE');
    }
  }

  // 5. QUEST NPC INTERACTION
  const questNpc = state.npcs.find((n) => n.role === 'QUEST' && !isBlacklisted(`npc:${n.uid}`));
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
    const step = followGoal(`npc:${questNpc.uid}`, questNpc.x, questNpc.y);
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

  // Messenger turn-in when quest is complete far from a hub NPC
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

  // 6. HARVESTING HERBS / QUEST RELICS / RUNE SHRINES
  const activeQuest = db.quests[state.activeQuestIdx];
  const onQuestMap = activeQuest ? activeQuest.targetMap === state.currentMapId : false;
  const needQuestItems = onQuestMap && state.questItemsFound < state.questItemsNeeded;

  const activeResources = state.resources
    .filter((r) => !r.collected && !isBlacklisted(`res:${r.uid}`))
    // While quest trophies are missing, ignore optional herbs and shrines.
    .filter((r) => !needQuestItems || r.kind === 'RELIC')
    .sort((a, b) => Math.hypot(a.x - hero.x, a.y - hero.y) - Math.hypot(b.x - hero.x, b.y - hero.y));
  const nearestRes = activeResources[0];
  const resEnemyClearDist = needQuestItems ? 2.6 : 10.5;
  if (nearestRes && (!nearestEnemy || nearestDist > resEnemyClearDist)) {
    const dRes = Math.hypot(nearestRes.x - hero.x, nearestRes.y - hero.y);
    if (dRes <= 1.4) {
      mem.humanPauseTimer = 0.16;
      return commitAction('HARVEST_RESOURCE', `Собираю: ${nearestRes.label}`, nearestRes.label, 'INTERACT');
    }
    if (needQuestItems || dRes < 20) {
      const tag = `res:${nearestRes.uid}`;
      const step = followGoal(tag, nearestRes.x, nearestRes.y, 1200);
      if (step) {
        return commitAction('HARVEST_RESOURCE', `Направляюсь к: ${nearestRes.label}`, nearestRes.label, step.key, step.path, tag);
      }
    }
  }

  // 7. LOOT & TREASURE CHESTS
  const nearestDrop = [...state.drops]
    .filter((d) => !isBlacklisted(`drop:${d.uid}`))
    .sort((a, b) => Math.hypot(a.x - hero.x, a.y - hero.y) - Math.hypot(b.x - hero.x, b.y - hero.y))[0];
  const dropEnemyClearDist = mem.cachedGoalTag.startsWith('drop:') ? 2.2 : 10.5;
  if (
    nearestDrop &&
    Math.hypot(nearestDrop.x - hero.x, nearestDrop.y - hero.y) <= 10.0 &&
    (!nearestEnemy || nearestDist > dropEnemyClearDist)
  ) {
    const dDrop = Math.hypot(nearestDrop.x - hero.x, nearestDrop.y - hero.y);
    if (dDrop <= 1.4) {
      mem.humanPauseTimer = 0.14;
      return commitAction(
        'COLLECT_LOOT',
        nearestDrop.isChest ? 'Открываю сундук с сокровищами' : 'Подбираю трофей',
        nearestDrop.isChest ? 'Сундук' : 'Трофей',
        'INTERACT'
      );
    }
    const tag = `drop:${nearestDrop.uid}`;
    const step = followGoal(tag, nearestDrop.x, nearestDrop.y, 900);
    if (step) {
      return commitAction(
        'COLLECT_LOOT',
        nearestDrop.isChest ? 'Иду к сундуку' : 'Иду за выпавшей добычей',
        nearestDrop.isChest ? 'Сундук' : 'Добыча',
        step.key,
        step.path,
        tag
      );
    }
  }

  // 8. MERCHANT SHOPPING
  const merchantNpc = state.npcs.find((n) => n.role === 'MERCHANT' && !isBlacklisted(`npc:${n.uid}`));
  const needSupplies = countPotions(hero, db, 'HP') < 4 || countPotions(hero, db, 'MP') < 2;
  if (
    merchantNpc &&
    (needSupplies || hero.inventory.length > 10) &&
    (!nearestEnemy || nearestDist > 11.5) &&
    hero.gold >= 80 &&
    state.elapsedSec - mem.lastShopVisitSec > 18
  ) {
    const dMerch = Math.hypot(merchantNpc.x - hero.x, merchantNpc.y - hero.y);
    if (dMerch <= 1.8) {
      mem.lastShopVisitSec = state.elapsedSec;
      buyRecommendedSupplies(state, db);
      mem.humanPauseTimer = 0.35;
      return commitAction(
        'SHOPPING',
        'Торгую с купцом: продаю лишнее, беру зелья и экипировку',
        merchantNpc.name,
        'INTERACT'
      );
    }
    const tag = `npc:${merchantNpc.uid}`;
    const step = followGoal(tag, merchantNpc.x, merchantNpc.y);
    if (step) {
      return commitAction('SHOPPING', 'Захожу к торговцу за припасами', merchantNpc.name, step.key, step.path, tag);
    }
  }

  // 9. COMBAT
  const engageRadius = tactic === 'BERSERK' ? 14 : tactic === 'CAUTIOUS' ? 9.0 : 11.5;

  if (nearestEnemy && (nearestDist <= engageRadius || onQuestMap)) {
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
    const step = followGoal(tag, nearestEnemy.x, nearestEnemy.y, 1200);
    if (step) {
      return commitAction(
        'ENGAGE_ENEMY',
        `Сближаюсь с целью «${nearestEnemy.name}»`,
        nearestEnemy.name,
        step.key,
        step.path,
        tag
      );
    }
  }

  // 10. SEQUENTIAL WORLD TOUR
  // Visit every playable map in ascending map-id order. If the next map is
  // not directly connected, use the shortest portal route through visited maps.
  const playableUnvisitedMaps = maps
    .filter((candidate) =>
      candidate &&
      candidate.id >= 1 &&
      candidate.walk?.some((row) => row.some((tile) => tile === 1)) &&
      !state.visitedMaps.includes(candidate.id)
    )
    .sort((a, b) => a.id - b.id);
  const nextUnvisitedMap = playableUnvisitedMaps.find(
    (candidate) => findNextMapToward(maps, state.currentMapId, candidate.id) !== null
  );
  const validPortals = state.portals.filter((p) => !isBlacklisted(`portal:${p.dstMap}`));
  let targetPortal: PortalPoint | null = null;

  // A completed quest is still reported to the hub before the tour continues.
  if (state.questTurnInReady && !questNpc && mem.portalLockTimer <= 0) {
    const hopHome = findNextMapToward(maps, state.currentMapId, 1);
    if (hopHome !== null) {
      targetPortal = validPortals.find((p) => p.dstMap === hopHome) || null;
    }
  } else if (
    nextUnvisitedMap &&
    aliveEnemies.length === 0 &&
    state.mapClearTimeSec > 4.0 &&
    mem.portalLockTimer <= 0
  ) {
    const nextHop = findNextMapToward(maps, state.currentMapId, nextUnvisitedMap.id);
    if (nextHop !== null) {
      targetPortal = validPortals.find((p) => p.dstMap === nextHop) || null;
    }
  } else if (
    !nextUnvisitedMap &&
    activeQuest &&
    activeQuest.targetMap !== state.currentMapId &&
    mem.portalLockTimer <= 0
  ) {
    const nextHop = findNextMapToward(maps, state.currentMapId, activeQuest.targetMap);
    if (nextHop !== null) {
      targetPortal = validPortals.find((p) => p.dstMap === nextHop) || null;
    }
  }

  if (targetPortal) {
    const dPortal = Math.hypot(targetPortal.x - hero.x, targetPortal.y - hero.y);
    // Match INTERACT's radius so the bot does not circle the exact portal center.
    if (dPortal <= 1.25) {
      mem.portalLockTimer = 2.5;
      mem.humanPauseTimer = 0.25;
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
    const tag = `portal:${targetPortal.dstMap}`;
    const step = followGoal(tag, targetPortal.x, targetPortal.y, 1500);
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

  // 11. MAP EXPLORATION
  if (!mem.exploreGoal || Math.hypot(mem.exploreGoal[0] - hero.x, mem.exploreGoal[1] - hero.y) < 1.2) {
    mem.exploreGoal = findNearestUnexploredCell(state, map, mem);
  }

  if (mem.exploreGoal) {
    const tag = `explore:${mem.exploreGoal[0]},${mem.exploreGoal[1]}`;
    const step = followGoal(tag, mem.exploreGoal[0], mem.exploreGoal[1], 1200);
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

  // The reachable area is fully explored. Never wander without a target.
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
