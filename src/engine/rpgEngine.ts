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
  VisualEffect,
} from '../types/game';
import { soundFx } from './audio';
import {
  canStepTo,
  computeReachableMask,
  findNearestReachable,
  findNearestWalkable,
  findPathAStarFull,
  hasLineOfSight,
  isWalkable,
} from './pathfinding';

let uidCounter = 1;
export function nextUid(prefix: string): string {
  uidCounter += 1;
  return `${prefix}_${uidCounter}`;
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

/**
 * В оригинальных данных у оружия (cat 1) поле `def` — это верхняя граница урона (atk — нижняя),
 * а не защита. Раньше оно ошибочно прибавлялось к защите героя.
 */
export function weaponDamageRange(item: ItemDef): [number, number] {
  const lo = Math.min(item.atk, item.def);
  const hi = Math.max(item.atk, item.def);
  return [lo, hi];
}

export function itemPowerScore(item: ItemDef): number {
  const isWeapon = item.cat === 1;
  const atk = isWeapon ? (weaponDamageRange(item)[0] + weaponDamageRange(item)[1]) / 2 : item.atk;
  const def = isWeapon ? 0 : item.def;
  return (
    atk * 2.2 +
    def * 1.8 +
    item.str * 2.5 +
    item.agi * 2.0 +
    item.hp * 0.14 +
    item.mp * 0.08 +
    item.lifesteal * 4.5
  );
}

/** Диапазон требуемых уровней по категориям: [от, до]. */
const REQ_LEVEL_RANGE: Record<number, [number, number]> = {
  1: [1, 40], // оружие
  2: [1, 40], // шлемы
  3: [1, 40], // доспехи
  4: [1, 40], // сапоги
  5: [3, 42], // пояса
  6: [8, 45], // амулеты
  7: [1, 45], // руны
};

/**
 * В исходной базе у всех предметов reqLevel = 1, из-за чего герой с первого же уровня мог
 * купить/надеть снаряжение конца игры и убивал всё с одного удара.
 * Расставляем требуемый уровень по рангу силы предмета внутри категории. Вызов идемпотентен.
 */
export function normalizeDatabase(db: GameDatabase): GameDatabase {
  const flagged = db as GameDatabase & { __normalized?: boolean };
  if (flagged.__normalized) return db;
  flagged.__normalized = true;

  for (const cat of Object.keys(REQ_LEVEL_RANGE).map(Number)) {
    const [lo, hi] = REQ_LEVEL_RANGE[cat];
    const items = db.items
      .filter((it) => it && it.cat === cat)
      .sort((a, b) => (cat === 7 ? a.price - b.price : itemPowerScore(a) - itemPowerScore(b)) || a.id - b.id);
    const n = items.length;
    items.forEach((it, rank) => {
      it.reqLevel = n <= 1 ? lo : Math.round(lo + (hi - lo) * Math.pow(rank / (n - 1), 1.8));
    });
  }
  normalizeMonsters(db);
  return db;
}

/** Ожидаемая атака героя соответствующего уровня (по замерам headless-симуляции). */
function expectedHeroAtk(level: number): number {
  return 12 * level + 30;
}
function expectedHeroHp(level: number): number {
  return 55 * level + 170;
}
function expectedHeroDef(level: number): number {
  return 18 * level + 6;
}

/**
 * Исходные характеристики монстров рассчитаны под другую систему предметов
 * (атака до 1000+, HP в тысячи) и не бьются с нашей экономикой героя.
 * Присваиваем каждому монстру уровень по рангу и считаем его статы от силы героя этого уровня:
 * обычный моб держит ~3-4 удара и снимает ~6% HP за попадание, босс — ~35 ударов и ~13% HP.
 */
function normalizeMonsters(db: GameDatabase): void {
  const normals = db.monsters
    .filter((m) => m && !m.isBoss && m.mapHint >= 1)
    .sort((a, b) => a.hp - b.hp || a.id - b.id);
  const levelOf = new Map<number, number>();
  normals.forEach((m, i) => {
    levelOf.set(m.id, normals.length <= 1 ? 1 : 1 + Math.round((44 * i) / (normals.length - 1)));
  });
  for (const m of db.monsters) {
    if (!m || levelOf.has(m.id) || m.mapHint < 1) continue;
    const sameMap = normals.filter((n) => n.mapHint === m.mapHint);
    let lvl: number;
    if (sameMap.length > 0) {
      lvl = sameMap.reduce((acc, n) => acc + (levelOf.get(n.id) || 1), 0) / sameMap.length + 3;
    } else {
      lvl = 1 + (44 * Math.min(m.mapHint, 44)) / 44;
    }
    levelOf.set(m.id, Math.max(1, Math.min(46, Math.round(lvl))));
  }

  for (const m of db.monsters) {
    const lvl = levelOf.get(m.id);
    if (!m || lvl == null) continue;
    const heroAtk = expectedHeroAtk(lvl);
    const heroHp = expectedHeroHp(lvl);
    const heroDef = expectedHeroDef(lvl);
    const mobDef = Math.round(2 + lvl * 3);
    const hitsToKill = m.isBoss ? 35 : 3.4;
    const hpShare = m.isBoss ? 0.13 : 0.06;
    const wanted = heroHp * hpShare; // желаемый урон по герою ПОСЛЕ защиты
    // Обращаем mitigatedDamage: r^2 / (r + 0.7*def) = wanted
    const k = 0.7 * heroDef;
    const rawAtk = (wanted + Math.sqrt(wanted * wanted + 4 * wanted * k)) / 2;
    const mitig = (heroAtk * heroAtk) / (heroAtk + 0.7 * mobDef);
    m.level = lvl;
    m.def = mobDef;
    m.hp = Math.round(mitig * hitsToKill);
    m.atk = Math.round(rawAtk);
    m.xp = Math.round(Math.max(12, xpForNextLevel(lvl) / (14 + lvl * 0.3)) * (m.isBoss ? 6 : 1));
    m.gold = Math.round((6 + lvl * 4) * (m.isBoss ? 5 : 1));
  }
}

/** Прирост маны в секунду: базовая регенерация + пассив «Кровь мага». */
export function heroManaRegen(hero: HeroState): number {
  return 1.8 + hero.level * 0.25 + (hero.skillLevels[11] || 0) * 1.2;
}

export function recomputeHeroStats(hero: HeroState, db: GameDatabase): void {
  const passiveArmorLvl = hero.skillLevels[6] || 0; // Природная броня: +20% защиты за уровень
  const passivePotLvl = hero.skillLevels[7] || 0; // Скрытый потенциал: +2 к силе/ловкости/интеллекту за уровень
  const passivePowerLvl = hero.skillLevels[8] || 0; // Несокрушимая мощь: +6 силы за уровень
  const passiveAgiLvl = hero.skillLevels[9] || 0; // Молниеносность: +6 ловкости за уровень
  const passiveMindLvl = hero.skillLevels[10] || 0; // Ясный разум: +6 интеллекта за уровень
  const passiveBladeLvl = hero.skillLevels[12] || 0; // Танец клинка: +5% крита за уровень

  const INT_TO_MP = 3; // 1 пункт интеллекта = 3 маны

  let bonusHp = 0;
  let bonusMp = (passivePotLvl * 2 + passiveMindLvl * 6) * INT_TO_MP;
  let bonusStr = passivePowerLvl * 6 + passivePotLvl * 2;
  let bonusAgi = passiveAgiLvl * 6 + passivePotLvl * 2;
  let bonusAtk = 0;
  let bonusDef = 0;
  let lifesteal = 0;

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
    if (item.cat === 1) {
      // Оружие: atk..def — диапазон урона, защиты оно не даёт.
      const [lo, hi] = weaponDamageRange(item);
      bonusAtk += (lo + hi) / 2;
    } else {
      bonusAtk += item.atk;
      bonusDef += item.def;
    }
    lifesteal += item.lifesteal;
  }

  const totalStr = hero.baseStr + bonusStr;
  const totalAgi = hero.baseAgi + bonusAgi;

  const prevMaxHp = hero.maxHp || 180;
  const prevMaxMp = hero.maxMp || 90;

  hero.maxHp = Math.max(120, 100 + (hero.level - 1) * 24 + totalStr * 3 + bonusHp);
  hero.maxMp = Math.max(60, 60 + (hero.level - 1) * 10 + bonusMp);

  const rawAtk = 10 + hero.level * 2 + Math.floor(totalStr * 0.45) + Math.floor(totalAgi * 0.2) + bonusAtk * 0.5;
  const rawDef =
    (4 + hero.level * 1.2 + Math.floor(totalAgi * 0.25) + bonusDef * 0.4) * (1 + passiveArmorLvl * 0.2);

  hero.atk = hero.titanPowerTimer > 0 ? Math.round(rawAtk * 1.42) : Math.round(rawAtk);
  hero.def = hero.titanPowerTimer > 0 ? Math.round(rawDef * 1.32) : Math.round(rawDef);
  hero.critChance = Math.min(60, Math.round(6 + totalAgi * 0.3 + passiveBladeLvl * 5));
  hero.lifesteal = Math.min(35, lifesteal);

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
      ? [6, 2, 7, 11, 3, 0, 1, 4, 5, 10, 9, 8, 12]
      : tactic === 'BERSERK'
      ? [0, 8, 12, 1, 2, 5, 3, 4, 11, 6, 7, 9, 10]
      : [0, 2, 3, 6, 1, 4, 8, 11, 5, 7, 9, 10, 12];

  for (const sIdx of order) {
    const skill = db.skills[sIdx];
    if (!skill) continue;
    const curLvl = hero.skillLevels[sIdx] || 0;
    if (curLvl < 5) {
      hero.skillLevels[sIdx] = curLvl + 1;
      hero.skillPoints -= 1;
      recomputeHeroStats(hero, db);
      pushLog(state, 'SYSTEM', `Изучен навык «${skill.name}» (ур. ${curLvl + 1})`);
      pushEffect(state, { kind: 'SKILL_LEARN', x: hero.x, y: hero.y, radius: 1.4, ttl: 1.1, variant: sIdx });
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
  potions.sort((a, b) => (kind === 'HP' ? a.item.hp - b.item.hp : a.item.mp - b.item.mp));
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
    pushEffect(state, { kind: 'MANA', x: hero.x, y: hero.y, radius: 0.9, ttl: 0.7 });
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
  const hpTarget = hpPotions.find((p) => hero.level >= p.reqLevel) || hpPotions[0];
  const mpTarget = mpPotions.find((p) => hero.level >= p.reqLevel) || mpPotions[0];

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

export const FINAL_MAP_ID = 44;
const FINAL_GATE_MAP_ID = 32;
const STORY_PORTAL_GROUP = 99;

/**
 * В исходных данных карта «Небытие» (44) не связана порталами: в оригинале переход скриптовый.
 * Добавляем врата из «Логова орков» в Небытие и обратный портал в лагерь. Вызов идемпотентен.
 */
export function ensureStoryPortals(maps: MapData[]): void {
  const gate = maps[FINAL_GATE_MAP_ID];
  const finale = maps[FINAL_MAP_ID];
  if (!gate || !finale) return;
  if (!gate.portals.some((p) => p[1] === FINAL_MAP_ID)) {
    gate.portals.push([STORY_PORTAL_GROUP, FINAL_MAP_ID, 24, 24]);
  }
  if (!finale.portals.some((p) => p[1] === 1)) {
    finale.portals.push([STORY_PORTAL_GROUP, 1, 28, 30]);
  }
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
  void mapTier;
  const scale = 1;
  const maxHp = Math.max(30, Math.round(def.hp * scale));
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
    atk: Math.max(4, Math.round(def.atk * scale)),
    def: Math.max(2, Math.round(def.def * scale)),
    xp: Math.max(5, Math.round(def.xp * scale)),
    gold: Math.max(3, Math.round(def.gold * scale)),
    aggro: false,
    attackCooldown: 0.4 + Math.random() * 0.5,
    stunTimer: 0,
    slowTimer: 0,
    hurtTimer: 0,
    wanderTimer: 1 + Math.random() * 2,
    animPhase: Math.random() * 10,
    faceRight: Math.random() < 0.5,
    animState: 'IDLE',
    walkPhase: Math.random() * 4,
    attackWindup: 0,
    attackAnim: 0,
    deathTimer: 0,
    wanderTarget: null,
    path: [],
    repathTimer: Math.random() * 0.5,
    returning: false,
    stuckTimer: 0,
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
  const [hx, hy] = findNearestWalkable(map, spawnX ?? defaultX, spawnY ?? defaultY);
  state.hero.x = hx;
  state.hero.y = hy;
  state.hero.dir = 2;
  state.hero.animState = 'IDLE';

  const reachMask = computeReachableMask(map, hx, hy);

  const finalQuestActive = state.activeQuestIdx >= db.quests.length - 1;
  state.portals = resolvePortalsForMap(maps, safeId)
    // Врата в Небытие открываются только на последнем задании.
    .filter((p) => p.dstMap !== FINAL_MAP_ID || finalQuestActive)
    .map((p) => {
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

  const targetEnemyCount = safeId === 1 ? 6 : Math.min(16, Math.max(8, Math.floor((map.w * map.h) / 95)));
  let tries = 0;
  while (candidatePoints.length < targetEnemyCount && tries < 240) {
    tries++;
    const rx = 2 + Math.floor(Math.random() * Math.max(1, map.w - 4));
    const ry = 2 + Math.floor(Math.random() * Math.max(1, map.h - 4));
    if (isWalkable(map, rx, ry) && reachMask[ry * map.w + rx] === 1) {
      candidatePoints.push([rx, ry]);
    }
  }

  for (let i = 0; i < Math.min(targetEnemyCount, candidatePoints.length); i++) {
    const [ex, ey] = candidatePoints[i];
    if (Math.hypot(ex - hx, ey - hy) < (safeId === 1 ? 7.5 : 4.5)) continue;

    let def: MonsterDef;
    if (i === candidatePoints.length - 1 && bossDefs.length > 0) {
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
    if (Math.hypot(nx - hx, ny - hy) > 2.5) {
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
  state.zones = [];
  pushEffect(state, { kind: 'PORTAL', x: state.hero.x, y: state.hero.y, radius: 1.4, ttl: 0.8 });

  revealFogAroundHero(state, map);
  pushLog(state, 'SYSTEM', `Вход в локацию: ${map.name}`);
}

export function revealFogAroundHero(state: SimulationState, map: MapData): void {
  const set = new Set(state.exploredCells[map.id] || []);
  const hx = Math.round(state.hero.x);
  const hy = Math.round(state.hero.y);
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
  state.exploredCells[map.id] = Array.from(set);
}

export function createInitialSimulation(maps: MapData[], db: GameDatabase): SimulationState {
  normalizeDatabase(db);
  ensureStoryPortals(maps);
  const weakest = (cat: number): number | null => {
    const list = db.items.filter((i) => i && i.cat === cat);
    if (list.length === 0) return null;
    return list.reduce((a, b) => (itemPowerScore(b) < itemPowerScore(a) ? b : a)).id;
  };
  const starterWeapon = weakest(1);
  const starterArmor = weakest(3);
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
    walkPhase: 0,
    level: 1,
    xp: 0,
    xpNext: 120,
    hp: 190,
    maxHp: 0,
    mp: 95,
    maxMp: 0,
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
    enemies: [],
    drops: [],
    resources: [],
    npcs: [],
    portals: [],
    floatingTexts: [],
    effects: [],
    zones: [],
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
      moveVec: [0, 0],
      portalDst: null,
      pathPreview: [],
    },
    mapClearTimeSec: 0,
    recentDamageTaken: 0,
  };

  loadMapIntoState(state, maps, db, 1, 14, 15);
  return state;
}

/** Опыт до следующего уровня: степенная кривая, чтобы 45-й уровень из заданий был достижим. */
export function xpForNextLevel(level: number): number {
  return Math.round(60 + 40 * Math.pow(level, 1.65));
}

function awardXpAndCheckLevel(state: SimulationState, db: GameDatabase, xpGain: number): void {
  const { hero } = state;
  hero.xp += xpGain;
  while (hero.xp >= hero.xpNext) {
    hero.xp -= hero.xpNext;
    hero.level += 1;
    hero.xpNext = xpForNextLevel(hero.level);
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
    pushLog(state, 'SYSTEM', `Бурхан достиг ${hero.level} уровня! Получено очко навыков.`);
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
  } else {
    state.phase = 'VICTORY';
    pushLog(state, 'SYSTEM', 'Все задания выполнены — Бурхан прошёл игру!');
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

function handleEnemyKilled(state: SimulationState, db: GameDatabase, enemy: EnemyEntity): void {
  const { hero } = state;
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

/**
 * Сглаженное снижение урона защитой: чем выше защита относительно атаки, тем меньше урон,
 * но он никогда не обнуляется (минимум 6% от «сырого» значения).
 */
export function mitigatedDamage(raw: number, def: number): number {
  const r = Math.max(1, raw);
  return Math.max(r * 0.06, (r * r) / (r + Math.max(0, def) * 0.7));
}

/** Добавляет визуальный эффект; список ограничен, чтобы при массовых боях не копились тысячи частиц. */
export function pushEffect(
  state: SimulationState,
  fx: Omit<VisualEffect, 'id' | 'maxTtl'> & { maxTtl?: number }
): void {
  if (state.effects.length > 140) state.effects.splice(0, state.effects.length - 140);
  state.effects.push({ ...fx, id: nextUid('fx'), maxTtl: fx.maxTtl ?? fx.ttl });
}

export function isEnemyAlive(e: EnemyEntity): boolean {
  return e.hp > 0 && e.deathTimer <= 0;
}

function damageEnemy(
  state: SimulationState,
  db: GameDatabase,
  enemy: EnemyEntity,
  rawDamage: number,
  isSkill = false
): void {
  const { hero } = state;
  if (!isEnemyAlive(enemy)) return;

  const isCrit = Math.random() * 100 < hero.critChance;
  const variance = 0.88 + Math.random() * 0.24;
  const mitigated = mitigatedDamage(rawDamage * variance, enemy.def);
  const dmg = Math.max(1, Math.round(mitigated * (isCrit ? 1.65 : 1)));

  enemy.hp -= dmg;
  enemy.aggro = true;
  enemy.returning = false;
  enemy.hurtTimer = 0.18;

  if (hero.lifesteal > 0) {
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

  pushEffect(state, {
    kind: isCrit ? 'CRIT_BURST' : 'HIT_SPARK',
    x: enemy.x,
    y: enemy.y - 0.15,
    radius: isCrit ? 0.9 : 0.55,
    ttl: isCrit ? 0.38 : 0.26,
    angle: Math.atan2(enemy.y - hero.y, enemy.x - hero.x),
    variant: isSkill ? 1 : 0,
  });

  if (isCrit) soundFx.crit();
  else soundFx.slash();

  if (enemy.hp <= 0) {
    enemy.hp = 0;
    enemy.deathTimer = ENEMY_DEATH_ANIM_SEC;
    enemy.animState = 'DEAD';
    enemy.attackWindup = 0;
    enemy.attackAnim = 0;
    handleEnemyKilled(state, db, enemy);
  }
}

export const ENEMY_DEATH_ANIM_SEC = 0.75;

/** Урон по герою от моба. Возвращает true, если герой погиб и карта была перезагружена. */
function damageHero(
  state: SimulationState,
  maps: MapData[],
  db: GameDatabase,
  enemy: EnemyEntity
): boolean {
  const { hero } = state;
  const enemyRaw = enemy.atk * (0.9 + Math.random() * 0.2);
  const dmg = Math.max(1, Math.round(mitigatedDamage(enemyRaw, hero.def)));
  hero.hp = Math.max(0, hero.hp - dmg);
  state.recentDamageTaken += dmg;
  hero.hurtTimer = 0.22;
  soundFx.hit();
  state.floatingTexts.push({
    id: nextUid('ft'),
    x: hero.x,
    y: hero.y - 0.6,
    text: `-${dmg}`,
    color: '#F87171',
    ttl: 0.75,
    maxTtl: 0.75,
  });

  // «Щит молний»: каждый атакующий враг получает удар молнией.
  if (hero.lightningShieldOn && hero.hp > 0 && hero.mp >= 4 && isEnemyAlive(enemy)) {
    hero.mp = Math.max(0, hero.mp - 4);
    const shieldDmg = 18 + (hero.skillLevels[4] || 1) * 12 + Math.round(hero.atk * 0.35);
    state.effects.push({
      id: nextUid('fx'),
      kind: 'LIGHTNING',
      x: enemy.x,
      y: enemy.y,
      radius: 1.2,
      ttl: 0.3,
      maxTtl: 0.3,
    });
    damageEnemy(state, db, enemy, shieldDmg, true);
    if (hero.mp < 8) hero.lightningShieldOn = false;
  }

  if (hero.hp <= 0) {
    hero.deaths += 1;
    pushLog(state, 'SYSTEM', 'Бурхан пал в бою и возродился в Марьиной роще.');
    hero.hp = hero.maxHp;
    hero.mp = hero.maxMp;
    hero.lightningShieldOn = false;
    state.recentDamageTaken = 0;
    loadMapIntoState(state, maps, db, 1, 14, 15);
    return true;
  }
  return false;
}

export const MOVE_VECTORS: Partial<Record<VirtualKey, [number, number]>> = {
  UP: [0, -1],
  DOWN: [0, 1],
  LEFT: [-1, 0],
  RIGHT: [1, 0],
};

export function isMovementKey(key: VirtualKey): boolean {
  return key === 'MOVE' || MOVE_VECTORS[key] !== undefined;
}

/**
 * Направление взгляда с гистерезисом: при движении под углом спрайт не мерцает
 * между «лицом» и «боком» на каждом кадре.
 */
export function stickyDirFromDelta(dx: number, dy: number, prev: Direction): Direction {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  const prevVertical = prev === 0 || prev === 2;
  if (prevVertical) {
    if (ax > ay * 1.3) return dx < 0 ? 1 : 3;
    return dy < 0 ? 0 : 2;
  }
  if (ay > ax * 1.3) return dy < 0 ? 0 : 2;
  return dx < 0 ? 1 : 3;
}

export const HERO_SPEED = 4.4;

/**
 * Двигает точку (x, y) на step в направлении (dx, dy) с проскальзыванием вдоль стен.
 * Возвращает фактически пройденное смещение [mx, my].
 */
export function slideMove(
  map: MapData,
  pos: { x: number; y: number },
  dx: number,
  dy: number,
  step: number
): [number, number] {
  const len = Math.hypot(dx, dy);
  if (len < 1e-6 || step <= 0) return [0, 0];
  const ux = dx / len;
  const uy = dy / len;

  const attempts: [number, number][] = [[ux * step, uy * step]];
  if (Math.abs(ux) > 1e-6 && Math.abs(uy) > 1e-6) {
    // Скольжение вдоль стены: полный шаг по оси с большей составляющей, затем по другой.
    if (Math.abs(ux) >= Math.abs(uy)) {
      attempts.push([Math.sign(ux) * step, 0], [0, Math.sign(uy) * step]);
    } else {
      attempts.push([0, Math.sign(uy) * step], [Math.sign(ux) * step, 0]);
    }
  }

  for (const [mx, my] of attempts) {
    const nx = pos.x + mx;
    const ny = pos.y + my;
    if (canStepTo(map, pos.x, pos.y, nx, ny)) {
      pos.x = nx;
      pos.y = ny;
      return [mx, my];
    }
  }
  return [0, 0];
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

  const [mx, my] = slideMove(map, hero, dx, dy, HERO_SPEED * dt);
  const moved = Math.hypot(mx, my);

  if (moved > 1e-6) {
    // Взгляд — по реально пройденному смещению, чтобы при скольжении вдоль стены герой не «стоял боком».
    hero.dir = stickyDirFromDelta(mx, my, hero.dir);
    hero.walkPhase += moved;
    if (hero.animTimer <= 0) hero.animState = 'WALK';
    revealFogAroundHero(state, map);
  } else {
    // Упёрся в стену — не изображаем ходьбу на месте.
    hero.dir = stickyDirFromDelta(dx, dy, hero.dir);
    if (hero.animTimer <= 0) hero.animState = 'IDLE';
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
  if (activeQuest && state.currentMapId === activeQuest.targetMap && !state.completedQuests.includes(activeQuest.id)) {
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

  const moveVec = key === 'MOVE' ? state.botIntent.moveVec : MOVE_VECTORS[key];
  if (moveVec) {
    performHeroMove(state, map, moveVec[0], moveVec[1], dt);
    return;
  }

  switch (key) {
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

      let target: EnemyEntity | null = null;
      let bestD = 1.75;
      for (const enemy of state.enemies) {
        if (!isEnemyAlive(enemy)) continue;
        const d = Math.hypot(enemy.x - hero.x, enemy.y - hero.y);
        if (d <= bestD) {
          bestD = d;
          target = enemy;
        }
      }
      if (target) hero.dir = dirFromDelta(target.x - hero.x, target.y - hero.y);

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
        x: hero.x,
        y: hero.y - 0.1,
        radius: 0.9,
        ttl: 0.24,
        maxTtl: 0.24,
        angle: Math.atan2(fy, fx),
      });

      if (target) {
        damageEnemy(state, db, target, hero.atk, false);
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
      const baseDmg = def.dmg * 0.5 + hero.atk * 0.9 + lvl * 14;
      for (const e of [...state.enemies]) {
        if (isEnemyAlive(e) && Math.hypot(e.x - hero.x, e.y - hero.y) <= 2.9) {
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
      hero.titanPowerTimer = 14 + lvl * 2;
      recomputeHeroStats(hero, db);
      soundFx.spell();
      pushEffect(state, { kind: 'TITAN', x: hero.x, y: hero.y, radius: 1.8, ttl: 0.9 });
      pushLog(state, 'COMBAT', `Активирована «${def.name}» (+42% АТК)`);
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
      const baseDmg = def.dmg * 0.5 + hero.atk * 0.7 + lvl * 12;
      for (const e of [...state.enemies]) {
        if (isEnemyAlive(e) && Math.hypot(e.x - hero.x, e.y - hero.y) <= 2.6) {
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
      let bestD = 6.0;
      for (const e of state.enemies) {
        if (!isEnemyAlive(e)) continue;
        const d = Math.hypot(e.x - hero.x, e.y - hero.y);
        if (d < bestD) {
          bestD = d;
          target = e;
        }
      }
      // Без цели стрела впустую не тратится.
      if (!target) break;

      hero.mp -= def.mpCost;
      hero.skillCooldowns[3] = def.cooldown;
      hero.animState = 'CAST';
      hero.animTimer = 0.42;
      soundFx.spell();

      hero.dir = dirFromDelta(target.x - hero.x, target.y - hero.y);
      const lineLen = 7.0;
      const ux = (target.x - hero.x) / Math.max(0.001, bestD);
      const uy = (target.y - hero.y) / Math.max(0.001, bestD);
      pushEffect(state, {
        kind: 'ICE_LANCE',
        x: hero.x,
        y: hero.y,
        radius: lineLen,
        ttl: 0.55,
        angle: Math.atan2(uy, ux),
      });
      // «Пробивает врагов по прямой линии»: урон получают все на линии выстрела.
      const lanceDmg = def.dmg * 0.5 + hero.atk * 1.0 + lvl * 14;
      for (const e of [...state.enemies]) {
        if (!isEnemyAlive(e)) continue;
        const rx = e.x - hero.x;
        const ry = e.y - hero.y;
        const along = rx * ux + ry * uy;
        const across = Math.abs(rx * uy - ry * ux);
        if (along > 0 && along <= lineLen && across <= 0.95) {
          e.slowTimer = Math.max(e.slowTimer, 3.5);
          damageEnemy(state, db, e, lanceDmg, true);
        }
      }
      pushLog(state, 'COMBAT', `Выпущена «${def.name}»`);
      break;
    }
    case 'SKILL_Q': {
      const lvl = hero.skillLevels[4] || 0;
      if (lvl <= 0 || hero.skillCooldowns[4] > 0) break;
      hero.lightningShieldOn = !hero.lightningShieldOn;
      hero.skillCooldowns[4] = 3.0;
      pushEffect(state, {
        kind: hero.lightningShieldOn ? 'SHIELD_ON' : 'SHIELD_OFF',
        x: hero.x,
        y: hero.y,
        radius: 1.5,
        ttl: 0.7,
      });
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
      // «Серия ледяных взрывов на 5 секунд»: зона урона, которая тикает раз в секунду.
      state.zones.push({
        id: nextUid('zone'),
        kind: 'BLIZZARD',
        x: hero.x,
        y: hero.y,
        radius: 3.4,
        ttl: 5.0,
        tickTimer: 0,
        tickInterval: 1.0,
        dmg: def.dmg * 0.35 + hero.atk * 0.5 + lvl * 10,
      });
      pushLog(state, 'COMBAT', `Вызвано «${def.name}»`);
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
      // 4. Portal
      {
        const wanted = state.botIntent.portalDst;
        let chosen: PortalPoint | null = null;
        let chosenD = Infinity;
        for (const portal of state.portals) {
          const d = Math.hypot(portal.x - hero.x, portal.y - hero.y);
          if (d > 1.55) continue;
          const isWanted = wanted != null && portal.dstMap === wanted;
          if (isWanted && (chosen === null || chosen.dstMap !== wanted || d < chosenD)) {
            chosen = portal;
            chosenD = d;
          } else if ((wanted == null || chosen === null || chosen.dstMap !== wanted) && d < chosenD) {
            chosen = portal;
            chosenD = d;
          }
        }
        if (chosen) {
          soundFx.portal();
          state.botIntent.portalDst = null;
          loadMapIntoState(state, maps, db, chosen.dstMap, chosen.dstX, chosen.dstY);
          return;
        }
      }
      break;
    }
    default:
      break;
  }
}

// ───────────────────────────── ИИ мобов ─────────────────────────────

const ENEMY_CHASE_SPEED = 2.35;
const ENEMY_BOSS_CHASE_SPEED = 2.55;
const ENEMY_WANDER_SPEED = 0.95;
const ENEMY_RETURN_SPEED = 3.2;
const ENEMY_WANDER_RADIUS = 3.5;
const ENEMY_SEPARATION = 0.8;

function enemyAttackRange(e: EnemyEntity): number {
  return e.isBoss ? 1.5 : 1.25;
}

/**
 * Двигает моба к точке: напрямую при прямой видимости, иначе по пути A* (пересчёт раз в ~0.6 с).
 * Возвращает пройденное расстояние.
 */
function steerEnemyToward(
  map: MapData,
  e: EnemyEntity,
  tx: number,
  ty: number,
  speed: number,
  dt: number,
  allowPath: boolean
): number {
  let gx = tx;
  let gy = ty;

  if (allowPath && !hasLineOfSight(map, e.x, e.y, tx, ty)) {
    if (e.path.length === 0 || e.repathTimer <= 0) {
      const res = findPathAStarFull(map, e.x, e.y, tx, ty, 450);
      e.path = res.path;
      e.repathTimer = 0.6 + Math.random() * 0.3;
    }
    while (e.path.length > 0 && Math.hypot(e.path[0][0] - e.x, e.path[0][1] - e.y) < 0.22) {
      e.path.shift();
    }
    if (e.path.length > 0) {
      gx = e.path[0][0];
      gy = e.path[0][1];
    }
  } else {
    e.path = [];
  }

  const dx = gx - e.x;
  const dy = gy - e.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 0.02) return 0;

  const step = Math.min(dist, speed * dt);
  const [mx, my] = slideMove(map, e, dx, dy, step);
  const moved = Math.hypot(mx, my);
  if (moved > 1e-6) {
    if (Math.abs(mx) > 0.15 * moved) e.faceRight = mx > 0;
    e.dir = dirFromDelta(mx, my);
    e.walkPhase += moved * 3.0;
  }
  return moved;
}

/** Мягкое расталкивание: мобы не склеиваются друг с другом и не наезжают на героя. */
function separateEnemy(state: SimulationState, map: MapData, e: EnemyEntity, dt: number): void {
  let px = 0;
  let py = 0;
  const consider = (ox: number, oy: number, minDist: number) => {
    const dx = e.x - ox;
    const dy = e.y - oy;
    const d = Math.hypot(dx, dy);
    if (d >= minDist) return;
    if (d < 0.001) {
      const a = Math.random() * Math.PI * 2;
      px += Math.cos(a);
      py += Math.sin(a);
      return;
    }
    const k = (minDist - d) / minDist;
    px += (dx / d) * k;
    py += (dy / d) * k;
  };

  for (const o of state.enemies) {
    if (o === e || !isEnemyAlive(o)) continue;
    consider(o.x, o.y, ENEMY_SEPARATION);
  }
  consider(state.hero.x, state.hero.y, 0.85);

  const len = Math.hypot(px, py);
  if (len < 1e-4) return;
  const push = Math.min(2.2 * dt, 0.12);
  slideMove(map, e, px, py, push);
}

/**
 * Обновляет мобов. Возвращает true, если герой погиб (карта перезагружена и дальнейшие обновления бессмысленны).
 */
function updateEnemies(
  state: SimulationState,
  maps: MapData[],
  db: GameDatabase,
  map: MapData,
  dt: number
): boolean {
  const { hero } = state;

  for (let i = state.enemies.length - 1; i >= 0; i--) {
    const e = state.enemies[i];

    // Труп: проигрывает анимацию смерти и исчезает.
    if (e.hp <= 0 || e.deathTimer > 0) {
      e.deathTimer -= dt;
      e.animState = 'DEAD';
      if (e.deathTimer <= 0) state.enemies.splice(i, 1);
      continue;
    }

    e.animPhase += dt * 3;
    e.hurtTimer = Math.max(0, e.hurtTimer - dt);
    e.attackCooldown = Math.max(0, e.attackCooldown - dt);
    e.repathTimer = Math.max(0, e.repathTimer - dt);
    e.attackAnim = Math.max(0, e.attackAnim - dt);

    if (e.stunTimer > 0) {
      e.stunTimer = Math.max(0, e.stunTimer - dt);
      e.attackWindup = 0;
      e.attackAnim = 0;
      e.animState = 'HURT';
      continue;
    }

    const slowMult = e.slowTimer > 0 ? 0.55 : 1.0;
    if (e.slowTimer > 0) e.slowTimer = Math.max(0, e.slowTimer - dt);

    const dist = Math.hypot(hero.x - e.x, hero.y - e.y);
    const spawnDist = Math.hypot(e.spawnX - e.x, e.spawnY - e.y);
    const aggroRange = e.isBoss ? 7.0 : 5.2;
    const range = enemyAttackRange(e);

    // Агро / потеря цели.
    if (!e.aggro && !e.returning && dist < aggroRange) {
      e.aggro = true;
      e.path = [];
    } else if (e.aggro && (dist > 12 || spawnDist > 16)) {
      e.aggro = false;
      e.returning = true;
      e.attackWindup = 0;
      e.path = [];
    }

    let moved = 0;

    if (e.attackWindup > 0) {
      // Замах: моб стоит на месте, урон наносится в конце, если герой всё ещё рядом.
      e.dir = dirFromDelta(hero.x - e.x, hero.y - e.y);
      if (Math.abs(hero.x - e.x) > 0.15) e.faceRight = hero.x > e.x;
      e.attackWindup -= dt;
      if (e.attackWindup <= 0) {
        e.attackWindup = 0;
        if (Math.hypot(hero.x - e.x, hero.y - e.y) <= range + 0.45) {
          if (damageHero(state, maps, db, e)) return true;
        }
      }
    } else if (e.hurtTimer > 0.1) {
      // Короткая реакция на удар — моб на мгновение сбивается с шага.
    } else if (e.aggro) {
      e.wanderTarget = null;
      if (Math.abs(hero.x - e.x) > 0.15) e.faceRight = hero.x > e.x;
      if (dist <= range) {
        e.dir = dirFromDelta(hero.x - e.x, hero.y - e.y);
        if (e.attackCooldown <= 0) {
          e.attackCooldown = e.isBoss ? 1.5 : 1.7;
          e.attackWindup = e.isBoss ? 0.4 : 0.34;
          e.attackAnim = 0.55;
        }
      } else {
        const speed = (e.isBoss ? ENEMY_BOSS_CHASE_SPEED : ENEMY_CHASE_SPEED) * slowMult;
        moved = steerEnemyToward(map, e, hero.x, hero.y, speed, dt, true);
      }
    } else if (e.returning) {
      e.hp = Math.min(e.maxHp, e.hp + e.maxHp * 0.2 * dt);
      if (spawnDist < 0.3) {
        e.returning = false;
        e.wanderTimer = 1 + Math.random() * 2;
        e.path = [];
      } else {
        moved = steerEnemyToward(map, e, e.spawnX, e.spawnY, ENEMY_RETURN_SPEED * slowMult, dt, true);
      }
    } else {
      // Спокойное блуждание у точки спавна.
      if (e.wanderTarget) {
        const [wx, wy] = e.wanderTarget;
        if (Math.hypot(wx - e.x, wy - e.y) < 0.2 || e.stuckTimer > 0.8) {
          e.wanderTarget = null;
          e.stuckTimer = 0;
          e.wanderTimer = 1.5 + Math.random() * 3.0;
        } else {
          moved = steerEnemyToward(map, e, wx, wy, ENEMY_WANDER_SPEED * slowMult, dt, false);
          e.stuckTimer = moved < 1e-4 ? e.stuckTimer + dt : 0;
        }
      } else {
        e.wanderTimer -= dt;
        if (e.wanderTimer <= 0) {
          let picked: [number, number] | null = null;
          for (let attempt = 0; attempt < 6 && !picked; attempt++) {
            const ang = Math.random() * Math.PI * 2;
            const r = 1 + Math.random() * (ENEMY_WANDER_RADIUS - 1);
            const cx = Math.round(e.spawnX + Math.cos(ang) * r);
            const cy = Math.round(e.spawnY + Math.sin(ang) * r);
            if (isWalkable(map, cx, cy) && hasLineOfSight(map, e.x, e.y, cx, cy)) {
              picked = [cx, cy];
            }
          }
          if (picked) {
            e.wanderTarget = picked;
            e.stuckTimer = 0;
          } else {
            e.wanderTimer = 0.8;
          }
        }
      }
    }

    separateEnemy(state, map, e, dt);

    e.animState =
      e.attackAnim > 0 || e.attackWindup > 0
        ? 'ATTACK'
        : e.hurtTimer > 0.1
        ? 'HURT'
        : moved > 1e-4
        ? 'WALK'
        : 'IDLE';
  }
  return false;
}

function updateZones(state: SimulationState, db: GameDatabase, dt: number): void {
  for (let i = state.zones.length - 1; i >= 0; i--) {
    const z = state.zones[i];
    z.ttl -= dt;
    z.tickTimer -= dt;
    if (z.tickTimer <= 0 && z.ttl > -z.tickInterval * 0.5) {
      z.tickTimer += z.tickInterval;
      state.effects.push({
        id: nextUid('fx'),
        kind: 'BLIZZARD',
        x: z.x,
        y: z.y,
        radius: z.radius,
        ttl: 0.6,
        maxTtl: 0.6,
      });
      for (const e of [...state.enemies]) {
        if (isEnemyAlive(e) && Math.hypot(e.x - z.x, e.y - z.y) <= z.radius) {
          e.slowTimer = Math.max(e.slowTimer, 1.5);
          damageEnemy(state, db, e, z.dmg, true);
        }
      }
    }
    if (z.ttl <= 0) state.zones.splice(i, 1);
  }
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
  }

  hero.hp = Math.min(hero.maxHp, hero.hp + (1.2 + hero.level * 0.2) * dt);
  hero.mp = Math.min(hero.maxMp, hero.mp + heroManaRegen(hero) * dt);

  // Ходьба — только пока действительно идём: если в этот тик движения нет, возвращаемся в IDLE.
  const wantsMove = isMovementKey(chosenKey);
  if (!wantsMove && hero.animTimer <= 0) {
    hero.animState = 'IDLE';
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

  updateZones(state, db, dt);
  if (updateEnemies(state, maps, db, map, dt)) return;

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
