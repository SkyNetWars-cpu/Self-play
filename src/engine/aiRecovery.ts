import { HumanBotMemory } from './humanBot';
import { MapData, SimulationState } from '../types/game';
import { computeReachableMask, findNearestWalkable, isWalkable } from './pathfinding';

interface IdleWatch {
  idleSeconds: number;
  cooldown: number;
  x: number;
  y: number;
  mapId: number;
}

const idleWatches = new WeakMap<HumanBotMemory, IdleWatch>();
const companionRouteChecks = new WeakMap<object, number>();

/**
 * Recovers the autonomous hero when its planner repeatedly reports IDLE_THINK.
 * Reopens a small area around the hero so exploration can select a fresh goal.
 */
export function resetBrainIfIdle(
  state: SimulationState,
  maps: MapData[],
  memory: HumanBotMemory,
  dt: number
): void {
  const hero = state.hero;
  const map = maps[state.currentMapId];
  if (!map || state.phase !== 'PLAYING') return;

  let watch = idleWatches.get(memory);
  if (!watch || watch.mapId !== state.currentMapId) {
    watch = {
      idleSeconds: 0,
      cooldown: 0,
      x: hero.x,
      y: hero.y,
      mapId: state.currentMapId,
    };
    idleWatches.set(memory, watch);
  }

  watch.cooldown = Math.max(0, watch.cooldown - dt);
  const moved = Math.hypot(hero.x - watch.x, hero.y - watch.y);
  watch.x = hero.x;
  watch.y = hero.y;

  const nearbyEnemy = state.enemies.some(
    (enemy) => enemy.hp > 0 && Math.hypot(enemy.x - hero.x, enemy.y - hero.y) <= 3.5
  );
  const isIdle = state.botIntent.state === 'IDLE_THINK' &&
    state.botIntent.lastKey === 'NONE' &&
    !nearbyEnemy;

  if (!isIdle || moved > 0.22) {
    watch.idleSeconds = 0;
    return;
  }

  watch.idleSeconds += dt;
  if (watch.idleSeconds < 2.4 || watch.cooldown > 0) return;

  // Re-open nearby explored cells. The normal fog-reveal code will mark them
  // explored again as the hero walks through, preventing permanent fog changes.
  const explored = state.exploredCells[map.id] || [];
  state.exploredCells[map.id] = explored.filter((cell) => {
    const [x, y] = cell.split(',').map(Number);
    return !Number.isFinite(x) || !Number.isFinite(y) ||
      Math.hypot(x - hero.x, y - hero.y) > 8.5;
  });

  memory.cachedGoalTag = '';
  memory.cachedPath = [];
  memory.exploreGoal = null;
  memory.repathTimer = 0;
  memory.humanPauseTimer = 0;
  memory.unreachableUntil.clear();
  memory.progressGoalTag = '';
  memory.progressBestDistance = Infinity;
  memory.noProgressTimer = 0;
  memory.moveIntentTime = 0;
  memory.reversalCount = 0;
  memory.lastMoveKey = 'NONE';
  memory.lastGoalTag = '';

  watch.idleSeconds = 0;
  watch.cooldown = 4.5;
  state.botIntent.thought = 'Сброс навигации: повторно исследую ближайшую область';
}

/**
 * Keeps the companion on the hero's current map and repairs stale save positions.
 */
export function repairCompanionPosition(
  state: SimulationState,
  maps: MapData[]
): void {
  const companion = state.companion;
  const ally = companion?.hero;
  const map = maps[state.currentMapId];
  if (!companion || !ally || !map) return;

  const mapChanged = companion.lastMapId !== state.currentMapId;
  const invalidTile = !isWalkable(map, ally.x, ally.y);
  const detached = Math.hypot(ally.x - state.hero.x, ally.y - state.hero.y) > 12;

  let disconnected = false;
  const lastCheck = companionRouteChecks.get(companion) ?? -Infinity;
  if (!mapChanged && !invalidTile && !detached && state.elapsedSec - lastCheck >= 1.25) {
    companionRouteChecks.set(companion, state.elapsedSec);
    const reachable = computeReachableMask(map, state.hero.x, state.hero.y);
    const ax = Math.round(ally.x);
    const ay = Math.round(ally.y);
    disconnected = reachable[ay * map.w + ax] !== 1;
  }

  if (!mapChanged && !invalidTile && !detached && !disconnected) return;

  const [x, y] = findNearestWalkable(map, state.hero.x - 1, state.hero.y);
  ally.x = x;
  ally.y = y;
  ally.animState = 'IDLE';
  ally.animTimer = 0;
  companion.path = [];
  companion.repathTimer = 0;
  companion.lastMapId = state.currentMapId;
}
