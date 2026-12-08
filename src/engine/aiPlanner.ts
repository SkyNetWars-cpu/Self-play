/**
 * Tactical planning shared by the hero bot and the companion.
 *
 * Everything here is derived from the engine's real combat formulas
 * (damageEnemy / enemy attacks in stepSimulation / recomputeHeroStats), so the
 * bots judge danger and item value the same way the game resolves them:
 *  - map threat: how much HP a fight on that map costs, how hard one hit lands;
 *  - safe routing: only walk through maps the party can survive;
 *  - destination choice: hubs for supplies, quest maps, unexplored maps in order
 *    of difficulty, otherwise the best grinding ground;
 *  - loadout value: "damage dealt before dying" against the map's monsters,
 *    used to pick runes and gear for each character's actual stats.
 */
import { GameDatabase, HeroState, MapData, MonsterDef } from '../types/game';
import { HUB_MAP_IDS, monsterStatsForMap, recomputeHeroStats, selectMonstersForMap } from './rpgEngine';

// Timings mirrored from the engine.
export const HERO_ATTACK_INTERVAL = 0.42; // hero.attackCooldown after ATTACK
export const ALLY_ATTACK_INTERVAL = 0.5; // companion.attackTimer after a melee hit
const ENEMY_ATTACK_INTERVAL = 1.35;
const BOSS_ATTACK_INTERVAL = 1.05;
const POTION_COOLDOWN = 2.3;
/** Skills (novas, lances, titan buff) add roughly this much on top of melee damage. */
const SKILL_DAMAGE_FACTOR = 1.3;

export interface CombatProfile {
  atk: number;
  def: number;
  maxHp: number;
  maxMp: number;
  critChance: number;
  lifesteal: number;
  moveSpeedBonus: number;
  attackInterval: number;
  level: number;
}

export interface MonsterStats {
  hp: number;
  atk: number;
  def: number;
  xp: number;
  isBoss: boolean;
}

export function profileOf(actor: HeroState, attackInterval = HERO_ATTACK_INTERVAL): CombatProfile {
  return {
    atk: actor.atk,
    def: actor.def,
    maxHp: Math.max(1, actor.maxHp),
    maxMp: actor.maxMp,
    critChance: actor.critChance,
    lifesteal: actor.lifesteal,
    moveSpeedBonus: actor.moveSpeedBonus || 0,
    attackInterval,
    level: actor.level,
  };
}

/** Damage per hit the profile lands on a target with the given defence (incl. average crit). */
export function hitDamage(p: CombatProfile, targetDef: number): number {
  const crit = Math.min(1, Math.max(0, p.critChance) / 100);
  return Math.max(4, p.atk - targetDef * 0.42) * (1 + crit * 0.65);
}

/** Damage per hit a monster lands on the profile. */
export function enemyHitDamage(enemyAtk: number, p: CombatProfile): number {
  return Math.max(2, enemyAtk - p.def * 0.55);
}

export interface DuelResult {
  /** seconds to kill the monster */
  ttk: number;
  /** HP the profile loses while doing it (after lifesteal) */
  taken: number;
  /** single enemy hit as a fraction of max HP */
  oneHit: number;
}

/** One monster vs. the profile, optionally helped by a partner who splits aggro and adds damage. */
export function duel(p: CombatProfile, m: MonsterStats, partner: CombatProfile | null = null): DuelResult {
  const hit = hitDamage(p, m.def);
  const dps = (hit / p.attackInterval) * SKILL_DAMAGE_FACTOR;
  const partnerDps = partner ? (hitDamage(partner, m.def) / partner.attackInterval) * SKILL_DAMAGE_FACTOR : 0;
  const ttk = m.hp / Math.max(1, dps + partnerDps);
  const eHit = enemyHitDamage(m.atk, p);
  const eDps = eHit / (m.isBoss ? BOSS_ATTACK_INTERVAL : ENEMY_ATTACK_INTERVAL);
  // Monsters hit whichever actor is closer; with a partner the profile tanks about half the time.
  const share = partner ? 0.55 : 1;
  const leech = (hit / p.attackInterval) * (p.lifesteal / 100) * ttk;
  const taken = Math.max(eDps * ttk * share * 0.15, eDps * ttk * share - leech * 0.8);
  return { ttk, taken, oneHit: eHit / p.maxHp };
}

// ---------------------------------------------------------------------------
// Map threat
// ---------------------------------------------------------------------------
export type ThreatLevel = 'TRIVIAL' | 'SAFE' | 'HARD' | 'DEADLY';

export interface MapThreat {
  mapId: number;
  level: ThreatLevel;
  /** HP fraction lost per regular kill */
  killRisk: number;
  /** HP fraction lost fighting a typical pack of two */
  packRisk: number;
  /** strongest regular hit as a fraction of max HP */
  oneHit: number;
  /** HP fraction lost fighting the boss alone (0 if no boss) */
  bossRisk: number;
  /** expected XP per minute of continuous fighting */
  xpPerMin: number;
}

const monsterCache = new Map<number, { regulars: MonsterStats[]; bosses: MonsterStats[] }>();

export function monstersOnMap(db: GameDatabase, mapId: number): { regulars: MonsterStats[]; bosses: MonsterStats[] } {
  const cached = monsterCache.get(mapId);
  if (cached && monsterCache.size < 512) return cached;
  const pool = selectMonstersForMap(mapId, db);
  const toStats = (d: MonsterDef): MonsterStats => ({ ...monsterStatsForMap(d, mapId), isBoss: d.isBoss });
  const regulars = pool.filter((m) => !m.isBoss).map(toStats);
  const bosses = pool.filter((m) => m.isBoss).map(toStats);
  const result = { regulars: regulars.length > 0 ? regulars : bosses, bosses };
  monsterCache.set(mapId, result);
  return result;
}

/** HP fraction a character can afford to lose in one engagement, counting potions it can drink mid-fight. */
export function hpBudget(potions: number): number {
  return 0.55 + 0.4 * Math.min(2, Math.max(0, potions));
}

export function assessMapThreat(
  db: GameDatabase,
  mapId: number,
  actor: CombatProfile,
  partner: CombatProfile | null,
  potions: number
): MapThreat {
  const { regulars, bosses } = monstersOnMap(db, mapId);
  if (regulars.length === 0) {
    return { mapId, level: 'TRIVIAL', killRisk: 0, packRisk: 0, oneHit: 0, bossRisk: 0, xpPerMin: 0 };
  }
  let riskSum = 0;
  let oneHit = 0;
  let xpRate = 0;
  for (const m of regulars) {
    const r = duel(actor, m, partner);
    riskSum += r.taken / actor.maxHp;
    oneHit = Math.max(oneHit, r.oneHit);
    xpRate += m.xp / (r.ttk + 3.5);
  }
  const killRisk = riskSum / regulars.length;
  // Two monsters aggro together: the first hits for the whole fight, the second for half of it.
  const packRisk = killRisk * 3;
  let bossRisk = 0;
  for (const b of bosses) {
    const r = duel(actor, b, partner);
    bossRisk = Math.max(bossRisk, r.taken / actor.maxHp);
  }
  const budget = hpBudget(potions);
  let level: ThreatLevel;
  if (oneHit >= 0.34 || packRisk > budget * 1.25 || bossRisk > budget * 3) level = 'DEADLY';
  else if (oneHit >= 0.2 || packRisk > budget * 0.7) level = 'HARD';
  else if (packRisk < 0.05) level = 'TRIVIAL';
  else level = 'SAFE';
  return {
    mapId,
    level,
    killRisk,
    packRisk,
    oneHit,
    bossRisk,
    xpPerMin: (xpRate / regulars.length) * 60,
  };
}

/** Risk of a single living enemy right now, as a fraction of the actor's current max HP. */
export function enemyRisk(
  actor: CombatProfile,
  enemy: { hp: number; atk: number; def: number; isBoss: boolean; xp?: number },
  partner: CombatProfile | null
): DuelResult {
  return duel(actor, { hp: enemy.hp, atk: enemy.atk, def: enemy.def, xp: enemy.xp ?? 0, isBoss: enemy.isBoss }, partner);
}

// ---------------------------------------------------------------------------
// Map graph and routing
// ---------------------------------------------------------------------------
export function isPlayableMap(map: MapData | undefined): map is MapData {
  return Boolean(map && map.id >= 1 && map.walk?.some((row) => row.some((tile) => tile === 1)));
}

export function mapNeighbors(maps: MapData[], mapId: number): number[] {
  const map = maps[mapId];
  if (!map) return [];
  const out: number[] = [];
  for (const p of map.portals) {
    const dst = p[1];
    if (dst >= 1 && dst < maps.length && !out.includes(dst) && isPlayableMap(maps[dst])) out.push(dst);
  }
  return out;
}

export interface MapRoute {
  hops: number;
  /** maps to walk through, excluding the start, ending at the destination */
  path: number[];
}

/**
 * BFS over portals. Every map on the way (and the destination) must satisfy
 * `passable`; the start map is always allowed.
 */
export function routesFrom(
  maps: MapData[],
  fromMapId: number,
  passable: (mapId: number) => boolean
): Map<number, MapRoute> {
  const routes = new Map<number, MapRoute>();
  const queue: number[] = [fromMapId];
  const parent = new Map<number, number>([[fromMapId, -1]]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of mapNeighbors(maps, cur)) {
      if (parent.has(next) || !passable(next)) continue;
      parent.set(next, cur);
      const path: number[] = [next];
      let p = cur;
      while (p !== fromMapId && p !== -1) {
        path.unshift(p);
        p = parent.get(p)!;
      }
      routes.set(next, { hops: path.length, path });
      queue.push(next);
    }
  }
  return routes;
}

// ---------------------------------------------------------------------------
// Destination choice
// ---------------------------------------------------------------------------
export type DestinationReason = 'SUPPLIES' | 'QUEST_TURN_IN' | 'QUEST' | 'EXPLORE' | 'GRIND' | 'RETREAT' | 'REGROUP';

export interface DestinationPlan {
  targetMap: number;
  nextHop: number;
  reason: DestinationReason;
  threat: MapThreat;
}

export interface DestinationQuery {
  maps: MapData[];
  db: GameDatabase;
  fromMapId: number;
  actor: CombatProfile;
  partner: CombatProfile | null;
  potions: number;
  visited: readonly number[];
  questTargetMap: number | null;
  wantHub: 'SUPPLIES' | 'QUEST_TURN_IN' | null;
  /** maps to stay away from for now (e.g. where the hero just died) */
  avoid: ReadonlySet<number>;
  /** current map is cleared, so staying yields nothing */
  currentCleared: boolean;
}

export function planDestination(q: DestinationQuery): DestinationPlan | null {
  const threatCache = new Map<number, MapThreat>();
  const threat = (id: number): MapThreat => {
    let t = threatCache.get(id);
    if (!t) {
      t = assessMapThreat(q.db, id, q.actor, q.partner, q.potions);
      threatCache.set(id, t);
    }
    return t;
  };
  // Walking through a map is fine unless its monsters can kill the party; staying requires SAFE.
  const passable = (id: number) => !q.avoid.has(id) && threat(id).level !== 'DEADLY';
  const comfortable = (id: number) => {
    const lvl = threat(id).level;
    return lvl === 'SAFE' || lvl === 'TRIVIAL';
  };
  const routes = routesFrom(q.maps, q.fromMapId, passable);
  // A map is a trap if, once inside, the party cannot get back out to any other survivable map
  // (one-way portals into dead ends). Hubs and the map we stand on are never traps.
  const trapCache = new Map<number, boolean>();
  const isTrap = (id: number): boolean => {
    if (id === q.fromMapId || HUB_MAP_IDS.includes(id)) return false;
    if (!trapCache.has(id)) {
      const out = routesFrom(q.maps, id, passable);
      trapCache.set(id, ![...out.keys()].some((x) => x !== id && comfortable(x)));
    }
    return trapCache.get(id)!;
  };
  const plan = (id: number, reason: DestinationReason): DestinationPlan | null => {
    if (id === q.fromMapId) return null;
    if (reason !== 'RETREAT' && isTrap(id)) return null;
    const r = routes.get(id);
    return r ? { targetMap: id, nextHop: r.path[0], reason, threat: threat(id) } : null;
  };
  const nearest = (ids: number[]): number | null =>
    ids
      .filter((id) => routes.has(id))
      .sort((a, b) => routes.get(a)!.hops - routes.get(b)!.hops || threat(a).packRisk - threat(b).packRisk)[0] ?? null;

  // 1. Merchant / quest giver: nearest hub the party can survive in.
  if (q.wantHub) {
    if (HUB_MAP_IDS.includes(q.fromMapId) && threat(q.fromMapId).level !== 'DEADLY') return null;
    const hub = nearest(HUB_MAP_IDS.filter((id) => comfortable(id) || threat(id).level === 'HARD'));
    if (hub !== null) return plan(hub, q.wantHub);
  }

  // 2. Escape a map that has become too dangerous.
  if (threat(q.fromMapId).level === 'DEADLY' || q.avoid.has(q.fromMapId)) {
    const safest = [...routes.keys()]
      .filter(comfortable)
      .sort((a, b) => routes.get(a)!.hops - routes.get(b)!.hops || threat(a).packRisk - threat(b).packRisk)[0];
    if (safest !== undefined) return plan(safest, 'RETREAT');
  }

  // 3. Active quest map, once it is safe for the party.
  if (q.questTargetMap !== null && q.questTargetMap !== q.fromMapId && comfortable(q.questTargetMap)) {
    const p = plan(q.questTargetMap, 'QUEST');
    if (p) return p;
  }

  if (!q.currentCleared) return null;

  // 4. Explore new maps in order of difficulty: easiest first, nearer first among equals.
  //    Unreachable or dangerous maps wait until the party is stronger — no skipping ahead.
  const unexplored = [...routes.keys()].filter((id) => !q.visited.includes(id) && comfortable(id) && !isTrap(id));
  if (unexplored.length > 0) {
    const pick = unexplored.sort((a, b) => {
      const ra = threat(a).packRisk + routes.get(a)!.hops * 0.04;
      const rb = threat(b).packRisk + routes.get(b)!.hops * 0.04;
      return ra - rb;
    })[0];
    return plan(pick, 'EXPLORE');
  }

  // 5. Grind: best XP per minute among comfortable maps, discounted by travel.
  // The current map is already cleared, so staying here gives nothing until respawn: go elsewhere.
  // With the partner alongside, HARD maps are also fair game for grinding.
  const grindable = (id: number) => id !== q.fromMapId && !isTrap(id) && (comfortable(id) || (q.partner !== null && threat(id).level === 'HARD'));
  const grind = [...routes.keys()]
    .filter(grindable)
    .map((id) => ({ id, score: threat(id).xpPerMin / (1 + routes.get(id)!.hops * 0.35) }))
    .sort((a, b) => b.score - a.score)[0];
  if (grind) return plan(grind.id, 'GRIND');
  // 6. Dead end (e.g. one-way portal into a cleared map): step to the least dangerous passable map
  //    rather than wandering an empty map forever.
  const fallback = [...routes.keys()]
    .filter((id) => id !== q.fromMapId)
    .sort((a, b) => threat(a).packRisk + routes.get(a)!.hops * 0.1 - (threat(b).packRisk + routes.get(b)!.hops * 0.1))[0];
  if (fallback !== undefined) return plan(fallback, 'GRIND');
  // 7. Trapped (every exit is deadly): dash to the portal leading to the nearest survivable map,
  //    choosing the crossing with the lowest one-hit risk. Better than idling forever.
  const anyRoutes = routesFrom(q.maps, q.fromMapId, () => true);
  const escape = [...anyRoutes.keys()]
    .filter((id) => id !== q.fromMapId && comfortable(id))
    .sort((a, b) => anyRoutes.get(a)!.hops - anyRoutes.get(b)!.hops || threat(anyRoutes.get(a)!.path[0]).oneHit - threat(anyRoutes.get(b)!.path[0]).oneHit)[0];
  if (escape !== undefined) {
    const r = anyRoutes.get(escape)!;
    return { targetMap: escape, nextHop: r.path[0], reason: 'RETREAT', threat: threat(escape) };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Loadout evaluation (runes and gear)
// ---------------------------------------------------------------------------
export interface ReferenceEnemy {
  hp: number;
  atk: number;
  def: number;
}

/** Average regular monster of a map; the yardstick for item value. */
export function referenceEnemy(db: GameDatabase, mapId: number): ReferenceEnemy {
  const { regulars } = monstersOnMap(db, Math.max(1, mapId));
  if (regulars.length === 0) return { hp: 200, atk: 30, def: 20 };
  const n = regulars.length;
  return {
    hp: regulars.reduce((s, m) => s + m.hp, 0) / n,
    atk: regulars.reduce((s, m) => s + m.atk, 0) / n,
    def: regulars.reduce((s, m) => s + m.def, 0) / n,
  };
}

/**
 * Damage the profile deals before it would die to a steady stream of reference
 * enemies (DPS × survival time). Higher is better; it rewards attack and
 * defence in proportion to what the current enemies actually make them worth.
 */
export function combatValue(p: CombatProfile, ref: ReferenceEnemy): number {
  const hit = hitDamage(p, ref.def);
  const meleeDps = hit / p.attackInterval;
  // Mana converts into skill casts over a ~25 s engagement window.
  const spellDps = (Math.max(0, p.maxMp) / 30) * (p.atk * 1.15 + 70) / 25;
  const dps = meleeDps + spellDps;
  const incoming = enemyHitDamage(ref.atk, p) / ENEMY_ATTACK_INTERVAL;
  const leech = meleeDps * (p.lifesteal / 100);
  const net = Math.max(incoming * 0.15, incoming - leech);
  const survival = p.maxHp / net;
  return dps * survival * (1 + Math.min(50, p.moveSpeedBonus) * 0.002);
}

type Equipment = HeroState['equipment'];

/** Value of the actor with a hypothetical equipment/rune set (actor is not modified). */
export function loadoutValue(
  actor: HeroState,
  db: GameDatabase,
  ref: ReferenceEnemy,
  attackInterval: number,
  override: { equipment?: Equipment; runes?: (number | null)[] } = {}
): number {
  const clone: HeroState = {
    ...actor,
    equipment: { ...(override.equipment ?? actor.equipment) },
    runes: [...(override.runes ?? actor.runes)],
    titanPowerTimer: 0,
  };
  recomputeHeroStats(clone, db);
  return combatValue(profileOf(clone, attackInterval), ref);
}

/**
 * Best set of unique runes (one of each kind, like the socket rule) from `pool`,
 * keeping already-socketed runes in their sockets. Greedy fill, then a swap pass.
 */
export function optimizeRunes(
  actor: HeroState,
  db: GameDatabase,
  ref: ReferenceEnemy,
  attackInterval: number,
  pool: number[]
): { runes: (number | null)[]; value: number } {
  const slots = actor.runes.length;
  const unique = [...new Set(pool)].filter((id) => db.items[id] && db.items[id].cat === 7 && actor.level >= db.items[id].reqLevel);
  const valueOf = (set: number[]) => loadoutValue(actor, db, ref, attackInterval, { runes: padRunes(set, slots) });

  let chosen: number[] = [];
  let best = valueOf(chosen);
  for (let k = 0; k < slots; k++) {
    let pick = -1;
    let pickValue = best;
    for (const id of unique) {
      if (chosen.includes(id)) continue;
      const v = valueOf([...chosen, id]);
      if (v > pickValue + 1e-9) {
        pickValue = v;
        pick = id;
      }
    }
    if (pick === -1) break;
    chosen = [...chosen, pick];
    best = pickValue;
  }
  for (let pass = 0; pass < 2; pass++) {
    let improved = false;
    for (let i = 0; i < chosen.length; i++) {
      for (const id of unique) {
        if (chosen.includes(id)) continue;
        const trial = chosen.slice();
        trial[i] = id;
        const v = valueOf(trial);
        if (v > best * 1.0005) {
          chosen = trial;
          best = v;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
  // Keep runes that stay in the set in their current sockets.
  const result: (number | null)[] = new Array(slots).fill(null);
  const remaining = chosen.slice();
  actor.runes.forEach((id, idx) => {
    if (id != null && remaining.includes(id)) {
      result[idx] = id;
      remaining.splice(remaining.indexOf(id), 1);
    }
  });
  for (let idx = 0; idx < slots && remaining.length > 0; idx++) {
    if (result[idx] == null) result[idx] = remaining.shift()!;
  }
  return { runes: result, value: best };
}

function padRunes(set: number[], slots: number): (number | null)[] {
  const out: (number | null)[] = set.slice(0, slots);
  while (out.length < slots) out.push(null);
  return out;
}
