import {
  AdaptiveTactic,
  Direction,
  EnemyEntity,
  GameDatabase,
  HeroState,
  ItemDef,
  LogEntry,
  LootDrop,
  MapData,
  MonsterDef,
  NpcEntity,
  PortalPoint,
  ResourceNode,
  SimulationState,
  VirtualKey,
} from '../types/game';
import { soundFx } from './audio';
import {
  computeReachableMask,
  findNearestReachable,
  findNearestWalkable,
  findPathAStarFull,
  isWalkable,
} from './pathfinding';
import { buildRouteNetwork } from './routePlanner';

let uidCounter = 1;
export function nextUid(prefix: string): string {
  uidCounter += 1;
  return `${prefix}_${uidCounter}`;
}

/** Call after restoring a save: moves uidCounter past every id already in the state. */
export function syncUidCounter(state: SimulationState): void {
  let max = uidCounter;
  const scan = (id?: string) => {
    if (!id) return;
    const n = Number(id.slice(id.lastIndexOf('_') + 1));
    if (Number.isFinite(n) && n > max) max = n;
  };
  state.logs?.forEach((l) => scan(l.id));
  state.enemies?.forEach((e) => scan(e.uid));
  state.drops?.forEach((d) => scan(d.uid));
  state.resources?.forEach((r) => scan(r.uid));
  state.npcs?.forEach((n) => scan(n.uid));
  state.effects?.forEach((f) => scan(f.id));
  state.floatingTexts?.forEach((f) => scan(f.id));
  state.hero?.inventory?.forEach((i) => scan(i.uid));
  state.companion?.hero?.inventory?.forEach((i) => scan(i.uid));
  uidCounter = max;
}

// Authentic J2ME direction order: 0=UP, 1=LEFT, 2=DOWN, 3=RIGHT
export function dirFromDelta(dx: number, dy: number): Direction {
  if (Math.abs(dy) >= Math.abs(dx)) {
    return dy < 0 ? 0 : 2;
  }
  return dx < 0 ? 1 : 3;
}

export function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function pushLog(
  state: SimulationState,
  category: LogEntry['category'],
  message: string
): void {
  const entry: LogEntry = {
    id: nextUid('log'),
    timeStr: formatTime(state.elapsedSec),
    category,
    message,
  };
  state.logs = [entry, ...state.logs].slice(0, 80);
}

export function itemPowerScore(item: ItemDef): number {
  return (
    item.atk * 2.2 +
    item.def * 1.8 +
    item.str * 2.5 +
    item.agi * 2.0 +
    item.hp * 0.14 +
    item.mp * 0.08 +
    item.lifesteal * 4.5 +
    (item.critBonus || 0) * 2.0 +
    (item.moveSpeedBonus || 0) * 1.5
  );
}

export function recomputeHeroStats(hero: HeroState, db: GameDatabase): void {
  const passiveArmorLvl = hero.skillLevels[6] || 0;
  const passivePotentialLvl = hero.skillLevels[7] || 0;
  const passivePowerLvl = hero.skillLevels[8] || 0;
  const passiveAgiLvl = hero.skillLevels[9] || 0;
  const passiveMindLvl = hero.skillLevels[10] || 0;
  const passiveBladeLvl = hero.skillLevels[12] || 0;

  // Passive skill values come from the original skill database descriptions.
  // Intelligence is represented by maximum mana (3 MP per INT point).
  const potentialStat = db.skills[7]?.dmg ?? 2;
  const powerStat = db.skills[8]?.dmg ?? 6;
  const agilityStat = db.skills[9]?.dmg ?? 6;
  const intelligenceStat = db.skills[10]?.dmg ?? 6;
  const armorPercent = db.skills[6]?.dmg ?? 20;

  let bonusHp = 0;
  let bonusMp = (passivePotentialLvl * potentialStat + passiveMindLvl * intelligenceStat) * 3;
  let bonusStr = passivePotentialLvl * potentialStat + passivePowerLvl * powerStat;
  let bonusAgi = passivePotentialLvl * potentialStat + passiveAgiLvl * agilityStat;
  let bonusAtk = 0;
  let bonusDef = 0;
  let lifesteal = 0;
  let bonusCritChance = 0;
  let bonusMoveSpeed = 0;

  const equippedIds = [
    hero.equipment.weapon,
    hero.equipment.helm,
    hero.equipment.armor,
    hero.equipment.boots,
    hero.equipment.belt,
    hero.equipment.amulet,
    ...hero.runes,
  ];

  for (const id of equippedIds) {
    if (id == null) continue;
    const item = db.items[id];
    if (!item) continue;
    bonusHp += item.hp;
    bonusMp += item.mp;
    bonusStr += item.str;
    bonusAgi += item.agi;
    bonusAtk += item.atk;
    bonusDef += item.def;
    lifesteal += item.lifesteal;
    bonusCritChance += item.critBonus || 0;
    bonusMoveSpeed += item.moveSpeedBonus || 0;
  }

  const totalStr = hero.baseStr + bonusStr;
  const totalAgi = hero.baseAgi + bonusAgi;

  const prevMaxHp = hero.maxHp || 180;
  const prevMaxMp = hero.maxMp || 90;

  hero.maxHp = Math.max(140, 150 + (hero.level - 1) * 32 + totalStr * 4 + bonusHp);
  hero.maxMp = Math.max(70, 75 + (hero.level - 1) * 14 + bonusMp);

  const rawAtk = 15 + hero.level * 3 + Math.floor(totalStr * 1.6) + Math.floor(totalAgi * 0.6) + bonusAtk;
  const rawDef = 6 + hero.level * 1.5 + Math.floor(totalAgi * 0.7) + bonusDef;
  const armoredDef = rawDef * (1 + (passiveArmorLvl * armorPercent) / 100);

  const titanAttackMultiplier = 1 + ((db.skills[1]?.dmg ?? 75) / 100);
  hero.atk = Math.round(rawAtk * (hero.titanPowerTimer > 0 ? titanAttackMultiplier : 1));
  hero.def = Math.round(armoredDef);
  hero.critChance = Math.min(100, Math.round(8 + totalAgi * 0.45 + passiveBladeLvl * (db.skills[12]?.dmg ?? 5) + bonusCritChance));
  hero.lifesteal = Math.min(35, lifesteal);
  hero.moveSpeedBonus = Math.min(50, bonusMoveSpeed);

  if (hero.maxHp > prevMaxHp) {
    hero.hp = Math.min(hero.maxHp, hero.hp + (hero.maxHp - prevMaxHp));
  } else {
    hero.hp = Math.min(hero.maxHp, hero.hp);
  }
  if (hero.maxMp > prevMaxMp) {
    hero.mp = Math.min(hero.maxMp, hero.mp + (hero.maxMp - prevMaxMp));
  } else {
    hero.mp = Math.min(hero.maxMp, hero.mp);
  }
}

function getSlotKeyForCat(cat: number): keyof HeroState['equipment'] | null {
  switch (cat) {
    case 1:
      return 'weapon';
    case 2:
      return 'helm';
    case 3:
      return 'armor';
    case 4:
      return 'boots';
    case 5:
      return 'belt';
    case 6:
      return 'amulet';
    default:
      return null;
  }
}

export function addInventoryItem(hero: HeroState, itemId: number, qty = 1): void {
  const existing = hero.inventory.find((i) => i.itemId === itemId);
  if (existing) {
    existing.qty += qty;
  } else {
    hero.inventory.push({ uid: nextUid('inv'), itemId, qty });
  }
}

export function removeInventoryItem(hero: HeroState, itemId: number, qty = 1): boolean {
  const idx = hero.inventory.findIndex((i) => i.itemId === itemId);
  if (idx === -1 || hero.inventory[idx].qty < qty) return false;
  hero.inventory[idx].qty -= qty;
  if (hero.inventory[idx].qty <= 0) {
    hero.inventory.splice(idx, 1);
  }
  return true;
}

export function equipBestFromInventory(state: SimulationState, db: GameDatabase): boolean {
  const { hero } = state;
  let changed = false;

  for (const inv of [...hero.inventory]) {
    const item = db.items[inv.itemId];
    if (!item || item.cat < 1 || item.cat > 6) continue;
    if (hero.level < item.reqLevel) continue;
    const slotKey = getSlotKeyForCat(item.cat);
    if (!slotKey) continue;

    const currentId = hero.equipment[slotKey];
    const currentScore = currentId != null && db.items[currentId] ? itemPowerScore(db.items[currentId]) : -1;
    const newScore = itemPowerScore(item);

    if (newScore > currentScore) {
      if (removeInventoryItem(hero, item.id, 1)) {
        if (currentId != null) addInventoryItem(hero, currentId, 1);
        hero.equipment[slotKey] = item.id;
        changed = true;
        pushLog(state, 'LOOT', `Надето: ${item.name} (+${item.atk} АТК / +${item.def} ЗАЩ)`);
      }
    }
  }

  for (const inv of [...hero.inventory]) {
    const item = db.items[inv.itemId];
    if (!item || item.cat !== 7) continue;
    if (hero.level < item.reqLevel) continue;

    const emptySocket = hero.runes.findIndex((r) => r === null);
    if (emptySocket !== -1) {
      if (removeInventoryItem(hero, item.id, 1)) {
        hero.runes[emptySocket] = item.id;
        changed = true;
        pushLog(state, 'LOOT', `Руна вставлена в гнездо ${emptySocket + 1}: ${item.name}`);
      }
      continue;
    }

    let weakestIdx = -1;
    let weakestScore = Infinity;
    hero.runes.forEach((rId, idx) => {
      const rScore = rId != null && db.items[rId] ? itemPowerScore(db.items[rId]) : 0;
      if (rScore < weakestScore) {
        weakestScore = rScore;
        weakestIdx = idx;
      }
    });
    if (weakestIdx !== -1 && itemPowerScore(item) > weakestScore + 4) {
      const oldId = hero.runes[weakestIdx];
      if (removeInventoryItem(hero, item.id, 1)) {
        if (oldId != null) addInventoryItem(hero, oldId, 1);
        hero.runes[weakestIdx] = item.id;
        changed = true;
        pushLog(state, 'LOOT', `Руна усилена: ${item.name}`);
      }
    }
  }

  if (changed) {
    recomputeHeroStats(hero, db);
    soundFx.loot();
  }
  return changed;
}

export function upgradeAdaptiveSkill(
  state: SimulationState,
  db: GameDatabase,
  tactic: AdaptiveTactic
): boolean {
  const { hero } = state;
  if (hero.skillPoints <= 0) return false;

  // Adapt skill choice to current tactical needs
  const order =
    tactic === 'CAUTIOUS'
      ? [13, 6, 2, 7, 11, 3, 14, 15, 0, 1, 4, 5, 10, 9, 8, 12]
      : tactic === 'BERSERK'
      ? [15, 14, 0, 8, 12, 1, 2, 5, 3, 13, 4, 11, 6, 7, 9, 10]
      : [13, 0, 2, 3, 14, 6, 1, 15, 4, 8, 11, 5, 7, 9, 10, 12];

  for (const sIdx of order) {
    const skill = db.skills[sIdx];
    if (!skill) continue;
    const curLvl = hero.skillLevels[sIdx] || 0;
    if (curLvl < 5) {
      hero.skillLevels[sIdx] = curLvl + 1;
      hero.skillPoints -= 1;
      recomputeHeroStats(hero, db);
      pushLog(state, 'SYSTEM', `Изучен навык «${skill.name}» (ур. ${curLvl + 1})`);
      soundFx.levelUp();
      return true;
    }
  }
  return false;
}

export function countPotions(hero: HeroState, db: GameDatabase, kind: 'HP' | 'MP'): number {
  let total = 0;
  for (const inv of hero.inventory) {
    const item = db.items[inv.itemId];
    if (item && item.cat === 8 && (kind === 'HP' ? item.hp > 0 : item.mp > 0)) {
      total += inv.qty;
    }
  }
  return total;
}

export function usePotion(
  state: SimulationState,
  db: GameDatabase,
  kind: 'HP' | 'MP'
): boolean {
  const { hero } = state;
  if (hero.potionCooldown > 0) return false;

  const potions = hero.inventory
    .map((inv) => ({ inv, item: db.items[inv.itemId] }))
    .filter(({ item }) => item && item.cat === 8 && (kind === 'HP' ? item.hp > 0 : item.mp > 0));

  if (potions.length === 0) return false;
  const missing = kind === 'HP' ? hero.maxHp - hero.hp : hero.maxMp - hero.mp;
  const minimumRestore = kind === 'HP' ? hero.maxHp * 0.4 : hero.maxMp * 0.45;
  const restoreAmount = (item: ItemDef) =>
    Math.max(kind === 'HP' ? item.hp : item.mp, minimumRestore);
  potions.sort((a, b) => {
    const restoreA = restoreAmount(a.item);
    const restoreB = restoreAmount(b.item);
    const coversA = restoreA >= missing;
    const coversB = restoreB >= missing;
    if (coversA !== coversB) return coversA ? -1 : 1;
    return coversA ? restoreA - restoreB : restoreB - restoreA;
  });
  const chosen = potions[0];

  if (!removeInventoryItem(hero, chosen.item.id, 1)) return false;

  if (kind === 'HP') {
    const heal = Math.max(chosen.item.hp, Math.round(hero.maxHp * 0.4));
    hero.hp = Math.min(hero.maxHp, hero.hp + heal);
    state.floatingTexts.push({
      id: nextUid('ft'),
      x: hero.x,
      y: hero.y - 0.7,
      text: `+${heal} HP`,
      color: '#34D399',
      ttl: 1.0,
      maxTtl: 1.0,
    });
    state.effects.push({
      id: nextUid('fx'),
      kind: 'HEAL',
      x: hero.x,
      y: hero.y,
      radius: 0.9,
      ttl: 0.55,
      maxTtl: 0.55,
    });
  } else {
    const mana = Math.max(chosen.item.mp, Math.round(hero.maxMp * 0.45));
    hero.mp = Math.min(hero.maxMp, hero.mp + mana);
    state.floatingTexts.push({
      id: nextUid('ft'),
      x: hero.x,
      y: hero.y - 0.7,
      text: `+${mana} MP`,
      color: '#60A5FA',
      ttl: 1.0,
      maxTtl: 1.0,
    });
  }

  hero.potionCooldown = 2.3;
  soundFx.potion();
  return true;
}

export function buyRecommendedSupplies(state: SimulationState, db: GameDatabase): boolean {
  const { hero } = state;
  let traded = false;

  // Sell lower-tier bag equipment
  for (const inv of [...hero.inventory]) {
    const item = db.items[inv.itemId];
    if (!item || item.cat < 1 || item.cat > 6) continue;
    const slotKey = getSlotKeyForCat(item.cat);
    if (!slotKey) continue;
    const equippedId = hero.equipment[slotKey];
    const eqScore = equippedId != null && db.items[equippedId] ? itemPowerScore(db.items[equippedId]) : 0;
    if (itemPowerScore(item) <= eqScore) {
      const sellGold = Math.max(15, Math.round((item.price || 40) * 0.45)) * inv.qty;
      if (removeInventoryItem(hero, item.id, inv.qty)) {
        hero.gold += sellGold;
        traded = true;
      }
    }
  }

  const hpPotions = db.items.filter((it) => it && it.cat === 8 && it.hp > 0 && it.price > 0);
  const mpPotions = db.items.filter((it) => it && it.cat === 8 && it.mp > 0 && it.price > 0);
  const chooseCostEffectivePotion = (potions: ItemDef[], kind: 'HP' | 'MP'): ItemDef | undefined =>
    [...potions]
      .filter((p) => hero.level >= p.reqLevel)
      .sort((a, b) => {
        const valueA = kind === 'HP' ? a.hp : a.mp;
        const valueB = kind === 'HP' ? b.hp : b.mp;
        const efficiencyA = valueA / Math.max(1, a.price);
        const efficiencyB = valueB / Math.max(1, b.price);
        return efficiencyB - efficiencyA || valueB - valueA;
      })[0] || potions[0];

  const hpTarget = chooseCostEffectivePotion(hpPotions, 'HP');
  const mpTarget = chooseCostEffectivePotion(mpPotions, 'MP');

  while (hpTarget && countPotions(hero, db, 'HP') < 7 && hero.gold >= Math.max(30, hpTarget.price)) {
    hero.gold -= Math.max(30, hpTarget.price);
    addInventoryItem(hero, hpTarget.id, 1);
    traded = true;
  }
  while (mpTarget && countPotions(hero, db, 'MP') < 5 && hero.gold >= Math.max(30, mpTarget.price)) {
    hero.gold -= Math.max(30, mpTarget.price);
    addInventoryItem(hero, mpTarget.id, 1);
    traded = true;
  }

  // Buy gear upgrade or rune if affordable
  const shopPool = db.items
    .filter(
      (it) =>
        it &&
        ((it.cat >= 1 && it.cat <= 6) || it.cat === 7) &&
        it.price > 0 &&
        hero.level >= it.reqLevel &&
        hero.gold >= it.price + 110
    )
    .sort((a, b) => itemPowerScore(b) - itemPowerScore(a));

  for (const item of shopPool) {
    if (item.cat === 7) {
      const hasEmpty = hero.runes.some((r) => r === null);
      if (hasEmpty) {
        hero.gold -= item.price;
        addInventoryItem(hero, item.id, 1);
        equipBestFromInventory(state, db);
        pushLog(state, 'LOOT', `Куплена руна: ${item.name} (${item.price} зол.)`);
        traded = true;
        break;
      }
      continue;
    }
    const slotKey = getSlotKeyForCat(item.cat);
    if (!slotKey) continue;
    const eqId = hero.equipment[slotKey];
    const eqScore = eqId != null && db.items[eqId] ? itemPowerScore(db.items[eqId]) : 0;
    if (itemPowerScore(item) > eqScore + 4) {
      hero.gold -= item.price;
      addInventoryItem(hero, item.id, 1);
      equipBestFromInventory(state, db);
      pushLog(state, 'LOOT', `Куплено снаряжение: ${item.name} (${item.price} зол.)`);
      traded = true;
      break;
    }
  }

  if (traded) {
    pushLog(state, 'SYSTEM', 'Торговец: припасы и снаряжение обновлены.');
    soundFx.loot();
  }
  return traded;
}

function resolvePortalsForMap(maps: MapData[], mapId: number): PortalPoint[] {
  const map = maps[mapId];
  if (!map) return [];
  const result: PortalPoint[] = [];
  const usedCoords = new Set<string>();

  const claimCoord = (rawX: number, rawY: number): [number, number] => {
    const [wx, wy] = findNearestWalkable(map, rawX, rawY);
    const k = `${wx},${wy}`;
    if (!usedCoords.has(k)) {
      usedCoords.add(k);
      return [wx, wy];
    }
    for (let r = 1; r <= 5; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const nx = wx + dx;
          const ny = wy + dy;
          if (isWalkable(map, nx, ny) && !usedCoords.has(`${nx},${ny}`)) {
            usedCoords.add(`${nx},${ny}`);
            return [nx, ny];
          }
        }
      }
    }
    return [wx, wy];
  };

  const groupCounts = new Map<number, number>();
  for (const p of map.portals) {
    groupCounts.set(p[0], (groupCounts.get(p[0]) || 0) + 1);
  }

  const waypointCenter: [number, number] =
    mapId === 1
      ? findNearestWalkable(map, 6, 15)
      : findNearestWalkable(map, Math.floor(map.w * 0.2), Math.floor(map.h * 0.45));

  for (let i = 0; i < map.portals.length; i++) {
    const [groupIdx, dstMapId, dxHalf, dyHalf] = map.portals[i];
    if (dstMapId < 1 || dstMapId >= maps.length) continue;
    const dstMap = maps[dstMapId];
    const isWaypoint = (groupCounts.get(groupIdx) || 0) > 1;

    let px = Math.floor(map.w / 2);
    let py = Math.floor(map.h / 2);

    const reciprocal = dstMap.portals.find((rp) => rp[1] === mapId);
    if (reciprocal && !isWaypoint) {
      px = Math.floor(reciprocal[2] / 2);
      py = Math.floor(reciprocal[3] / 2);
    } else if (isWaypoint) {
      const offsetAngle = (i * Math.PI) / 3;
      px = Math.round(waypointCenter[0] + Math.cos(offsetAngle) * 2);
      py = Math.round(waypointCenter[1] + Math.sin(offsetAngle) * 2);
    } else if (map.events[groupIdx]) {
      px = map.events[groupIdx][0];
      py = map.events[groupIdx][1];
    } else {
      const edge = i % 4;
      if (edge === 0) {
        px = Math.floor(map.w / 2);
        py = 2;
      } else if (edge === 1) {
        px = Math.floor(map.w / 2);
        py = map.h - 3;
      } else if (edge === 2) {
        px = map.w - 3;
        py = Math.floor(map.h / 2);
      } else {
        px = 2;
        py = Math.floor(map.h / 2);
      }
    }

    const [fx, fy] = claimCoord(px, py);
    const [dstX, dstY] = findNearestWalkable(dstMap, Math.floor(dxHalf / 2), Math.floor(dyHalf / 2));

    result.push({
      x: fx,
      y: fy,
      dstMap: dstMapId,
      dstMapName: dstMap.name,
      dstX,
      dstY,
      isWaypoint,
    });
  }

  return result;
}

function buildEnemyFromDef(def: MonsterDef, x: number, y: number, mapTier: number): EnemyEntity {
  const scale = def.isBoss ? 1.0 : 1 + Math.max(0, mapTier - 1) * 0.03;
  const maxHp = Math.max(45, Math.round(def.hp * scale));
  return {
    uid: nextUid('mob'),
    defId: def.id,
    name: def.name,
    actorId: def.actorId || 47,
    isBoss: def.isBoss,
    x,
    y,
    spawnX: x,
    spawnY: y,
    dir: 2, // Default face down
    hp: maxHp,
    maxHp,
    atk: Math.max(8, Math.round(def.atk * scale)),
    def: Math.max(2, Math.round(def.def * scale)),
    xp: Math.max(9, Math.round(def.xp * scale)),
    gold: Math.max(6, Math.round(def.gold * scale)),
    aggro: false,
    attackCooldown: 0.4 + Math.random() * 0.5,
    stunTimer: 0,
    slowTimer: 0,
    hurtTimer: 0,
    wanderTimer: 1 + Math.random() * 2,
    animPhase: Math.random() * 10,
    attackAnimTimer: 0,
    isMoving: false,
  };
}

function selectMonstersForMap(mapId: number, db: GameDatabase): MonsterDef[] {
  const direct = db.monsters.filter((m) => m.mapHint === mapId);
  if (direct.length > 0) return direct;

  const nonBoss = db.monsters.filter((m) => !m.isBoss);
  const ratio = Math.min(0.95, Math.max(0, (mapId - 1) / 45));
  const centerIdx = Math.floor(ratio * Math.max(1, nonBoss.length - 4));
  const pool = nonBoss.slice(Math.max(0, centerIdx), Math.min(nonBoss.length, centerIdx + 4));

  if (mapId >= 6 && (mapId % 4 === 0 || mapId === 44)) {
    const bosses = db.monsters.filter((m) => m.isBoss);
    if (bosses.length > 0) {
      const bIdx = Math.min(bosses.length - 1, Math.floor((mapId / 45) * bosses.length));
      pool.push(bosses[bIdx]);
    }
  }
  return pool.length > 0 ? pool : db.monsters.slice(0, 3);
}

export function loadMapIntoState(
  state: SimulationState,
  maps: MapData[],
  db: GameDatabase,
  mapId: number,
  spawnX?: number,
  spawnY?: number
): void {
  const safeId = Math.max(1, Math.min(maps.length - 1, mapId));
  const map = maps[safeId];
  if (!map) return;

  state.currentMapId = safeId;
  if (!state.visitedMaps.includes(safeId)) {
    state.visitedMaps.push(safeId);
  }
  state.mapClearTimeSec = 0;

  const defaultX = Math.floor(map.w / 2);
  const defaultY = Math.floor(map.h / 2);
  // Every route into Zapolyarye must land in its main connected area.
  // The old reciprocal portal coordinates could resolve into an isolated ice section.
  const [hx, hy] = safeId === 18
    ? findNearestReachable(
        map,
        computeReachableMask(map, 10, 10),
        spawnX ?? 10,
        spawnY ?? 10
      )
    : findNearestWalkable(map, spawnX ?? defaultX, spawnY ?? defaultY);
  state.hero.x = hx;
  state.hero.y = hy;
  if (state.companion) {
    const [cx, cy] = findNearestReachable(map, reachMaskForCompanion(map, hx, hy), hx - 1, hy);
    state.companion.hero.x = cx;
    state.companion.hero.y = cy;
    state.companion.path = [];
    state.companion.repathTimer = 0;
    state.companion.lastMapId = safeId;
  }
  state.hero.dir = 2;
  state.hero.animState = 'IDLE';
  state.hero.blizzardTimer = 0;
  state.hero.blizzardPulseTimer = 0;

  const reachMask = computeReachableMask(map, hx, hy);

  state.portals = resolvePortalsForMap(maps, safeId).map((p) => {
    const [rx, ry] = findNearestReachable(map, reachMask, p.x, p.y);
    return { ...p, x: rx, y: ry };
  });

  const npcs: NpcEntity[] = [];
  const isHub = [1, 3, 6, 10, 16, 20, 30].includes(safeId);
  if (isHub) {
    const [qx, qy] = findNearestReachable(map, reachMask, Math.max(3, hx - 3), Math.max(3, hy - 1));
    npcs.push({
      uid: nextUid('npc'),
      name: safeId === 1 ? 'Старейшина Вита' : 'Страж Ордена',
      role: 'QUEST',
      x: qx,
      y: qy,
      actorId: 1,
      talked: false,
    });
    const [mx, my] = findNearestReachable(map, reachMask, Math.min(map.w - 4, hx + 4), Math.max(3, hy - 2));
    npcs.push({
      uid: nextUid('npc'),
      name: 'Торговец припасами',
      role: 'MERCHANT',
      x: mx,
      y: my,
      actorId: 2,
      talked: false,
    });
  }
  state.npcs = npcs;

  // Enemies
  const pool = selectMonstersForMap(safeId, db);
  const regularDefs = pool.filter((m) => !m.isBoss);
  const bossDefs = pool.filter((m) => m.isBoss);
  const enemies: EnemyEntity[] = [];

  const candidatePoints: [number, number][] = [];
  for (const ev of map.events) {
    if (ev.length >= 2 && isWalkable(map, ev[0], ev[1]) && reachMask[ev[1] * map.w + ev[0]] === 1) {
      candidatePoints.push([ev[0], ev[1]]);
    }
  }

  const activeQuestForSpawns = db.quests[state.activeQuestIdx];
  const remainingQuestKills =
    activeQuestForSpawns?.targetMap === safeId
      ? Math.max(0, activeQuestForSpawns.killsNeeded - state.questKills)
      : 0;
  const baseEnemyCount = safeId === 1 ? 6 : Math.min(16, Math.max(8, Math.floor((map.w * map.h) / 95)));
  // Quest maps must contain enough enemies to finish the kill objective in one visit.
  const targetEnemyCount = Math.min(16, Math.max(baseEnemyCount, remainingQuestKills));
  const minSpawnDistance = safeId === 1 ? 7.5 : 4.5;
  const occupiedSpawnTiles = new Set(candidatePoints.map(([x, y]) => `${x},${y}`));
  const eligiblePoints = candidatePoints.filter(
    ([x, y]) => Math.hypot(x - hx, y - hy) >= minSpawnDistance
  );
  candidatePoints.length = 0;
  candidatePoints.push(...eligiblePoints);
  let tries = 0;
  while (candidatePoints.length < targetEnemyCount && tries < 1200) {
    tries++;
    const rx = 2 + Math.floor(Math.random() * Math.max(1, map.w - 4));
    const ry = 2 + Math.floor(Math.random() * Math.max(1, map.h - 4));
    const key = `${rx},${ry}`;
    if (
      !occupiedSpawnTiles.has(key) &&
      Math.hypot(rx - hx, ry - hy) >= minSpawnDistance &&
      isWalkable(map, rx, ry) &&
      reachMask[ry * map.w + rx] === 1
    ) {
      occupiedSpawnTiles.add(key);
      candidatePoints.push([rx, ry]);
    }
  }

  // The boss takes the last spawned slot. Comparing against candidatePoints.length
  // skipped the boss whenever the map had more spawn points than targetEnemyCount.
  const spawnCount = Math.min(targetEnemyCount, candidatePoints.length);
  for (let i = 0; i < spawnCount; i++) {
    const [ex, ey] = candidatePoints[i];

    let def: MonsterDef;
    if (i === spawnCount - 1 && bossDefs.length > 0) {
      def = bossDefs[0];
    } else {
      const src = regularDefs.length > 0 ? regularDefs : pool;
      def = src[i % src.length];
    }
    enemies.push(buildEnemyFromDef(def, ex, ey, safeId));
  }
  state.enemies = enemies;

  // Treasure Chests
  const drops: LootDrop[] = [];
  const chestCount = safeId === 1 ? 1 : 2;
  for (let c = 0; c < chestCount; c++) {
    const ev = map.events[(c * 3 + 2) % Math.max(1, map.events.length)];
    const [cx, cy] = ev
      ? findNearestReachable(map, reachMask, ev[0], ev[1])
      : findNearestReachable(map, reachMask, Math.floor(map.w * 0.7), Math.floor(map.h * 0.7));
    if (Math.hypot(cx - hx, cy - hy) > 3.5) {
      const tierPool = db.items.filter(
        (it) => it && it.cat >= 1 && it.cat <= 8 && it.reqLevel <= state.hero.level + 4
      );
      const rewardItem = tierPool.length > 0 ? tierPool[Math.floor(Math.random() * tierPool.length)] : null;
      drops.push({
        uid: nextUid('chest'),
        x: cx,
        y: cy,
        itemId: rewardItem ? rewardItem.id : null,
        gold: 25 + safeId * 14,
        isChest: true,
        ttl: 999,
      });
    }
  }
  state.drops = drops;

  // Harvestable World Resources (Herbs, Quest Relics, Rune Shrines)
  const resources: ResourceNode[] = [];
  const activeQuest = db.quests[state.activeQuestIdx];
  const isQuestMap = activeQuest && activeQuest.targetMap === safeId;

  const nodeDefs: { kind: ResourceNode['kind']; label: string }[] = isQuestMap
    ? [
        { kind: 'RELIC', label: 'Квестовый трофей' },
        { kind: 'HERB', label: 'Целебная трава' },
        { kind: 'RELIC', label: 'Древний знак' },
        { kind: 'RUNE_SHRINE', label: 'Алтарный камень' },
      ]
    : [
        { kind: 'HERB', label: 'Целебная трава' },
        { kind: 'RUNE_SHRINE', label: 'Алтарный камень' },
      ];

  for (let r = 0; r < nodeDefs.length; r++) {
    const rx = Math.max(2, Math.min(map.w - 3, Math.round(map.w * (0.22 + ((r * 0.23) % 0.65)))));
    const ry = Math.max(2, Math.min(map.h - 3, Math.round(map.h * (0.25 + (((r + 1) * 0.27) % 0.6)))));
    const [nx, ny] = findNearestReachable(map, reachMask, rx, ry);
    // Never omit quest relics just because their generated position is near the entry.
    // They are mandatory objectives and the bot must be able to collect both on this visit.
    if (isQuestMap || Math.hypot(nx - hx, ny - hy) > 2.5) {
      resources.push({
        uid: nextUid('res'),
        kind: nodeDefs[r].kind,
        label: nodeDefs[r].label,
        x: nx,
        y: ny,
        collected: false,
      });
    }
  }
  state.resources = resources;

  state.effects = [];
  state.floatingTexts = [];

  revealFogAroundHero(state, map);
  pushLog(state, 'SYSTEM', `Вход в локацию: ${map.name}`);
}

// Last reveal per actor (hero or companion): tile and the explored array it produced.
// Skipping only when both match keeps resets and aiRecovery's fog re-opening working,
// because those replace the array.
const fogRevealCache = new WeakMap<HeroState, { tileKey: string; cells: string[] }>();

export function revealFogAroundHero(state: SimulationState, map: MapData): void {
  const hx = Math.round(state.hero.x);
  const hy = Math.round(state.hero.y);
  const tileKey = `${map.id}:${hx},${hy}`;
  const existing = state.exploredCells[map.id];
  const cached = fogRevealCache.get(state.hero);
  if (existing && cached && cached.tileKey === tileKey && cached.cells === existing) return;

  const set = new Set(existing || []);
  const sizeBefore = set.size;
  const radius = 5;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy <= radius * radius + 2) {
        const tx = hx + dx;
        const ty = hy + dy;
        if (tx >= 0 && ty >= 0 && tx < map.w && ty < map.h && map.walk[ty]?.[tx] === 1) {
          set.add(`${tx},${ty}`);
        }
      }
    }
  }
  if (!existing || set.size !== sizeBefore) state.exploredCells[map.id] = Array.from(set);
  fogRevealCache.set(state.hero, { tileKey, cells: state.exploredCells[map.id] });
}

function reachMaskForCompanion(map: MapData, x: number, y: number): Uint8Array {
  return computeReachableMask(map, x, y);
}

export function createInitialSimulation(maps: MapData[], db: GameDatabase): SimulationState {
  const starterWeapon = db.items.find((i) => i.cat === 1)?.id ?? null;
  const starterArmor = db.items.find((i) => i.cat === 3)?.id ?? null;
  const hpPot = db.items.find((i) => i.cat === 8 && i.hp > 0)?.id;
  const mpPot = db.items.find((i) => i.cat === 8 && i.mp > 0)?.id;

  const inventory = [];
  if (hpPot) inventory.push({ uid: nextUid('inv'), itemId: hpPot, qty: 5 });
  if (mpPot) inventory.push({ uid: nextUid('inv'), itemId: mpPot, qty: 3 });

  const hero: HeroState = {
    x: 10,
    y: 12,
    dir: 2,
    animState: 'IDLE',
    animTimer: 0,
    level: 1,
    xp: 0,
    xpNext: 120,
    hp: 190,
    maxHp: 190,
    mp: 95,
    maxMp: 95,
    baseStr: 12,
    baseAgi: 10,
    atk: 26,
    def: 12,
    critChance: 12,
    lifesteal: 0,
    gold: 160,
    kills: 0,
    deaths: 0,
    chestsOpened: 0,
    herbsCollected: 0,
    questsCompletedCount: 0,
    skillPoints: 1,
    skillLevels: db.skills.map((_, idx) => (idx === 0 ? 1 : 0)),
    skillCooldowns: db.skills.map(() => 0),
    lightningShieldOn: false,
    titanPowerTimer: 0,
    attackCooldown: 0,
    potionCooldown: 0,
    hurtTimer: 0,
    equipment: {
      weapon: starterWeapon,
      helm: null,
      armor: starterArmor,
      boots: null,
      belt: null,
      amulet: null,
    },
    runes: [null, null, null, null, null, null],
    inventory,
  };

  recomputeHeroStats(hero, db);
  hero.hp = hero.maxHp;
  hero.mp = hero.maxMp;

  const state: SimulationState = {
    phase: 'TITLE_MENU',
    elapsedSec: 0,
    speedMultiplier: 1,
    currentMapId: 1,
    visitedMaps: [1],
    exploredCells: {},
    hero,
    companion: {
      name: 'Тарен · Следопыт',
      personality: 'SCOUT',
      hero: {
        ...(JSON.parse(JSON.stringify(hero)) as HeroState),
        x: 8, y: 12, level: 1, xp: 0, xpNext: 120,
        baseStr: 9, baseAgi: 15, atk: Math.max(18, Math.round(hero.atk * 0.82)),
        def: Math.max(8, Math.round(hero.def * 0.9)),
        maxHp: 170, hp: 170, maxMp: 115, mp: 115, gold: 80,
        kills: 0, deaths: 0, questsCompletedCount: 0, chestsOpened: 0, herbsCollected: 0,
        skillPoints: 0,
        skillLevels: db.skills.map((_, idx) => [3, 13, 15].includes(idx) ? 1 : 0),
        skillCooldowns: db.skills.map(() => 0),
        inventory: JSON.parse(JSON.stringify(inventory)),
      },
      path: [], repathTimer: 0, attackTimer: 0, lastMapId: 1,
    },
    enemies: [],
    drops: [],
    resources: [],
    npcs: [],
    portals: [],
    floatingTexts: [],
    effects: [],
    activeQuestIdx: 0,
    questAccepted: false,
    questKills: 0,
    questItemsFound: 0,
    questItemsNeeded: 2,
    questTurnInReady: false,
    completedQuests: [],
    logs: [],
    botIntent: {
      tactic: 'BALANCED',
      tacticReason: 'Оценка угроз и задач',
      state: 'IDLE_THINK',
      thought: 'Прибываю в Марьину рощу, ищу Старейшину Виту...',
      targetLabel: 'Старейшина Вита',
      lastKey: 'NONE',
      pathPreview: [],
    },
    mapClearTimeSec: 0,
    recentDamageTaken: 0,
  };

  loadMapIntoState(state, maps, db, 1, 14, 15);
  return state;
}

function awardXpAndCheckLevel(state: SimulationState, db: GameDatabase, xpGain: number): void {
  const { hero } = state;
  hero.xp += xpGain;
  while (hero.xp >= hero.xpNext) {
    hero.xp -= hero.xpNext;
    hero.level += 1;
    hero.xpNext = Math.round(hero.xpNext * 1.38 + 45);
    hero.baseStr += 3;
    hero.baseAgi += 2;
    hero.skillPoints += 1;
    recomputeHeroStats(hero, db);
    hero.hp = hero.maxHp;
    hero.mp = hero.maxMp;

    state.floatingTexts.push({
      id: nextUid('ft'),
      x: hero.x,
      y: hero.y - 1.0,
      text: `УРОВЕНЬ ${hero.level}!`,
      color: '#FBBF24',
      ttl: 1.6,
      maxTtl: 1.6,
    });
    state.effects.push({
      id: nextUid('fx'),
      kind: 'LEVEL_UP',
      x: hero.x,
      y: hero.y,
      radius: 1.8,
      ttl: 0.9,
      maxTtl: 0.9,
    });
    pushLog(state, 'SYSTEM', `${hero === state.companion?.hero ? 'Напарник' : 'Бурхан'} достиг ${hero.level} уровня! Получено очко навыков.`);
    soundFx.levelUp();
  }
}

export function completeCurrentQuest(state: SimulationState, db: GameDatabase): void {
  const activeQuest = db.quests[state.activeQuestIdx];
  if (!activeQuest || state.completedQuests.includes(activeQuest.id)) return;

  state.completedQuests.push(activeQuest.id);
  state.hero.questsCompletedCount += 1;
  state.hero.gold += activeQuest.goldReward;
  awardXpAndCheckLevel(state, db, activeQuest.xpReward);

  // Bonus quest gear/rune reward
  const rewardPool = db.items.filter(
    (it) =>
      it &&
      (it.cat === 7 || (it.cat >= 1 && it.cat <= 6)) &&
      it.reqLevel <= state.hero.level + 2
  );
  if (rewardPool.length > 0) {
    const gift = rewardPool[Math.floor(Math.random() * rewardPool.length)];
    addInventoryItem(state.hero, gift.id, 1);
    pushLog(
      state,
      'QUEST',
      `Задание «${activeQuest.name}» сдано! Награда: +${activeQuest.xpReward} XP, +${activeQuest.goldReward} зол., ${gift.name}`
    );
  } else {
    pushLog(
      state,
      'QUEST',
      `Задание «${activeQuest.name}» сдано! (+${activeQuest.xpReward} XP, +${activeQuest.goldReward} зол.)`
    );
  }

  state.questTurnInReady = false;
  state.questKills = 0;
  state.questItemsFound = 0;
  if (state.activeQuestIdx + 1 < db.quests.length) {
    state.activeQuestIdx += 1;
    state.questAccepted = false;
    state.questItemsNeeded = 2;
    const nextQ = db.quests[state.activeQuestIdx];
    pushLog(state, 'QUEST', `Новое задание: «${nextQ.name}»`);
  }
  soundFx.levelUp();
}

function checkQuestReadyState(state: SimulationState, db: GameDatabase): void {
  const q = db.quests[state.activeQuestIdx];
  if (!q || state.completedQuests.includes(q.id)) return;
  if (state.questKills >= q.killsNeeded && state.questItemsFound >= state.questItemsNeeded) {
    if (!state.questTurnInReady) {
      state.questTurnInReady = true;
      pushLog(state, 'QUEST', `Цели задания «${q.name}» выполнены — возвращаюсь с отчётом.`);
    }
  }
}

function handleEnemyKilled(state: SimulationState, db: GameDatabase, enemy: EnemyEntity, killer: HeroState): void {
  if (enemy.deathHandled) return;
  enemy.deathHandled = true;
  const hero = killer;
  hero.kills += 1;
  hero.gold += enemy.gold;
  awardXpAndCheckLevel(state, db, enemy.xp);

  state.floatingTexts.push({
    id: nextUid('ft'),
    x: enemy.x,
    y: enemy.y - 0.8,
    text: `+${enemy.xp} XP · +${enemy.gold}з`,
    color: '#FDE68A',
    ttl: 1.2,
    maxTtl: 1.2,
  });

  const dropChance = enemy.isBoss ? 0.95 : 0.48;
  if (Math.random() < dropChance) {
    const levelCap = hero.level + 3;
    const candidates = db.items.filter(
      (it) => it && it.cat >= 1 && it.cat <= 8 && it.reqLevel <= levelCap
    );
    if (candidates.length > 0) {
      const roll = Math.random();
      const filtered =
        roll < 0.34
          ? candidates.filter((it) => it.cat === 8)
          : roll < 0.62
          ? candidates.filter((it) => it.cat === 7)
          : candidates.filter((it) => it.cat >= 1 && it.cat <= 6);
      const pool = filtered.length > 0 ? filtered : candidates;
      const item = pool[Math.floor(Math.random() * pool.length)];
      state.drops.push({
        uid: nextUid('drop'),
        x: enemy.x + (Math.random() - 0.5) * 0.4,
        y: enemy.y + (Math.random() - 0.5) * 0.4,
        itemId: item.id,
        gold: 0,
        isChest: false,
        ttl: 45,
      });
    }
  }

  const activeQuest = db.quests[state.activeQuestIdx];
  if (activeQuest && !state.completedQuests.includes(activeQuest.id)) {
    if (state.currentMapId === activeQuest.targetMap) {
      state.questKills = Math.min(activeQuest.killsNeeded, state.questKills + 1);
      checkQuestReadyState(state, db);
    }
  }
}

export function damageEnemy(
  state: SimulationState,
  db: GameDatabase,
  enemy: EnemyEntity,
  rawDamage: number,
  isSkill = false,
  attacker: HeroState = state.hero
): void {
  // Dead enemies must never receive more damage or trigger rewards twice.
  if (!enemy || enemy.hp <= 0 || enemy.deathHandled || !Number.isFinite(rawDamage) || rawDamage <= 0) return;
  const hero = attacker;
  const isCrit = Math.random() * 100 < hero.critChance;
  const variance = 0.88 + Math.random() * 0.24;
  const mitigated = Math.max(4, rawDamage * variance - enemy.def * 0.42);
  const dmg = Math.max(3, Math.round(mitigated * (isCrit ? 1.65 : 1)));

  enemy.hp -= dmg;
  enemy.aggro = true;
  enemy.hurtTimer = 0.18;

  // Rune lifesteal applies to ordinary attacks, not spell damage.
  if (!isSkill && hero.lifesteal > 0) {
    const leech = Math.max(1, Math.round((dmg * hero.lifesteal) / 100));
    hero.hp = Math.min(hero.maxHp, hero.hp + leech);
  }

  state.floatingTexts.push({
    id: nextUid('ft'),
    x: enemy.x + (Math.random() - 0.5) * 0.3,
    y: enemy.y - 0.5,
    text: isCrit ? `КРИТ ${dmg}!` : `${dmg}`,
    color: isCrit ? '#F59E0B' : isSkill ? '#38BDF8' : '#F8FAFC',
    ttl: 0.85,
    maxTtl: 0.85,
  });

  if (isCrit) soundFx.crit();
  else soundFx.slash();

  if (enemy.hp <= 0) {
    enemy.hp = 0;
    handleEnemyKilled(state, db, enemy, hero);
  }
}

export function performHeroMove(
  state: SimulationState,
  map: MapData,
  dx: number,
  dy: number,
  dt: number
): void {
  const { hero } = state;
  if (dx === 0 && dy === 0) return;

  hero.dir = dirFromDelta(dx, dy);

  const speed = 4.4 * (1 + (hero.moveSpeedBonus || 0) / 100);
  const nx = hero.x + dx * speed * dt;
  const ny = hero.y + dy * speed * dt;

  if (isWalkable(map, nx, ny)) {
    hero.x = nx;
    hero.y = ny;
    if (hero.animTimer <= 0) hero.animState = 'WALK';
    revealFogAroundHero(state, map);
  } else if (dx !== 0 && isWalkable(map, nx, Math.round(hero.y))) {
    hero.x = nx;
    hero.y += (Math.round(hero.y) - hero.y) * Math.min(1, dt * 12);
    if (hero.animTimer <= 0) hero.animState = 'WALK';
    hero.dir = dx < 0 ? 1 : 3;
  } else if (dy !== 0 && isWalkable(map, Math.round(hero.x), ny)) {
    hero.y = ny;
    hero.x += (Math.round(hero.x) - hero.x) * Math.min(1, dt * 12);
    if (hero.animTimer <= 0) hero.animState = 'WALK';
    hero.dir = dy < 0 ? 0 : 2;
  }
}

function collectDrop(state: SimulationState, db: GameDatabase, dropIdx: number): void {
  const drop = state.drops[dropIdx];
  if (!drop) return;
  const { hero } = state;

  if (drop.isChest) hero.chestsOpened += 1;
  if (drop.gold > 0) hero.gold += drop.gold;

  if (drop.itemId != null && db.items[drop.itemId]) {
    const item = db.items[drop.itemId];
    addInventoryItem(hero, item.id, 1);
    pushLog(state, 'LOOT', `${drop.isChest ? 'Сундук' : 'Трофей'}: ${item.name}`);
    state.floatingTexts.push({
      id: nextUid('ft'),
      x: drop.x,
      y: drop.y - 0.5,
      text: item.name,
      color: item.cat === 7 ? '#C084FC' : item.cat === 8 ? '#34D399' : '#FBBF24',
      ttl: 1.3,
      maxTtl: 1.3,
    });
  } else if (drop.gold > 0) {
    state.floatingTexts.push({
      id: nextUid('ft'),
      x: drop.x,
      y: drop.y - 0.5,
      text: `+${drop.gold} зол.`,
      color: '#FBBF24',
      ttl: 1.0,
      maxTtl: 1.0,
    });
  }

  soundFx.loot();
  state.drops.splice(dropIdx, 1);
}

function harvestResource(state: SimulationState, db: GameDatabase, res: ResourceNode): void {
  res.collected = true;
  const { hero } = state;
  hero.herbsCollected += 1;

  if (res.kind === 'HERB') {
    const hpPot = db.items.find((it) => it && it.cat === 8 && it.hp > 0);
    if (hpPot) addInventoryItem(hero, hpPot.id, 1);
    hero.hp = Math.min(hero.maxHp, hero.hp + 25);
    pushLog(state, 'LOOT', 'Получена Трава — запас зелий пополнен.');
    state.floatingTexts.push({
      id: nextUid('ft'),
      x: res.x,
      y: res.y - 0.5,
      text: 'Получена Трава',
      color: '#34D399',
      ttl: 1.3,
      maxTtl: 1.3,
    });
  } else if (res.kind === 'RUNE_SHRINE') {
    const runes = db.items.filter((it) => it && it.cat === 7 && it.reqLevel <= hero.level + 3);
    if (runes.length > 0) {
      const r = runes[Math.floor(Math.random() * runes.length)];
      addInventoryItem(hero, r.id, 1);
      pushLog(state, 'LOOT', `Алтарь даровал руну: ${r.name}`);
      state.floatingTexts.push({
        id: nextUid('ft'),
        x: res.x,
        y: res.y - 0.5,
        text: r.name,
        color: '#C084FC',
        ttl: 1.4,
        maxTtl: 1.4,
      });
    }
    hero.mp = hero.maxMp;
  } else {
    // Quest relic
    hero.gold += 35;
    awardXpAndCheckLevel(state, db, 45);
    pushLog(state, 'QUEST', `Найден предмет задания: ${res.label}`);
    state.floatingTexts.push({
      id: nextUid('ft'),
      x: res.x,
      y: res.y - 0.5,
      text: res.label,
      color: '#FBBF24',
      ttl: 1.3,
      maxTtl: 1.3,
    });
  }

  const activeQuest = db.quests[state.activeQuestIdx];
  // Only relics are quest trophies. Herbs and rune shrines must not advance this objective.
  if (
    res.kind === 'RELIC' &&
    activeQuest &&
    state.currentMapId === activeQuest.targetMap &&
    !state.completedQuests.includes(activeQuest.id)
  ) {
    state.questItemsFound = Math.min(state.questItemsNeeded, state.questItemsFound + 1);
    checkQuestReadyState(state, db);
  }
  soundFx.loot();
}

export function applyVirtualKey(
  state: SimulationState,
  key: VirtualKey,
  maps: MapData[],
  db: GameDatabase,
  dt: number
): void {
  const map = maps[state.currentMapId];
  if (!map) return;
  const { hero } = state;

  switch (key) {
    case 'UP':
      performHeroMove(state, map, 0, -1, dt);
      break;
    case 'DOWN':
      performHeroMove(state, map, 0, 1, dt);
      break;
    case 'LEFT':
      performHeroMove(state, map, -1, 0, dt);
      break;
    case 'RIGHT':
      performHeroMove(state, map, 1, 0, dt);
      break;
    case 'POTION_HP':
      usePotion(state, db, 'HP');
      break;
    case 'POTION_MP':
      usePotion(state, db, 'MP');
      break;
    case 'ATTACK': {
      if (hero.attackCooldown > 0) break;
      hero.attackCooldown = 0.42;
      hero.animState = 'ATTACK';
      hero.animTimer = 0.34;

      const dirVec: Record<Direction, [number, number]> = {
        0: [0, -1],
        1: [-1, 0],
        2: [0, 1],
        3: [1, 0],
      };
      const [fx, fy] = dirVec[hero.dir];
      state.effects.push({
        id: nextUid('fx'),
        kind: 'SLASH',
        x: hero.x + fx * 0.75,
        y: hero.y + fy * 0.75,
        radius: 0.9,
        ttl: 0.22,
        maxTtl: 0.22,
      });

      // Hit the nearest living enemy in reach, not the first one in the array.
      let nearest: EnemyEntity | null = null;
      let nearestD = 1.75;
      for (const enemy of state.enemies) {
        if (enemy.hp <= 0) continue;
        const d = Math.hypot(enemy.x - hero.x, enemy.y - hero.y);
        if (d <= nearestD) {
          nearest = enemy;
          nearestD = d;
        }
      }
      if (nearest) {
        hero.dir = dirFromDelta(nearest.x - hero.x, nearest.y - hero.y);
        damageEnemy(state, db, nearest, hero.atk, false);
      } else {
        soundFx.slash();
      }
      break;
    }
    case 'SKILL_1': {
      const lvl = hero.skillLevels[0] || 0;
      const def = db.skills[0];
      if (lvl <= 0 || !def || hero.skillCooldowns[0] > 0 || hero.mp < def.mpCost) break;
      hero.mp -= def.mpCost;
      hero.skillCooldowns[0] = def.cooldown;
      hero.animState = 'CAST';
      hero.animTimer = 0.42;
      soundFx.spell();
      state.effects.push({
        id: nextUid('fx'),
        kind: 'AVALANCHE',
        x: hero.x,
        y: hero.y,
        radius: 2.8,
        ttl: 0.6,
        maxTtl: 0.6,
      });
      const baseDmg = def.dmg + hero.atk * 1.2 + lvl * 28;
      for (const e of [...state.enemies]) {
        if (e.hp > 0 && Math.hypot(e.x - hero.x, e.y - hero.y) <= 2.9) {
          damageEnemy(state, db, e, baseDmg, true);
        }
      }
      pushLog(state, 'COMBAT', `Применено умение «${def.name}»`);
      break;
    }
    case 'SKILL_3': {
      const lvl = hero.skillLevels[1] || 0;
      const def = db.skills[1];
      if (lvl <= 0 || !def || hero.skillCooldowns[1] > 0 || hero.mp < def.mpCost) break;
      hero.mp -= def.mpCost;
      hero.skillCooldowns[1] = def.cooldown;
      hero.titanPowerTimer = 18;
      recomputeHeroStats(hero, db);
      soundFx.spell();
      state.effects.push({
        id: nextUid('fx'),
        kind: 'LEVEL_UP',
        x: hero.x,
        y: hero.y,
        radius: 1.3,
        ttl: 0.6,
        maxTtl: 0.6,
      });
      pushLog(state, 'COMBAT', `Активирована «${def.name}» (+${db.skills[1]?.dmg ?? 75}% АТК на 18 сек.)`);
      break;
    }
    case 'SKILL_7': {
      const lvl = hero.skillLevels[2] || 0;
      const def = db.skills[2];
      if (lvl <= 0 || !def || hero.skillCooldowns[2] > 0 || hero.mp < def.mpCost) break;
      hero.mp -= def.mpCost;
      hero.skillCooldowns[2] = def.cooldown;
      hero.animState = 'CAST';
      hero.animTimer = 0.42;
      soundFx.spell();
      state.effects.push({
        id: nextUid('fx'),
        kind: 'FIRE_NOVA',
        x: hero.x,
        y: hero.y,
        radius: 2.5,
        ttl: 0.55,
        maxTtl: 0.55,
      });
      const baseDmg = def.dmg + hero.atk * 0.95 + lvl * 22;
      for (const e of [...state.enemies]) {
        if (e.hp > 0 && Math.hypot(e.x - hero.x, e.y - hero.y) <= 2.6) {
          e.stunTimer = Math.max(e.stunTimer, 2.5 + lvl * 0.3);
          damageEnemy(state, db, e, baseDmg, true);
        }
      }
      pushLog(state, 'COMBAT', `Применена «${def.name}» (оглушение)`);
      break;
    }
    case 'SKILL_9': {
      const lvl = hero.skillLevels[3] || 0;
      const def = db.skills[3];
      if (lvl <= 0 || !def || hero.skillCooldowns[3] > 0 || hero.mp < def.mpCost) break;

      let target: EnemyEntity | null = null;
      let bestD = 5.2;
      for (const enemy of state.enemies) {
        if (enemy.hp <= 0) continue;
        const distance = Math.hypot(enemy.x - hero.x, enemy.y - hero.y);
        if (distance < bestD) {
          bestD = distance;
          target = enemy;
        }
      }
      // No target in range: do not spend mana or start the cooldown.
      if (!target) break;

      hero.mp -= def.mpCost;
      hero.skillCooldowns[3] = def.cooldown;
      hero.animState = 'CAST';
      hero.animTimer = 0.42;
      soundFx.spell();

      if (target) {
        hero.dir = dirFromDelta(target.x - hero.x, target.y - hero.y);
      }
      const direction: Record<Direction, [number, number]> = {
        0: [0, -1],
        1: [-1, 0],
        2: [0, 1],
        3: [1, 0],
      };
      const [rayX, rayY] = direction[hero.dir];
      const rayLength = 5.2;
      const rayHalfWidth = 0.62;
      const hitEnemies = target
        ? state.enemies
            .map((enemy) => {
              const dx = enemy.x - hero.x;
              const dy = enemy.y - hero.y;
              return {
                enemy,
                along: dx * rayX + dy * rayY,
                across: Math.abs(dx * rayY - dy * rayX),
              };
            })
            .filter(
              ({ enemy, along, across }) =>
                enemy.hp > 0 && along > 0 && along <= rayLength && across <= rayHalfWidth
            )
            .sort((a, b) => a.along - b.along)
        : [];

      state.effects.push({
        id: nextUid('fx'),
        kind: 'ICE_LANCE',
        x: hero.x + rayX * rayLength * 0.5,
        y: hero.y + rayY * rayLength * 0.5,
        radius: 1.5,
        ttl: 0.5,
        maxTtl: 0.5,
      });
      for (const { enemy } of hitEnemies) {
        enemy.slowTimer = Math.max(enemy.slowTimer, 3.5);
        damageEnemy(state, db, enemy, def.dmg + hero.atk * 1.15 + lvl * 26, true);
      }
      pushLog(
        state,
        'COMBAT',
        hitEnemies.length > 1
          ? `«${def.name}» пробила ${hitEnemies.length} врагов по линии`
          : `Выпущена «${def.name}»`
      );
      break;
    }
    case 'SKILL_Q': {
      const lvl = hero.skillLevels[4] || 0;
      if (lvl <= 0 || hero.skillCooldowns[4] > 0) break;
      hero.lightningShieldOn = !hero.lightningShieldOn;
      hero.skillCooldowns[4] = 3.0;
      soundFx.spell();
      pushLog(state, 'COMBAT', hero.lightningShieldOn ? 'Включён «Щит молний»' : 'Отключён «Щит молний»');
      break;
    }
    case 'SKILL_E': {
      const lvl = hero.skillLevels[5] || 0;
      const def = db.skills[5];
      if (lvl <= 0 || !def || hero.skillCooldowns[5] > 0 || hero.mp < def.mpCost) break;
      hero.mp -= def.mpCost;
      hero.skillCooldowns[5] = def.cooldown;
      hero.animState = 'CAST';
      hero.animTimer = 0.42;
      soundFx.spell();
      hero.blizzardTimer = 5;
      hero.blizzardPulseTimer = 0;
      pushLog(state, 'COMBAT', `Вызвано «${def.name}» — ледяные взрывы в течение 5 секунд`);
      break;
    }
    case 'SKILL_R': {
      const lvl = hero.skillLevels[13] || 0;
      const def = db.skills[13];
      if (lvl <= 0 || !def || hero.skillCooldowns[13] > 0 || hero.mp < def.mpCost || (hero.regenerationTimer || 0) > 0) break;
      hero.mp -= def.mpCost;
      hero.skillCooldowns[13] = def.cooldown;
      hero.regenerationTimer = 6;
      hero.regenerationPulseTimer = 0;
      hero.animState = 'CAST';
      hero.animTimer = 0.42;
      soundFx.spell();
      state.effects.push({ id: nextUid('fx'), kind: 'REGEN', x: hero.x, y: hero.y, radius: 2.0, ttl: 0.8, maxTtl: 0.8 });
      pushLog(state, 'COMBAT', `Запущен «${def.name}» — восстановление здоровья`);
      break;
    }
    case 'SKILL_F': {
      const lvl = hero.skillLevels[14] || 0;
      const def = db.skills[14];
      if (lvl <= 0 || !def || hero.skillCooldowns[14] > 0 || hero.mp < def.mpCost) break;
      const target = state.enemies
        .filter((enemy) => enemy.hp > 0)
        .sort((a, b) => Math.hypot(a.x - hero.x, a.y - hero.y) - Math.hypot(b.x - hero.x, b.y - hero.y))[0];
      if (!target || Math.hypot(target.x - hero.x, target.y - hero.y) > 6.0) break;
      hero.mp -= def.mpCost;
      hero.skillCooldowns[14] = def.cooldown;
      hero.dir = dirFromDelta(target.x - hero.x, target.y - hero.y);
      hero.animState = 'CAST';
      hero.animTimer = 0.42;
      soundFx.spell();
      state.effects.push({ id: nextUid('fx'), kind: 'ARCANE', x: target.x, y: target.y, radius: 1.8, ttl: 0.65, maxTtl: 0.65 });
      damageEnemy(state, db, target, def.dmg + hero.atk * 1.25 + lvl * 24, true);
      pushLog(state, 'COMBAT', `«${def.name}» поражает ${target.name}`);
      break;
    }
    case 'SKILL_G': {
      const lvl = hero.skillLevels[15] || 0;
      const def = db.skills[15];
      if (lvl <= 0 || !def || hero.skillCooldowns[15] > 0 || hero.mp < def.mpCost) break;
      const target = state.enemies
        .filter((enemy) => enemy.hp > 0)
        .sort((a, b) => Math.hypot(a.x - hero.x, a.y - hero.y) - Math.hypot(b.x - hero.x, b.y - hero.y))[0];
      if (!target || Math.hypot(target.x - hero.x, target.y - hero.y) > 4.8) break;
      const reachable = computeReachableMask(map, hero.x, hero.y);
      const tx = Math.round(target.x), ty = Math.round(target.y);
      const candidates: [number, number][] = [[tx,ty-1],[tx+1,ty],[tx,ty+1],[tx-1,ty]];
      const landing = candidates
        .filter(([x,y]) => x >= 0 && y >= 0 && x < map.w && y < map.h && map.walk[y]?.[x] === 1 && reachable[y * map.w + x] === 1)
        .sort((a,b) => Math.hypot(a[0]-hero.x,a[1]-hero.y)-Math.hypot(b[0]-hero.x,b[1]-hero.y))[0];
      if (!landing) {
        hero.skillCooldowns[15] = 1.5;
        break;
      }
      hero.mp -= def.mpCost;
      hero.skillCooldowns[15] = def.cooldown;
      hero.x = landing[0];
      hero.y = landing[1];
      revealFogAroundHero(state, map);
      hero.dir = dirFromDelta(target.x - hero.x, target.y - hero.y);
      hero.animState = 'CAST';
      hero.animTimer = 0.42;
      soundFx.spell();
      state.effects.push({ id: nextUid('fx'), kind: 'SHADOW', x: hero.x, y: hero.y, radius: 1.9, ttl: 0.7, maxTtl: 0.7 });
      for (const enemy of [...state.enemies]) {
        if (enemy.hp > 0 && Math.hypot(enemy.x - hero.x, enemy.y - hero.y) <= 1.8) {
          damageEnemy(state, db, enemy, def.dmg + hero.atk * 0.7 + lvl * 18, true);
        }
      }
      pushLog(state, 'COMBAT', `«${def.name}» — мгновенный теневой рывок`);
      break;
    }
    case 'INTERACT': {
      // 1. Chest / Drop
      for (let i = state.drops.length - 1; i >= 0; i--) {
        const drop = state.drops[i];
        if (Math.hypot(drop.x - hero.x, drop.y - hero.y) <= 1.75) {
          collectDrop(state, db, i);
          return;
        }
      }
      // 2. Resource Node (Herb / Relic / Shrine)
      for (const res of state.resources) {
        if (!res.collected && Math.hypot(res.x - hero.x, res.y - hero.y) <= 1.75) {
          harvestResource(state, db, res);
          return;
        }
      }
      // 3. NPC
      for (const npc of state.npcs) {
        if (Math.hypot(npc.x - hero.x, npc.y - hero.y) <= 2.2) {
          hero.dir = dirFromDelta(npc.x - hero.x, npc.y - hero.y);
          npc.talked = true;
          if (npc.role === 'MERCHANT') {
            buyRecommendedSupplies(state, db);
          } else {
            hero.hp = hero.maxHp;
            hero.mp = hero.maxMp;
            if (state.questTurnInReady) {
              completeCurrentQuest(state, db);
            } else {
              state.questAccepted = true;
              const q = db.quests[state.activeQuestIdx];
              pushLog(
                state,
                'QUEST',
                `${npc.name}: «Отправляйся к цели задания «${q?.name || 'Поход'}».»`
              );
              soundFx.potion();
            }
          }
          return;
        }
      }
      // 4. Portal: when waypoint exits overlap, activate the nearest one,
      // not whichever portal happens to appear first in the data array.
      let nearestPortal: PortalPoint | null = null;
      let nearestPortalDist = 1.55;
      for (const portal of state.portals) {
        const distance = Math.hypot(portal.x - hero.x, portal.y - hero.y);
        if (distance <= nearestPortalDist) {
          nearestPortal = portal;
          nearestPortalDist = distance;
        }
      }
      if (nearestPortal) {
        soundFx.portal();
        loadMapIntoState(state, maps, db, nearestPortal.dstMap, nearestPortal.dstX, nearestPortal.dstY);
        return;
      }
      break;
    }
    default:
      break;
  }
}


export function updateCompanionAI(state: SimulationState, maps: MapData[], db: GameDatabase, dt: number): void {
  const companion = state.companion, ally = companion?.hero, map = maps[state.currentMapId];
  if (!companion || !ally || !map || state.phase !== 'PLAYING' || ally.hp <= 0) return;

  // Upgrade legacy saved clones into an independent scout without deleting their progress.
  if (companion.personality !== 'SCOUT') {
    const hpRatio = ally.hp / Math.max(1, ally.maxHp), mpRatio = ally.mp / Math.max(1, ally.maxMp);
    const level = Math.max(1, ally.level || 1);
    companion.name = 'Тарен · Следопыт';
    companion.personality = 'SCOUT';
    ally.baseStr = 9 + (level - 1) * 2;
    ally.baseAgi = 15 + (level - 1) * 3;
    ally.atk = Math.max(18, Math.round(ally.atk * 0.88));
    ally.def = Math.max(8, Math.round(ally.def * 0.9));
    ally.maxHp = Math.round(170 + (level - 1) * 24);
    ally.maxMp = Math.round(115 + (level - 1) * 9);
    ally.hp = Math.max(1, Math.round(ally.maxHp * hpRatio));
    ally.mp = Math.round(ally.maxMp * mpRatio);
    ally.skillLevels = db.skills.map((_, i) => [3, 13, 15].includes(i) ? 1 : 0);
    ally.skillCooldowns = db.skills.map((_, i) => ally.skillCooldowns?.[i] || 0);
    ally.skillPoints = 0;
  }
  if (companion.lastMapId !== state.currentMapId) {
    companion.lastMapId = state.currentMapId; companion.path = []; companion.repathTimer = 0;
  }
  companion.attackTimer = Math.max(0, companion.attackTimer - dt);
  companion.repathTimer = Math.max(0, companion.repathTimer - dt);
  ally.hp = Math.min(ally.maxHp, ally.hp + (1.5 + ally.level * 0.22) * dt);
  ally.mp = Math.min(ally.maxMp, ally.mp + (1.6 + ally.level * 0.2) * dt);
  ally.hurtTimer = Math.max(0, ally.hurtTimer - dt);
  ally.animTimer = Math.max(0, ally.animTimer - dt);
  ally.attackCooldown = Math.max(0, ally.attackCooldown - dt);
  for (let i = 0; i < ally.skillCooldowns.length; i++) ally.skillCooldowns[i] = Math.max(0, ally.skillCooldowns[i] - dt);

  const heroDistance = Math.hypot(state.hero.x - ally.x, state.hero.y - ally.y);
  const enemyRoutes = buildRouteNetwork(map, ally.x, ally.y, state.enemies
    .filter(e => e.hp > 0 && (Math.hypot(e.x-ally.x,e.y-ally.y)<=20 || Math.hypot(e.x-state.hero.x,e.y-state.hero.y)<=14))
    .map(enemy => ({
      id: enemy.uid,
      kind: enemy.isBoss ? 'BOSS' as const : 'ENEMY' as const,
      x: enemy.x, y: enemy.y,
      urgency: enemy.attackCooldown <= 0.7 ? 16 : 0,
    })));
  const targetUid = enemyRoutes[0]?.id;
  const target = state.enemies.find(e => e.uid === targetUid && e.hp > 0) || null;

  // Self-healing is a separate decision, not a copy of the hero's action.
  if (ally.hp < ally.maxHp * 0.58 && (ally.skillLevels[13] || 0) > 0 &&
      (ally.skillCooldowns[13] || 0) <= 0 && ally.mp >= (db.skills[13]?.mpCost || 38)) {
    const skill = db.skills[13], heal = Math.round(ally.maxHp * 0.32);
    ally.mp -= skill?.mpCost || 38; ally.skillCooldowns[13] = skill?.cooldown || 18;
    ally.hp = Math.min(ally.maxHp, ally.hp + heal);
    state.effects.push({ id: nextUid('fx'), kind: 'HEAL', x: ally.x, y: ally.y, radius: 1.8, ttl: 0.8, maxTtl: 0.8 });
    state.floatingTexts.push({ id: nextUid('ft'), x: ally.x, y: ally.y - 0.7, text: `+${heal} HP`, color: '#6EE7B7', ttl: 0.8, maxTtl: 0.8 });
    return;
  }

  if (target && companion.attackTimer <= 0) {
    const d = Math.hypot(target.x - ally.x, target.y - ally.y);
    const skillIndex = [3,15].find(i => (ally.skillLevels[i] || 0) > 0 &&
      (ally.skillCooldowns[i] || 0) <= 0 && ally.mp >= (db.skills[i]?.mpCost || 0));
    if ((d <= 4.8 && skillIndex !== undefined) || d <= 1.55) {
      ally.dir = dirFromDelta(target.x - ally.x, target.y - ally.y);
      ally.animState = 'ATTACK'; companion.attackTimer = 0.62;
      if (skillIndex !== undefined && d <= 4.8) {
        const skill = db.skills[skillIndex]; ally.mp -= skill?.mpCost || 0;
        ally.skillCooldowns[skillIndex] = skill?.cooldown || 5;
        damageEnemy(state, db, target, (skill?.dmg || 55) + ally.atk * 1.1, true, ally);
        state.effects.push({ id: nextUid('fx'), kind: 'ICE_LANCE', x: target.x, y: target.y, radius: 1.25, ttl: 0.55, maxTtl: 0.55 });
      } else damageEnemy(state, db, target, ally.atk, false, ally);
      return;
    }
  }

  // The scout leaves formation to collect nearby drops and resources.
  // Keep route planning bounded when combat creates many drops at once.
  // Nearby objectives are enough; distant loot remains available for later passes.
  const routeObjectives = target ? [] : buildRouteNetwork(map, ally.x, ally.y, [
    ...state.resources.filter(r => !r.collected).map(r => ({
      id: r.uid,
      kind: r.kind === 'RELIC' && db.quests[state.activeQuestIdx]?.targetMap === state.currentMapId
        ? 'QUEST_ITEM' as const : 'RESOURCE' as const,
      x: r.x, y: r.y,
    })),
    ...state.drops.filter(d => !d.isChest || d.itemId !== null || d.gold > 0).map(d => ({
      id: d.uid, kind: 'LOOT' as const, x: d.x, y: d.y,
      urgency: d.isChest ? 3 : 0,
    })),
  ].sort((a, b) => Math.hypot(a.x - ally.x, a.y - ally.y) - Math.hypot(b.x - ally.x, b.y - ally.y)).slice(0, 16));
  const bestObjective = routeObjectives[0];
  const objective = bestObjective
    ? { x: bestObjective.x, y: bestObjective.y, kind: bestObjective.kind === 'LOOT' ? 'LOOT' as const : 'RESOURCE' as const }
    : null;

  let goal: {x:number;y:number;stop:number} | null = target
    ? {x:target.x,y:target.y,stop:1.15}
    : objective ? {x:objective.x,y:objective.y,stop:0.85}
    : heroDistance > 10.0 ? {x:state.hero.x,y:state.hero.y,stop:2}
    : null;

  if (objective && Math.hypot(objective.x-ally.x,objective.y-ally.y) <= 1.5) {
    const previousHero = state.hero; state.hero = ally;
    try { applyVirtualKey(state, 'INTERACT', maps, db, dt); }
    finally { state.hero = previousHero; }
    companion.path = []; companion.repathTimer = 0; return;
  }

  // If no nearby task exists, scout the nearest unexplored reachable cell.
  if (!goal && !objective) {
    const seen = new Set(state.exploredCells[map.id] || []);
    const reachable = computeReachableMask(map, ally.x, ally.y);
    let best: [number,number] | null = null, bestD = Infinity;
    for (let y=1;y<map.h-1;y++) for(let x=1;x<map.w-1;x++) {
      if(reachable[y*map.w+x]!==1 || seen.has(`${x},${y}`)) continue;
      const d=Math.hypot(x-ally.x,y-ally.y);
      if(d>4.8 && d<bestD){bestD=d;best=[x,y];}
    }
    // Continue scouting even when the shared fog is already fully revealed.
    if(!best) {
      let farthest=4.8;
      for(let y=1;y<map.h-1;y++) for(let x=1;x<map.w-1;x++) {
        if(reachable[y*map.w+x]!==1) continue;
        const d=Math.hypot(x-ally.x,y-ally.y);
        if(d>farthest){farthest=d;best=[x,y];}
      }
    }
    if(best) goal={x:best[0],y:best[1],stop:0.7};
  }

  if (!goal) { companion.path=[]; ally.animState='IDLE'; return; }

  // Shared path network: one shortest-path tree routes around walls to the current task.
  if (companion.repathTimer <= 0) {
    const kind = target ? (target.isBoss ? 'BOSS' : 'ENEMY')
      : objective?.kind === 'RESOURCE' ? 'RESOURCE'
      : objective?.kind === 'LOOT' ? 'LOOT'
      : 'FOLLOW';
    const route = buildRouteNetwork(map, ally.x, ally.y, [{
      id: 'companion-current-goal', kind, x: goal.x, y: goal.y,
      urgency: target && target.attackCooldown <= 0.7 ? 16 : 0,
    }])[0];
    companion.path = route?.path || [];
    companion.repathTimer = 0.18;
  }
  while(companion.path.length && Math.hypot(companion.path[0][0]-ally.x,companion.path[0][1]-ally.y)<0.18) companion.path.shift();
  const waypoint=companion.path[0];
  if(!waypoint){ally.animState='IDLE';companion.repathTimer=0.04;return;}
  const dx=waypoint[0]-ally.x,dy=waypoint[1]-ally.y,dist=Math.hypot(dx,dy)||1,step=Math.min(dist,4.9*dt);
  const nx=ally.x+dx/dist*step,ny=ally.y+dy/dist*step;
  if(isWalkable(map,nx,ny)){ally.x=nx;ally.y=ny;}
  else if(isWalkable(map,nx,ally.y))ally.x=nx;
  else if(isWalkable(map,ally.x,ny))ally.y=ny;
  else {companion.path=[];companion.repathTimer=0;ally.animState='IDLE';return;}
  ally.dir=dirFromDelta(dx,dy);ally.animState='WALK';

  // Reveal fog from the companion's actual position, sharing discoveries with the hero.
  const previousHero=state.hero;state.hero=ally;
  try { revealFogAroundHero(state,map); } finally { state.hero=previousHero; }
}

export function stepSimulation(
  state: SimulationState,
  maps: MapData[],
  db: GameDatabase,
  dt: number,
  chosenKey: VirtualKey
): void {
  if (state.phase !== 'PLAYING') return;

  const map = maps[state.currentMapId];
  if (!map) return;

  state.elapsedSec += dt;
  state.mapClearTimeSec += dt;
  state.recentDamageTaken = Math.max(0, state.recentDamageTaken - dt * 16);

  const { hero } = state;

  hero.attackCooldown = Math.max(0, hero.attackCooldown - dt);
  hero.potionCooldown = Math.max(0, hero.potionCooldown - dt);
  hero.hurtTimer = Math.max(0, hero.hurtTimer - dt);
  if (hero.titanPowerTimer > 0) {
    const prev = hero.titanPowerTimer;
    hero.titanPowerTimer = Math.max(0, hero.titanPowerTimer - dt);
    if (prev > 0 && hero.titanPowerTimer === 0) {
      recomputeHeroStats(hero, db);
    }
  }
  for (let i = 0; i < hero.skillCooldowns.length; i++) {
    hero.skillCooldowns[i] = Math.max(0, hero.skillCooldowns[i] - dt);
  }
  if (hero.animTimer > 0) {
    hero.animTimer = Math.max(0, hero.animTimer - dt);
  } else if (chosenKey !== 'UP' && chosenKey !== 'DOWN' && chosenKey !== 'LEFT' && chosenKey !== 'RIGHT') {
    hero.animState = 'IDLE';
  }

  hero.hp = Math.min(hero.maxHp, hero.hp + (1.4 + hero.level * 0.25) * dt);
  const manaRegen = 1.8 + hero.level * 0.25 + (hero.skillLevels[11] || 0) * (db.skills[11]?.dmg ?? 2);
  hero.mp = Math.min(hero.maxMp, hero.mp + manaRegen * dt);

  if ((hero.regenerationTimer || 0) > 0) {
    hero.regenerationTimer = Math.max(0, (hero.regenerationTimer || 0) - dt);
    hero.regenerationPulseTimer = (hero.regenerationPulseTimer || 0) - dt;
    if (hero.regenerationPulseTimer <= 0) {
      hero.regenerationPulseTimer = 1;
      const regenLevel = hero.skillLevels[13] || 1;
      const heal = Math.max(1, Math.round(hero.maxHp * (0.035 + regenLevel * 0.006)));
      const actualHeal = Math.min(heal, hero.maxHp - hero.hp);
      hero.hp = Math.min(hero.maxHp, hero.hp + heal);
      state.effects.push({ id: nextUid('fx'), kind: 'REGEN', x: hero.x, y: hero.y, radius: 1.8, ttl: 0.75, maxTtl: 0.75 });
      if (actualHeal > 0) {
        state.floatingTexts.push({ id: nextUid('ft'), x: hero.x, y: hero.y - 0.7, text: `+${actualHeal} HP`, color: '#6EE7B7', ttl: 0.8, maxTtl: 0.8 });
      }
    }
  }

  if ((hero.blizzardTimer || 0) > 0) {
    hero.blizzardTimer = Math.max(0, (hero.blizzardTimer || 0) - dt);
    hero.blizzardPulseTimer = (hero.blizzardPulseTimer || 0) - dt;
    if (hero.blizzardPulseTimer <= 0) {
      hero.blizzardPulseTimer = 1;
      const blizzardSkill = db.skills[5];
      const blizzardLevel = hero.skillLevels[5] || 0;
      const pulseDamage =
        ((blizzardSkill?.dmg ?? 135) + hero.atk * 1.45 + blizzardLevel * 35) / 5;
      state.effects.push({
        id: nextUid('fx'),
        kind: 'BLIZZARD',
        x: hero.x,
        y: hero.y,
        radius: 3.4,
        ttl: 0.85,
        maxTtl: 0.85,
      });
      for (const enemy of [...state.enemies]) {
        if (enemy.hp > 0 && Math.hypot(enemy.x - hero.x, enemy.y - hero.y) <= 3.5) {
          enemy.slowTimer = Math.max(enemy.slowTimer, 1.2);
          damageEnemy(state, db, enemy, pulseDamage, true);
        }
      }
    }
  }

  if (hero.lightningShieldOn && hero.mp >= 4) {
    const hasAdjacent = state.enemies.some((e) => e.hp > 0 && Math.hypot(e.x - hero.x, e.y - hero.y) <= 2.1);
    if (hasAdjacent && Math.floor((state.elapsedSec - dt) / 1.6) !== Math.floor(state.elapsedSec / 1.6)) {
      hero.mp = Math.max(0, hero.mp - 4);
      const shieldDmg = 18 + (hero.skillLevels[4] || 1) * 12 + Math.round(hero.atk * 0.35);
      state.effects.push({
        id: nextUid('fx'),
        kind: 'LIGHTNING',
        x: hero.x,
        y: hero.y,
        radius: 2.1,
        ttl: 0.35,
        maxTtl: 0.35,
      });
      for (const e of [...state.enemies]) {
        if (e.hp > 0 && Math.hypot(e.x - hero.x, e.y - hero.y) <= 2.1) {
          damageEnemy(state, db, e, shieldDmg, true);
        }
      }
      if (hero.mp < 8) hero.lightningShieldOn = false;
    }
  }

  if (chosenKey !== 'NONE') {
    applyVirtualKey(state, chosenKey, maps, db, dt);
  }

  for (let i = state.drops.length - 1; i >= 0; i--) {
    const drop = state.drops[i];
    drop.ttl -= dt;
    if (drop.ttl <= 0 && !drop.isChest) {
      state.drops.splice(i, 1);
      continue;
    }
    if (!drop.isChest && Math.hypot(drop.x - hero.x, drop.y - hero.y) <= 0.78) {
      collectDrop(state, db, i);
    }
  }

  for (let i = state.enemies.length - 1; i >= 0; i--) {
    const e = state.enemies[i];
    if (e.hp <= 0) {
      state.enemies.splice(i, 1);
      continue;
    }

    // Animation state is driven by actual actions, not by distance/cooldown guesses.
    e.isMoving = false;
    e.attackAnimTimer = Math.max(0, (e.attackAnimTimer ?? 0) - dt);
    e.hurtTimer = Math.max(0, e.hurtTimer - dt);
    e.attackCooldown = Math.max(0, e.attackCooldown - dt);

    if (e.stunTimer > 0) {
      e.stunTimer = Math.max(0, e.stunTimer - dt);
      e.animPhase += dt * 2;
      continue;
    }

    const slowMult = e.slowTimer > 0 ? 0.55 : 1.0;
    if (e.slowTimer > 0) e.slowTimer = Math.max(0, e.slowTimer - dt);

    const companionHero = state.companion?.hero;
    const heroDist = Math.hypot(hero.x - e.x, hero.y - e.y);
    const companionDist = companionHero && companionHero.hp > 0
      ? Math.hypot(companionHero.x - e.x, companionHero.y - e.y)
      : Infinity;
    const targetActor = companionDist + 0.25 < heroDist ? companionHero! : hero;
    const dist = Math.min(heroDist, companionDist);
    if (dist < 6.2) e.aggro = true;
    else if (dist > 11) e.aggro = false;

    if (e.aggro) {
      if (dist <= 1.3) {
        e.dir = dirFromDelta(targetActor.x - e.x, targetActor.y - e.y);
        if (e.attackCooldown <= 0) {
          e.attackCooldown = e.isBoss ? 1.05 : 1.35;
          e.attackAnimTimer = e.isBoss ? 0.5 : 0.42;
          const enemyRaw = e.atk * (0.9 + Math.random() * 0.2);
          const dmg = Math.max(2, Math.round(enemyRaw - targetActor.def * 0.55));
          targetActor.hp = Math.max(0, targetActor.hp - dmg);
          state.recentDamageTaken += targetActor === hero ? dmg : 0;
          targetActor.hurtTimer = 0.22;
          soundFx.hit();
          state.floatingTexts.push({
            id: nextUid('ft'),
            x: targetActor.x,
            y: targetActor.y - 0.6,
            text: `-${dmg}`,
            color: '#F87171',
            ttl: 0.75,
            maxTtl: 0.75,
          });
          if (targetActor.hp <= 0 && targetActor === companionHero) {
            targetActor.deaths += 1;
            targetActor.hp = Math.max(1, Math.round(targetActor.maxHp * 0.5));
            targetActor.mp = targetActor.maxMp;
            targetActor.lightningShieldOn = false;
            const [respawnX, respawnY] = findNearestWalkable(map, hero.x - 1, hero.y);
            targetActor.x = respawnX;
            targetActor.y = respawnY;
            state.companion.path = [];
            pushLog(state, 'SYSTEM', 'Напарник потерял сознание и вернулся к герою.');
          } else if (targetActor.hp <= 0) {
            hero.deaths += 1;
            pushLog(state, 'SYSTEM', 'Бурхан пал в бою и возродился в Марьиной роще.');
            hero.hp = hero.maxHp;
            hero.mp = hero.maxMp;
            hero.lightningShieldOn = false;
            state.recentDamageTaken = 0;
            loadMapIntoState(state, maps, db, 1, 14, 15);
            return;
          }
        }
      } else {
        const stepSpeed = (e.isBoss ? 2.55 : 2.35) * slowMult;
        const vx = (targetActor.x - e.x) / dist;
        const vy = (targetActor.y - e.y) / dist;
        e.dir = dirFromDelta(vx, vy);

        const nx = e.x + vx * stepSpeed * dt;
        const ny = e.y + vy * stepSpeed * dt;
        const oldX = e.x;
        const oldY = e.y;
        if (isWalkable(map, nx, ny)) {
          e.x = nx;
          e.y = ny;
        } else if (isWalkable(map, nx, e.y)) {
          e.x = nx;
        } else if (isWalkable(map, e.x, ny)) {
          e.y = ny;
        }
        e.isMoving = Math.hypot(e.x - oldX, e.y - oldY) > 0.0005;
      }
    } else {
      e.wanderTimer -= dt;
      if (e.wanderTimer <= 0) {
        e.wanderTimer = 1.8 + Math.random() * 2.5;
        e.dir = Math.floor(Math.random() * 4) as Direction;
      }
    }

    // Walk cycles advance only while the mob actually changes position.
    e.animPhase += dt * (e.isMoving ? 8 : 2);
  }

  for (let i = state.floatingTexts.length - 1; i >= 0; i--) {
    const ft = state.floatingTexts[i];
    ft.ttl -= dt;
    ft.y -= dt * 0.85;
    if (ft.ttl <= 0) state.floatingTexts.splice(i, 1);
  }
  for (let i = state.effects.length - 1; i >= 0; i--) {
    state.effects[i].ttl -= dt;
    if (state.effects[i].ttl <= 0) state.effects.splice(i, 1);
  }
}
