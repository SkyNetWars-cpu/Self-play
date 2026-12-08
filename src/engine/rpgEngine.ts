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
  computeMapHops,
  computeReachableMask,
  findNearestReachable,
  findNearestWalkable,
  findNextMapToward,
  findPathAStarFull,
  findPathAStar,
  isWalkable,
} from './pathfinding';
import { buildRouteNetwork } from './routePlanner';
import {
  ALLY_ATTACK_INTERVAL,
  HERO_ATTACK_INTERVAL,
  loadoutValue,
  mapNeighbors,
  optimizeRunes,
  profileOf,
  assessMapThreat,
  referenceEnemy,
  routesFrom,
} from './aiPlanner';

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
  state.companion?.remoteWorld?.enemies?.forEach((e) => scan(e.uid));
  state.companion?.remoteWorld?.drops?.forEach((d) => scan(d.uid));
  state.companion?.remoteWorld?.resources?.forEach((r) => scan(r.uid));
  state.companion?.remoteWorld?.npcs?.forEach((n) => scan(n.uid));
  uidCounter = max;
}

function isCompanionActor(state: SimulationState, actor: HeroState): boolean {
  return Boolean(state.companion?.hero && actor === state.companion.hero);
}

function actorDisplayName(state: SimulationState, actor: HeroState): string {
  return isCompanionActor(state, actor) ? 'Тарен' : 'Бурхан';
}

function isActorOnCurrentMap(state: SimulationState, actor: HeroState): boolean {
  if (!isCompanionActor(state, actor)) return true;
  return state.companion.lastMapId === state.currentMapId;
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
    item.lifesteal * 7.0 +
    (item.critBonus || 0) * 8.0 +
    (item.moveSpeedBonus || 0) * 3.5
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

function absorbRuneIntoHero(
  state: SimulationState,
  db: GameDatabase,
  hero: HeroState,
  item: ItemDef,
  count: number,
  label: string,
  visible: boolean
): void {
  const score = Math.max(18, itemPowerScore(item));
  const xpPerRune = Math.max(22, Math.round(score * 0.85 + hero.level * 14));
  const totalXp = xpPerRune * count;
  const statPerRune = Math.max(1, Math.round(score / 45));
  const totalStat = statPerRune * count;
  if (item.str + item.atk >= item.agi + item.def) {
    hero.baseStr += totalStat;
  } else {
    hero.baseAgi += totalStat;
  }
  recomputeHeroStats(hero, db);
  hero.hp = Math.min(hero.maxHp, hero.hp + Math.round(hero.maxHp * 0.06 * count));
  hero.mp = Math.min(hero.maxMp, hero.mp + Math.round(hero.maxMp * 0.08 * count));
  awardXpAndCheckLevel(state, db, totalXp, hero);
  pushLog(
    state,
    'LOOT',
    `${label} поглотил руну «${item.name}»${count > 1 ? ` x${count}` : ''}: +${totalXp} XP, +${totalStat} хар.`
  );
  if (visible) {
    state.floatingTexts.push({
      id: nextUid('ft'),
      x: hero.x,
      y: hero.y - 0.85,
      text: `+Руна +${totalXp} XP`,
      color: '#C084FC',
      ttl: 1.2,
      maxTtl: 1.2,
    });
  }
}

export function equipBestFromInventory(
  state: SimulationState,
  db: GameDatabase,
  actor: HeroState = state.hero
): boolean {
  const hero = actor;
  const label = actorDisplayName(state, hero);
  const visible = isActorOnCurrentMap(state, hero);
  let changed = false;
  // Items are judged by what they do for THIS character against the monsters of its current map.
  const isAlly = isCompanionActor(state, hero);
  const ref = referenceEnemy(db, isAlly ? state.companion.lastMapId : state.currentMapId);
  const interval = isAlly ? ALLY_ATTACK_INTERVAL : HERO_ATTACK_INTERVAL;
  const valueNow = () => loadoutValue(hero, db, ref, interval);

  // 1. Equip strongest available gear per slot
  for (const inv of [...hero.inventory]) {
    const item = db.items[inv.itemId];
    if (!item || item.cat < 1 || item.cat > 6) continue;
    if (hero.level < item.reqLevel) continue;
    const slotKey = getSlotKeyForCat(item.cat);
    if (!slotKey) continue;

    const currentId = hero.equipment[slotKey];
    const currentScore = currentId != null && db.items[currentId] ? valueNow() : -1;
    const newScore = loadoutValue(hero, db, ref, interval, { equipment: { ...hero.equipment, [slotKey]: item.id } });

    if (newScore > currentScore * 1.002) {
      if (removeInventoryItem(hero, item.id, 1)) {
        if (currentId != null) addInventoryItem(hero, currentId, 1);
        hero.equipment[slotKey] = item.id;
        changed = true;
        pushLog(state, 'LOOT', `${label} надел: ${item.name} (+${item.atk} АТК / +${item.def} ЗАЩ)`);
      }
    }
  }

  // 2. Salvage obsolete gear in bag (cat 1..6 strictly <= equipped) so bags never fill with unused trash
  let salvagedGold = 0;
  let salvagedCount = 0;
  for (const inv of [...hero.inventory]) {
    const item = db.items[inv.itemId];
    if (!item || item.cat < 1 || item.cat > 6 || inv.qty <= 0) continue;
    if (hero.level < item.reqLevel) continue;
    const slotKey = getSlotKeyForCat(item.cat);
    if (!slotKey) continue;
    const currentId = hero.equipment[slotKey];
    if (currentId == null) continue;
    const currentScore = valueNow();
    if (loadoutValue(hero, db, ref, interval, { equipment: { ...hero.equipment, [slotKey]: item.id } }) <= currentScore) {
      const qty = inv.qty;
      if (removeInventoryItem(hero, item.id, qty)) {
        const gain = Math.max(10, Math.round((item.price || 40) * 0.35)) * qty;
        hero.gold += gain;
        salvagedGold += gain;
        salvagedCount += qty;
        changed = true;
      }
    }
  }
  if (salvagedCount > 0) {
    pushLog(state, 'LOOT', `${label}: разобрано старое снаряжение (${salvagedCount} шт.) -> +${salvagedGold} зол.`);
  }

  // 3. Deduplicate any repeated runes already in the 6 sockets (e.g. 6x Руна Пул from earlier saves)
  const seenSocketRunes = new Set<number>();
  for (let idx = 0; idx < hero.runes.length; idx++) {
    const rId = hero.runes[idx];
    if (rId == null) continue;
    if (seenSocketRunes.has(rId)) {
      hero.runes[idx] = null;
      const dupItem = db.items[rId];
      if (dupItem) {
        absorbRuneIntoHero(state, db, hero, dupItem, 1, label, visible);
      }
      changed = true;
    } else {
      seenSocketRunes.add(rId);
    }
  }

  // 4. Choose the best set of unique runes (socketed + bag) for this character's stats.
  const bagRunes = hero.inventory
    .map((inv) => db.items[inv.itemId])
    .filter((item): item is ItemDef => Boolean(item && item.cat === 7 && hero.level >= item.reqLevel))
    .map((item) => item.id);
  if (bagRunes.length > 0) {
    const socketed = hero.runes.filter((r): r is number => r != null);
    const before = valueNow();
    const best = optimizeRunes(hero, db, ref, interval, [...socketed, ...bagRunes]);
    if (best.value > before * 1.003) {
      const removed = socketed.filter((id) => !best.runes.includes(id));
      const added = best.runes.filter((id): id is number => id != null && !socketed.includes(id));
      for (const id of added) removeInventoryItem(hero, id, 1);
      for (const id of removed) addInventoryItem(hero, id, 1);
      hero.runes = best.runes;
      changed = true;
      const names = added.map((id) => db.items[id]?.name).join(', ');
      pushLog(state, 'LOOT', `${label}: руны подобраны под характеристики (+${Math.round((best.value / before - 1) * 100)}% силы): ${names}`);
    }
  }

  // 4b. Spare runes the partner would socket go to the partner instead of being absorbed.
  const partner = isAlly ? state.hero : state.companion?.hero;
  if (partner && partner.hp > 0 && state.companion.lastMapId === state.currentMapId) {
    const pRef = referenceEnemy(db, state.currentMapId);
    const pInterval = isAlly ? HERO_ATTACK_INTERVAL : ALLY_ATTACK_INTERVAL;
    for (const inv of [...hero.inventory]) {
      const item = db.items[inv.itemId];
      if (!item || item.cat !== 7 || partner.runes.includes(item.id) || partner.level < item.reqLevel) continue;
      const pBefore = loadoutValue(partner, db, pRef, pInterval);
      const pBest = optimizeRunes(partner, db, pRef, pInterval, [...partner.runes.filter((r): r is number => r != null), item.id]);
      if (pBest.value > pBefore * 1.01 && pBest.runes.includes(item.id) && removeInventoryItem(hero, item.id, 1)) {
        addInventoryItem(partner, item.id, 1);
        pushLog(state, 'LOOT', `${label} передал руну «${item.name}» напарнику — ему она полезнее`);
        equipBestFromInventory(state, db, partner);
        changed = true;
      }
    }
  }

  // 5. Immediately absorb any remaining duplicate or weaker runes in bag so runes are never left unused
  for (const inv of [...hero.inventory]) {
    const item = db.items[inv.itemId];
    if (!item || item.cat !== 7 || inv.qty <= 0) continue;
    if (hero.level < item.reqLevel) continue;
    const count = inv.qty;
    if (!removeInventoryItem(hero, item.id, count)) continue;
    absorbRuneIntoHero(state, db, hero, item, count, label, visible);
    changed = true;
  }

  if (changed) {
    recomputeHeroStats(hero, db);
    if (visible) soundFx.loot();
  }
  return changed;
}

export function upgradeAdaptiveSkill(
  state: SimulationState,
  db: GameDatabase,
  tactic: AdaptiveTactic,
  actor: HeroState = state.hero
): boolean {
  const hero = actor;
  if (hero.skillPoints <= 0) return false;
  const isScout = isCompanionActor(state, hero);
  const label = actorDisplayName(state, hero);
  const visible = isActorOnCurrentMap(state, hero);

  // Adapt skill choice to current tactical needs and character class
  const order = isScout
    ? tactic === 'CAUTIOUS'
      ? [13, 6, 3, 7, 15, 11, 9, 12, 14, 10, 8, 2, 0, 1, 4, 5]
      : [3, 15, 13, 14, 9, 12, 8, 6, 7, 11, 10, 2, 0, 1, 4, 5]
    : tactic === 'CAUTIOUS'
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
      pushLog(state, 'SYSTEM', `${label} изучил навык «${skill.name}» (ур. ${curLvl + 1})`);
      if (visible) soundFx.levelUp();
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
  kind: 'HP' | 'MP',
  actor: HeroState = state.hero
): boolean {
  const hero = actor;
  if (hero.potionCooldown > 0) return false;
  const visible = isActorOnCurrentMap(state, hero);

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
    if (visible) {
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
    }
  } else {
    const mana = Math.max(chosen.item.mp, Math.round(hero.maxMp * 0.45));
    hero.mp = Math.min(hero.maxMp, hero.mp + mana);
    if (visible) {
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
  }

  hero.potionCooldown = 2.3;
  if (visible) soundFx.potion();
  return true;
}

export function buyRecommendedSupplies(
  state: SimulationState,
  db: GameDatabase,
  actor: HeroState = state.hero
): boolean {
  const hero = actor;
  const label = actorDisplayName(state, hero);
  const visible = isActorOnCurrentMap(state, hero);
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

  // Trim bloated low-tier potion stacks when carrying plenty of potions
  if (countPotions(hero, db, 'HP') > 9) {
    const hpInv = hero.inventory
      .map((inv) => ({ inv, item: db.items[inv.itemId] }))
      .filter(({ item }) => item && item.cat === 8 && item.hp > 0)
      .sort((a, b) => a.item.hp + a.item.mp - (b.item.hp + b.item.mp));
    for (const { inv, item } of hpInv) {
      if (countPotions(hero, db, 'HP') <= 9) break;
      const excess = Math.min(inv.qty, countPotions(hero, db, 'HP') - 9);
      if (excess > 0 && removeInventoryItem(hero, item.id, excess)) {
        hero.gold += Math.max(15, Math.round((item.price || 100) * 0.4)) * excess;
        traded = true;
      }
    }
  }
  if (countPotions(hero, db, 'MP') > 7) {
    const mpInv = hero.inventory
      .map((inv) => ({ inv, item: db.items[inv.itemId] }))
      .filter(({ item }) => item && item.cat === 8 && item.mp > 0 && item.hp === 0)
      .sort((a, b) => a.item.mp - b.item.mp);
    for (const { inv, item } of mpInv) {
      if (countPotions(hero, db, 'MP') <= 7) break;
      const excess = Math.min(inv.qty, countPotions(hero, db, 'MP') - 7);
      if (excess > 0 && removeInventoryItem(hero, item.id, excess)) {
        hero.gold += Math.max(15, Math.round((item.price || 100) * 0.4)) * excess;
        traded = true;
      }
    }
  }

  // Buy best unique gear upgrade and/or unique rune if affordable
  const shopPool = db.items
    .filter(
      (it) =>
        it &&
        ((it.cat >= 1 && it.cat <= 6) || it.cat === 7) &&
        it.price > 0 &&
        hero.level >= it.reqLevel &&
        hero.gold >= it.price + 90
    )
    .sort((a, b) => itemPowerScore(b) - itemPowerScore(a));

  let boughtGear = false;
  let boughtRune = false;
  for (const item of shopPool) {
    if (hero.gold < item.price + 90) continue;
    if (item.cat === 7) {
      if (boughtRune || hero.runes.includes(item.id)) continue;
      const hasEmpty = hero.runes.some((r) => r === null);
      const weakestSocketScore = Math.min(
        ...hero.runes.map((rId) => (rId != null && db.items[rId] ? itemPowerScore(db.items[rId]) : 0))
      );
      if (hasEmpty || itemPowerScore(item) > weakestSocketScore + 2) {
        hero.gold -= item.price;
        addInventoryItem(hero, item.id, 1);
        equipBestFromInventory(state, db, hero);
        pushLog(state, 'LOOT', `${label} купил руну: ${item.name} (${item.price} зол.)`);
        traded = true;
        boughtRune = true;
      }
      if (boughtGear && boughtRune) break;
      continue;
    }
    if (boughtGear) continue;
    const slotKey = getSlotKeyForCat(item.cat);
    if (!slotKey) continue;
    const eqId = hero.equipment[slotKey];
    const eqScore = eqId != null && db.items[eqId] ? itemPowerScore(db.items[eqId]) : 0;
    if (itemPowerScore(item) > eqScore + 4) {
      hero.gold -= item.price;
      addInventoryItem(hero, item.id, 1);
      equipBestFromInventory(state, db, hero);
      pushLog(state, 'LOOT', `${label} купил снаряжение: ${item.name} (${item.price} зол.)`);
      traded = true;
      boughtGear = true;
      if (boughtGear && boughtRune) break;
    }
  }

  if (traded) {
    pushLog(state, 'SYSTEM', `${label}: торговец обновил припасы и снаряжение.`);
    if (visible) soundFx.loot();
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

/** Maps that host the quest NPC and the merchant. */
export const HUB_MAP_IDS: readonly number[] = [1, 3, 6, 10, 16, 20, 30];

/** Stat multiplier a monster definition gets on a given map (shared with the AI threat model). */
export function monsterScaleForMap(def: MonsterDef, mapTier: number): number {
  return def.isBoss
    ? def.mapHint === mapTier
      ? mapTier <= 6
        ? 0.52
        : mapTier <= 14
        ? 0.78
        : 1.0
      : Math.max(0.42, Math.min(1.0, 0.36 + mapTier * 0.045))
    : 1 + Math.max(0, mapTier - 1) * 0.03;
}

/** Spawned stats of a monster on a map: the same numbers buildEnemyFromDef uses. */
export function monsterStatsForMap(def: MonsterDef, mapTier: number): { hp: number; atk: number; def: number; xp: number } {
  const scale = monsterScaleForMap(def, mapTier);
  const rawDef = Math.max(2, Math.round(def.def * scale));
  return {
    hp: Math.max(45, Math.round(def.hp * scale)),
    atk: Math.max(8, Math.round(def.atk * scale)),
    def: def.isBoss && mapTier <= 10 ? Math.min(95, rawDef) : rawDef,
    xp: Math.max(9, Math.round(def.xp * (def.isBoss ? Math.max(0.55, scale) : scale))),
  };
}

function buildEnemyFromDef(def: MonsterDef, x: number, y: number, mapTier: number): EnemyEntity {
  const scale = monsterScaleForMap(def, mapTier);
  const maxHp = Math.max(45, Math.round(def.hp * scale));
  const rawDef = Math.max(2, Math.round(def.def * scale));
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
    def: def.isBoss && mapTier <= 10 ? Math.min(95, rawDef) : rawDef,
    xp: Math.max(9, Math.round(def.xp * (def.isBoss ? Math.max(0.55, scale) : scale))),
    gold: Math.max(6, Math.round(def.gold * (def.isBoss ? Math.max(0.55, scale) : scale))),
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

export function selectMonstersForMap(mapId: number, db: GameDatabase): MonsterDef[] {
  const caveGuardName = `Страж пещеры ${mapId}`;
  const direct = db.monsters.filter((m) => m.mapHint === mapId || m.name === caveGuardName);
  let pool: MonsterDef[];

  if (direct.length > 0) {
    pool = [...direct];
  } else {
    const nonBoss = db.monsters.filter((m) => !m.isBoss);
    const ratio = Math.min(0.95, Math.max(0, (mapId - 1) / 45));
    const centerIdx = Math.floor(ratio * Math.max(1, nonBoss.length - 4));
    pool = nonBoss.slice(Math.max(0, centerIdx), Math.min(nonBoss.length, centerIdx + 4));
  }

  const isBossMap =
    mapId === 2 ||
    mapId === 14 ||
    mapId === 17 ||
    mapId === 26 ||
    mapId === 44 ||
    (mapId >= 3 && (mapId % 3 === 0 || mapId % 4 === 0));

  if (isBossMap && !pool.some((m) => m.isBoss)) {
    const bosses = db.monsters.filter((m) => m.isBoss);
    if (bosses.length > 0) {
      const bIdx = Math.min(bosses.length - 1, Math.floor((mapId / 45) * bosses.length));
      pool.push(bosses[bIdx]);
    }
  }
  return pool.length > 0 ? pool : db.monsters.slice(0, 3);
}

function findLargestWalkableComponentTile(
  map: MapData,
  preferX: number,
  preferY: number
): [number, number] {
  const w = map.w;
  const h = map.h;
  const visited = new Uint8Array(w * h);
  let bestComponent: number[] = [];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (map.walk[y]?.[x] !== 1) continue;
      const startIdx = y * w + x;
      if (visited[startIdx]) continue;

      const comp: number[] = [startIdx];
      visited[startIdx] = 1;
      let head = 0;
      while (head < comp.length) {
        const cur = comp[head++];
        const cx = cur % w;
        const cy = Math.floor(cur / w);
        const neighbors = [
          [cx, cy - 1],
          [cx, cy + 1],
          [cx - 1, cy],
          [cx + 1, cy],
        ];
        for (const [nx, ny] of neighbors) {
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          if (map.walk[ny]?.[nx] !== 1) continue;
          const nIdx = ny * w + nx;
          if (!visited[nIdx]) {
            visited[nIdx] = 1;
            comp.push(nIdx);
          }
        }
      }

      if (comp.length > bestComponent.length) {
        bestComponent = comp;
      }
    }
  }

  if (bestComponent.length === 0) return [1, 1];

  let bestX = bestComponent[0] % w;
  let bestY = Math.floor(bestComponent[0] / w);
  let bestDist = Infinity;
  for (const idx of bestComponent) {
    const tx = idx % w;
    const ty = Math.floor(idx / w);
    const d = (tx - preferX) * (tx - preferX) + (ty - preferY) * (ty - preferY);
    if (d < bestDist) {
      bestDist = d;
      bestX = tx;
      bestY = ty;
    }
  }
  return [bestX, bestY];
}

function resolveLandingForMap(
  map: MapData,
  safeId: number,
  spawnX?: number,
  spawnY?: number
): [number, number] {
  const defaultX = Math.floor(map.w / 2);
  const defaultY = Math.floor(map.h / 2);
  const [cx, cy] =
    safeId === 18
      ? findNearestReachable(
          map,
          computeReachableMask(map, 10, 10),
          spawnX ?? 10,
          spawnY ?? 10
        )
      : findNearestWalkable(map, spawnX ?? defaultX, spawnY ?? defaultY);

  let totalWalkable = 0;
  for (let y = 0; y < map.h; y++) {
    for (let x = 0; x < map.w; x++) {
      if (map.walk[y]?.[x] === 1) totalWalkable++;
    }
  }
  if (totalWalkable === 0) return [cx, cy];

  const mask = computeReachableMask(map, cx, cy);
  let reachCount = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === 1) reachCount++;
  }

  const minExpectedReach = Math.max(12, Math.floor(totalWalkable * 0.45));
  if (reachCount >= minExpectedReach) {
    return [cx, cy];
  }

  return findLargestWalkableComponentTile(map, cx, cy);
}

interface GeneratedMapWorld {
  hx: number;
  hy: number;
  portals: PortalPoint[];
  npcs: NpcEntity[];
  enemies: EnemyEntity[];
  drops: LootDrop[];
  resources: ResourceNode[];
}

function buildMapWorldData(
  maps: MapData[],
  db: GameDatabase,
  safeId: number,
  actorLevel: number,
  activeQuestIdx: number,
  questKills: number,
  spawnX?: number,
  spawnY?: number,
  includeQuestRelics = true
): GeneratedMapWorld {
  const map = maps[safeId];
  const [hx, hy] = resolveLandingForMap(map, safeId, spawnX, spawnY);
  const reachMask = computeReachableMask(map, hx, hy);

  const portals = resolvePortalsForMap(maps, safeId).map((p) => {
    const [rx, ry] = findNearestReachable(map, reachMask, p.x, p.y);
    return { ...p, x: rx, y: ry };
  });

  const npcs: NpcEntity[] = [];
  const isHub = HUB_MAP_IDS.includes(safeId);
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

  const activeQuestForSpawns = includeQuestRelics ? db.quests[activeQuestIdx] : undefined;
  const remainingQuestKills =
    activeQuestForSpawns?.targetMap === safeId
      ? Math.max(0, activeQuestForSpawns.killsNeeded - questKills)
      : 0;
  const baseEnemyCount = safeId === 1 ? 6 : Math.min(16, Math.max(8, Math.floor((map.w * map.h) / 95)));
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

  const drops: LootDrop[] = [];
  const chestCount = safeId === 1 ? 1 : 2;
  for (let c = 0; c < chestCount; c++) {
    const ev = map.events[(c * 3 + 2) % Math.max(1, map.events.length)];
    const [cx, cy] = ev
      ? findNearestReachable(map, reachMask, ev[0], ev[1])
      : findNearestReachable(map, reachMask, Math.floor(map.w * 0.7), Math.floor(map.h * 0.7));
    if (Math.hypot(cx - hx, cy - hy) > 3.5) {
      const tierPool = db.items.filter(
        (it) => it && it.cat >= 1 && it.cat <= 8 && it.reqLevel <= actorLevel + 4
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

  const resources: ResourceNode[] = [];
  const isQuestMap = Boolean(activeQuestForSpawns && activeQuestForSpawns.targetMap === safeId);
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

  return { hx, hy, portals, npcs, enemies, drops, resources };
}

export function ensureQuestObjectivesOnCurrentMap(
  state: SimulationState,
  maps: MapData[],
  db: GameDatabase
): void {
  const activeQuest = db.quests[state.activeQuestIdx];
  if (
    !activeQuest ||
    !state.questAccepted ||
    state.questTurnInReady ||
    state.completedQuests.includes(activeQuest.id) ||
    activeQuest.targetMap !== state.currentMapId
  ) {
    return;
  }

  const map = maps[state.currentMapId];
  if (!map) return;

  const reachMask = computeReachableMask(map, state.hero.x, state.hero.y);
  const neededKills = Math.max(0, activeQuest.killsNeeded - state.questKills);
  const aliveEnemies = state.enemies.filter((e) => e.hp > 0).length;
  if (aliveEnemies < neededKills) {
    const deficit = neededKills - aliveEnemies;
    const pool = selectMonstersForMap(state.currentMapId, db);
    const regularDefs = pool.filter((m) => !m.isBoss);
    const src = regularDefs.length > 0 ? regularDefs : pool;
    const spawnedPositions: [number, number][] = [];
    for (let i = 0; i < deficit; i++) {
      let chosen: [number, number] | null = null;
      for (let t = 0; t < 160; t++) {
        const rx = 2 + Math.floor(Math.random() * Math.max(1, map.w - 4));
        const ry = 2 + Math.floor(Math.random() * Math.max(1, map.h - 4));
        if (
          reachMask[ry * map.w + rx] === 1 &&
          Math.hypot(rx - state.hero.x, ry - state.hero.y) >= 4.0 &&
          !spawnedPositions.some(([sx, sy]) => sx === rx && sy === ry)
        ) {
          chosen = [rx, ry];
          break;
        }
      }
      if (!chosen) {
        chosen = findNearestReachable(
          map,
          reachMask,
          Math.floor(map.w * (0.25 + ((i * 0.21) % 0.6))),
          Math.floor(map.h * (0.25 + (((i + 1) * 0.29) % 0.6)))
        );
      }
      spawnedPositions.push(chosen);
      const def = src[i % src.length];
      state.enemies.push(buildEnemyFromDef(def, chosen[0], chosen[1], state.currentMapId));
    }
  }

  const neededRelics = Math.max(0, state.questItemsNeeded - state.questItemsFound);
  const remainingRelics = state.resources.filter((r) => !r.collected && r.kind === 'RELIC').length;
  if (remainingRelics < neededRelics) {
    const deficit = neededRelics - remainingRelics;
    for (let i = 0; i < deficit; i++) {
      const rx = Math.max(2, Math.min(map.w - 3, Math.round(map.w * (0.24 + ((i * 0.31) % 0.58)))));
      const ry = Math.max(2, Math.min(map.h - 3, Math.round(map.h * (0.26 + (((i + 1) * 0.37) % 0.56)))));
      const [nx, ny] = findNearestReachable(map, reachMask, rx, ry);
      state.resources.push({
        uid: nextUid('res'),
        kind: 'RELIC',
        label: i % 2 === 0 ? 'Квестовый трофей' : 'Древний знак',
        x: nx,
        y: ny,
        collected: false,
      });
    }
  }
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

  const prevMapId = state.currentMapId;

  // Preserve the companion's world independence:
  // If Тарен stays on prevMapId, freeze remaining enemies/drops/resources into companion.remoteWorld
  // instead of forcibly teleporting him behind Burhan.
  const allyHero = state.companion?.hero;
  const travelsWithParty = Boolean(
    state.companion &&
      allyHero &&
      prevMapId !== safeId &&
      state.companion.lastMapId === prevMapId &&
      allyHero.hp > 0 &&
      state.hero.hp > 0 &&
      Math.hypot(allyHero.x - state.hero.x, allyHero.y - state.hero.y) <= 14
  );
  if (state.companion && prevMapId !== safeId && state.enemies && state.portals?.length > 0 && !travelsWithParty) {
    if (state.companion.lastMapId === prevMapId) {
      state.companion.remoteWorld = {
        mapId: prevMapId,
        enemies: state.enemies.filter((e) => e.hp > 0),
        drops: [...state.drops],
        resources: [...state.resources],
        npcs: [...state.npcs],
        portals: [...state.portals],
        mapClearTimeSec: state.mapClearTimeSec,
      };
    }
  }

  state.currentMapId = safeId;
  if (!state.visitedMaps.includes(safeId)) {
    state.visitedMaps.push(safeId);
  }
  state.mapClearTimeSec = 0;

  const adoptedCompanionWorld =
    state.companion?.lastMapId === safeId && state.companion.remoteWorld?.mapId === safeId
      ? state.companion.remoteWorld
      : null;

  const [hx, hy] = resolveLandingForMap(map, safeId, spawnX, spawnY);
  state.hero.x = hx;
  state.hero.y = hy;
  state.hero.dir = 2;
  state.hero.animState = 'IDLE';
  state.hero.blizzardTimer = 0;
  state.hero.blizzardPulseTimer = 0;

  // The party moves together: Тарен steps through the portal right behind Бурхан.
  if (travelsWithParty && allyHero) {
    const [ax, ay] = findNearestWalkable(map, Math.round(hx) + 1, Math.round(hy));
    allyHero.x = ax;
    allyHero.y = ay;
    state.companion.lastMapId = safeId;
    state.companion.remoteWorld = null;
    state.companion.path = [];
    state.companion.repathTimer = 0;
    state.companion.portalLockTimer = 2;
    if (!state.companion.visitedMaps?.includes(safeId)) state.companion.visitedMaps = [...(state.companion.visitedMaps || []), safeId];
  }

  if (adoptedCompanionWorld) {
    state.portals = adoptedCompanionWorld.portals;
    state.npcs = adoptedCompanionWorld.npcs;
    state.enemies = adoptedCompanionWorld.enemies;
    state.drops = adoptedCompanionWorld.drops;
    state.resources = adoptedCompanionWorld.resources;
    state.mapClearTimeSec = adoptedCompanionWorld.mapClearTimeSec;
    state.companion.remoteWorld = null;
  } else {
    const world = buildMapWorldData(
      maps,
      db,
      safeId,
      state.hero.level,
      state.activeQuestIdx,
      state.questKills,
      hx,
      hy,
      true
    );
    state.portals = world.portals;
    state.npcs = world.npcs;
    state.enemies = world.enemies;
    state.drops = world.drops;
    state.resources = world.resources;
    if (state.companion?.lastMapId === safeId) {
      state.companion.remoteWorld = null;
    }
  }

  ensureQuestObjectivesOnCurrentMap(state, maps, db);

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
  const hpPot = db.items.find((i) => i.cat === 8 && i.hp > 0 && i.mp === 0)?.id ?? db.items.find((i) => i.cat === 8 && i.hp > 0)?.id;
  const mpPot = db.items.find((i) => i.cat === 8 && i.mp > 0 && i.hp === 0)?.id ?? db.items.find((i) => i.cat === 8 && i.mp > 0)?.id;

  const inventory: HeroState['inventory'] = [];
  if (hpPot) inventory.push({ uid: nextUid('inv'), itemId: hpPot, qty: 5 });
  if (mpPot && mpPot !== hpPot) inventory.push({ uid: nextUid('inv'), itemId: mpPot, qty: 3 });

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
        x: 11, y: 15, level: 1, xp: 0, xpNext: 120,
        baseStr: 9, baseAgi: 15, atk: Math.max(18, Math.round(hero.atk * 0.85)),
        def: Math.max(8, Math.round(hero.def * 0.92)),
        maxHp: 180, hp: 180, maxMp: 115, mp: 115, gold: 120,
        kills: 0, deaths: 0, questsCompletedCount: 0, chestsOpened: 0, herbsCollected: 0,
        skillPoints: 1,
        skillLevels: db.skills.map((_, idx) => [3, 13, 15].includes(idx) ? 1 : 0),
        skillCooldowns: db.skills.map(() => 0),
        inventory: JSON.parse(JSON.stringify(inventory)),
      },
      path: [], repathTimer: 0, attackTimer: 0, lastMapId: 1,
      thought: 'Готов к самостоятельной охоте и прокачке',
      tactic: 'BALANCED',
      visitedMaps: [1],
      travelCooldown: 2,
      portalLockTimer: 0,
      lastShopVisitSec: -99,
      lastGearCheckSec: -99,
      dodgeCooldownTimer: 0,
      noProgressTimer: 0,
      progressBestDist: Infinity,
      progressGoalId: '',
      targetUid: '',
      remoteWorld: null,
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

function awardXpAndCheckLevel(
  state: SimulationState,
  db: GameDatabase,
  xpGain: number,
  recipient: HeroState = state.hero
): void {
  const hero = recipient;
  const isScout = isCompanionActor(state, hero);
  const label = actorDisplayName(state, hero);
  const visible = isActorOnCurrentMap(state, hero);
  hero.xp += xpGain;
  while (hero.xp >= hero.xpNext) {
    hero.xp -= hero.xpNext;
    hero.level += 1;
    hero.xpNext = Math.round(hero.xpNext * 1.38 + 45);
    hero.baseStr += isScout ? 2 : 3;
    hero.baseAgi += isScout ? 3 : 2;
    hero.skillPoints += 1;
    recomputeHeroStats(hero, db);
    hero.hp = hero.maxHp;
    hero.mp = hero.maxMp;

    if (visible) {
      state.floatingTexts.push({
        id: nextUid('ft'),
        x: hero.x,
        y: hero.y - 1.0,
        text: isScout ? `ТАРЕН УР.${hero.level}!` : `УРОВЕНЬ ${hero.level}!`,
        color: isScout ? '#38BDF8' : '#FBBF24',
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
      soundFx.levelUp();
    }
    pushLog(state, 'SYSTEM', `${label} достиг ${hero.level} уровня! Получено очко навыков.`);
  }
}

export function completeCurrentQuest(state: SimulationState, db: GameDatabase): void {
  const activeQuest = db.quests[state.activeQuestIdx];
  if (!activeQuest || state.completedQuests.includes(activeQuest.id)) return;

  state.completedQuests.push(activeQuest.id);
  state.hero.questsCompletedCount += 1;
  state.hero.gold += activeQuest.goldReward;
  awardXpAndCheckLevel(state, db, activeQuest.xpReward, state.hero);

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
    equipBestFromInventory(state, db, state.hero);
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

function handleEnemyKilled(
  state: SimulationState,
  db: GameDatabase,
  enemy: EnemyEntity,
  killer: HeroState,
  dropList: LootDrop[] = state.drops,
  enemyMapId: number = state.currentMapId
): void {
  if (enemy.deathHandled) return;
  enemy.deathHandled = true;
  const hero = killer;
  hero.kills += 1;
  hero.gold += enemy.gold;
  awardXpAndCheckLevel(state, db, enemy.xp, hero);

  if (enemyMapId === state.currentMapId) {
    state.floatingTexts.push({
      id: nextUid('ft'),
      x: enemy.x,
      y: enemy.y - 0.8,
      text: `+${enemy.xp} XP · +${enemy.gold}з`,
      color: isCompanionActor(state, hero) ? '#7DD3FC' : '#FDE68A',
      ttl: 1.2,
      maxTtl: 1.2,
    });
  }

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
      dropList.push({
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
    if (enemyMapId === activeQuest.targetMap) {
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
  attacker: HeroState = state.hero,
  enemyMapId: number = state.currentMapId,
  dropList: LootDrop[] = state.drops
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

  if (enemyMapId === state.currentMapId) {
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
  }

  if (enemy.hp <= 0) {
    enemy.hp = 0;
    handleEnemyKilled(state, db, enemy, hero, dropList, enemyMapId);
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
  const stepDist = speed * dt;
  const nx = hero.x + dx * stepDist;
  const ny = hero.y + dy * stepDist;

  if (isWalkable(map, nx, ny)) {
    hero.x = nx;
    hero.y = ny;
    if (hero.animTimer <= 0) hero.animState = 'WALK';
    revealFogAroundHero(state, map);
    return;
  }

  if (dx !== 0) {
    const ry = Math.round(hero.y);
    const fy = Math.floor(hero.y);
    const cy = Math.ceil(hero.y);
    if (isWalkable(map, nx, ry)) {
      hero.x = nx;
      hero.y += (ry - hero.y) * Math.min(1, dt * 14);
      if (hero.animTimer <= 0) hero.animState = 'WALK';
      hero.dir = dx < 0 ? 1 : 3;
      revealFogAroundHero(state, map);
      return;
    }
    const altY = fy !== ry && isWalkable(map, nx, fy) && isWalkable(map, Math.round(hero.x), fy)
      ? fy
      : cy !== ry && isWalkable(map, nx, cy) && isWalkable(map, Math.round(hero.x), cy)
      ? cy
      : null;
    if (altY !== null) {
      hero.y += Math.sign(altY - hero.y) * Math.min(Math.abs(altY - hero.y), stepDist);
      if (hero.animTimer <= 0) hero.animState = 'WALK';
      hero.dir = altY < hero.y ? 0 : 2;
      revealFogAroundHero(state, map);
      return;
    }
  }

  if (dy !== 0) {
    const rx = Math.round(hero.x);
    const fx = Math.floor(hero.x);
    const cx = Math.ceil(hero.x);
    if (isWalkable(map, rx, ny)) {
      hero.y = ny;
      hero.x += (rx - hero.x) * Math.min(1, dt * 14);
      if (hero.animTimer <= 0) hero.animState = 'WALK';
      hero.dir = dy < 0 ? 0 : 2;
      revealFogAroundHero(state, map);
      return;
    }
    const altX = fx !== rx && isWalkable(map, fx, ny) && isWalkable(map, fx, Math.round(hero.y))
      ? fx
      : cx !== rx && isWalkable(map, cx, ny) && isWalkable(map, cx, Math.round(hero.y))
      ? cx
      : null;
    if (altX !== null) {
      hero.x += Math.sign(altX - hero.x) * Math.min(Math.abs(altX - hero.x), stepDist);
      if (hero.animTimer <= 0) hero.animState = 'WALK';
      hero.dir = altX < hero.x ? 1 : 3;
      revealFogAroundHero(state, map);
    }
  }
}

function collectDrop(
  state: SimulationState,
  db: GameDatabase,
  dropIdx: number,
  actor: HeroState = state.hero,
  dropList: LootDrop[] = state.drops,
  mapId: number = state.currentMapId
): void {
  const drop = dropList[dropIdx];
  if (!drop) return;
  const hero = actor;
  const label = actorDisplayName(state, hero);
  const visible = mapId === state.currentMapId;

  if (drop.isChest) hero.chestsOpened += 1;
  if (drop.gold > 0) hero.gold += drop.gold;

  if (drop.itemId != null && db.items[drop.itemId]) {
    const item = db.items[drop.itemId];
    addInventoryItem(hero, item.id, 1);
    pushLog(state, 'LOOT', `${label} (${drop.isChest ? 'Сундук' : 'Трофей'}): ${item.name}`);
    if (visible) {
      state.floatingTexts.push({
        id: nextUid('ft'),
        x: drop.x,
        y: drop.y - 0.5,
        text: item.name,
        color: item.cat === 7 ? '#C084FC' : item.cat === 8 ? '#34D399' : '#FBBF24',
        ttl: 1.3,
        maxTtl: 1.3,
      });
    }
    if (item.cat >= 1 && item.cat <= 7) {
      equipBestFromInventory(state, db, hero);
    }
  } else if (drop.gold > 0 && visible) {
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

  if (visible) soundFx.loot();
  dropList.splice(dropIdx, 1);
}

function harvestResource(
  state: SimulationState,
  db: GameDatabase,
  res: ResourceNode,
  actor: HeroState = state.hero,
  mapId: number = state.currentMapId
): void {
  res.collected = true;
  const hero = actor;
  const label = actorDisplayName(state, hero);
  const visible = mapId === state.currentMapId;
  hero.herbsCollected += 1;

  if (res.kind === 'HERB') {
    const hpPot =
      db.items.find((it) => it && it.cat === 8 && it.hp > 0 && it.mp === 0) ||
      db.items.find((it) => it && it.cat === 8 && it.hp > 0);
    if (hpPot) addInventoryItem(hero, hpPot.id, 1);
    hero.hp = Math.min(hero.maxHp, hero.hp + 25);
    pushLog(state, 'LOOT', `${label} собрал Траву — запас зелий пополнен.`);
    if (visible) {
      state.floatingTexts.push({
        id: nextUid('ft'),
        x: res.x,
        y: res.y - 0.5,
        text: 'Получена Трава',
        color: '#34D399',
        ttl: 1.3,
        maxTtl: 1.3,
      });
    }
  } else if (res.kind === 'RUNE_SHRINE') {
    const runes = db.items.filter((it) => it && it.cat === 7 && it.reqLevel <= hero.level + 3);
    if (runes.length > 0) {
      const r = runes[Math.floor(Math.random() * runes.length)];
      addInventoryItem(hero, r.id, 1);
      pushLog(state, 'LOOT', `${label}: алтарь даровал руну ${r.name}`);
      if (visible) {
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
      equipBestFromInventory(state, db, hero);
    }
    hero.mp = hero.maxMp;
  } else {
    // Quest relic
    hero.gold += 35;
    awardXpAndCheckLevel(state, db, 45, hero);
    pushLog(state, 'QUEST', `${label} нашёл предмет задания: ${res.label}`);
    if (visible) {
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
  }

  const activeQuest = db.quests[state.activeQuestIdx];
  // Only relics are quest trophies. Herbs and rune shrines must not advance this objective.
  if (
    res.kind === 'RELIC' &&
    activeQuest &&
    mapId === activeQuest.targetMap &&
    !state.completedQuests.includes(activeQuest.id)
  ) {
    state.questItemsFound = Math.min(state.questItemsNeeded, state.questItemsFound + 1);
    checkQuestReadyState(state, db);
  }
  if (visible) soundFx.loot();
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
      if (hero.attackCooldown > 0 || (hero.animState === 'CAST' && hero.animTimer > 0.15)) break;
      hero.attackCooldown = 0.42;
      hero.animState = 'ATTACK';
      hero.animVariant = undefined;
      hero.animTimer = 0.36;
      hero.animDuration = 0.36;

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
      hero.animVariant = 'SKILL_HEAVY';
      hero.animTimer = 0.76;
      hero.animDuration = 0.76;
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
      hero.animState = 'CAST';
      hero.animVariant = 'SKILL_ULT';
      hero.animTimer = 0.72;
      hero.animDuration = 0.72;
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
      hero.animVariant = 'SKILL_HEAVY';
      hero.animTimer = 0.72;
      hero.animDuration = 0.72;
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
      hero.animVariant = 'SKILL_MAGIC';
      hero.animTimer = 0.64;
      hero.animDuration = 0.64;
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
      if (hero.lightningShieldOn) {
        hero.animState = 'CAST';
        hero.animVariant = 'SKILL_MAGIC';
        hero.animTimer = 0.56;
        hero.animDuration = 0.56;
      }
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
      hero.animVariant = 'SKILL_ULT';
      hero.animTimer = 0.76;
      hero.animDuration = 0.76;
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
      hero.animVariant = 'SKILL_MAGIC';
      hero.animTimer = 0.6;
      hero.animDuration = 0.6;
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
      hero.animVariant = 'SKILL_MAGIC';
      hero.animTimer = 0.64;
      hero.animDuration = 0.64;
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
      hero.animVariant = 'SKILL_HEAVY';
      hero.animTimer = 0.68;
      hero.animDuration = 0.68;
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
      // If the bot specifically navigated to enter a portal, match its target portal first
      // so overlapping waypoint rings never hijack INTERACT into an old map.
      if (state.botIntent.state === 'TRAVEL_PORTAL') {
        let intentPortal: PortalPoint | null = null;
        let intentLabelDist = 1.85;
        for (const portal of state.portals) {
          if (portal.dstMapName !== state.botIntent.targetLabel) continue;
          const distance = Math.hypot(portal.x - hero.x, portal.y - hero.y);
          if (distance <= intentLabelDist) {
            intentPortal = portal;
            intentLabelDist = distance;
          }
        }
        if (!intentPortal) {
          let intentPortalDist = 1.65;
          for (const portal of state.portals) {
            const distance = Math.hypot(portal.x - hero.x, portal.y - hero.y);
            if (distance <= intentPortalDist) {
              intentPortal = portal;
              intentPortalDist = distance;
            }
          }
        }
        if (intentPortal) {
          soundFx.portal();
          loadMapIntoState(state, maps, db, intentPortal.dstMap, intentPortal.dstX, intentPortal.dstY);
          return;
        }
      }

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
              ensureQuestObjectivesOnCurrentMap(state, maps, db);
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
      let nearestPortalDist = 1.65;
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


function respawnCompanionAtHub(
  state: SimulationState,
  maps: MapData[],
  db: GameDatabase,
  reason: string
): void {
  const companion = state.companion;
  const ally = companion?.hero;
  if (!companion || !ally) return;

  ally.deaths += 1;
  ally.hp = ally.maxHp;
  ally.mp = ally.maxMp;
  ally.lightningShieldOn = false;
  ally.titanPowerTimer = 0;
  recomputeHeroStats(ally, db);

  const hubMap = maps[1];
  const [rx, ry] = hubMap ? resolveLandingForMap(hubMap, 1, 14, 15) : [14, 15];
  ally.x = rx;
  ally.y = ry;
  companion.lastMapId = 1;
  companion.path = [];
  companion.repathTimer = 0;
  companion.travelCooldown = 4.0;
  companion.portalLockTimer = 3.0;
  companion.thought = 'Возродился в Марьиной роще — восстанавливаю силы и припасы';

  if (state.currentMapId === 1) {
    companion.remoteWorld = null;
  } else {
    const world = buildMapWorldData(maps, db, 1, ally.level, -1, 0, rx, ry, false);
    companion.remoteWorld = {
      mapId: 1,
      enemies: world.enemies,
      drops: world.drops,
      resources: world.resources,
      npcs: world.npcs,
      portals: world.portals,
      mapClearTimeSec: 0,
    };
  }
  pushLog(state, 'SYSTEM', reason);
}

function chooseCompanionNextMap(
  state: SimulationState,
  maps: MapData[],
  db: GameDatabase,
  currentMapId: number,
  ally: HeroState
): number | null {
  // Party play: Тарен's destination is wherever Бурхан is.
  const heroMap = state.currentMapId;
  if (heroMap === currentMapId) return null;
  const me = profileOf(ally, ALLY_ATTACK_INTERVAL);
  const pots = countPotions(ally, db, 'HP');
  const safeRoutes = routesFrom(maps, currentMapId, (id) => id === heroMap || assessMapThreat(db, id, me, null, pots).level !== 'DEADLY');
  if (safeRoutes.has(heroMap)) return heroMap;
  // No safe way through: get as close as possible via survivable maps.
  let best: number | null = null;
  let bestHops = Infinity;
  for (const [id] of safeRoutes) {
    const r = routesFrom(maps, id, () => true).get(heroMap);
    if (r && r.hops < bestHops) {
      bestHops = r.hops;
      best = id;
    }
  }
  return best ?? heroMap;
}

export function updateCompanionAI(state: SimulationState, maps: MapData[], db: GameDatabase, dt: number): void {
  const companion = state.companion;
  const ally = companion?.hero;
  if (!companion || !ally || state.phase !== 'PLAYING') return;

  if (companion.lastMapId == null || companion.lastMapId < 1 || companion.lastMapId >= maps.length) {
    companion.lastMapId = state.currentMapId;
  }

  // Upgrade legacy saved clones into a full independent leveling adventurer without wiping progress.
  if (companion.personality !== 'SCOUT') {
    const hpRatio = ally.hp / Math.max(1, ally.maxHp);
    const mpRatio = ally.mp / Math.max(1, ally.maxMp);
    const level = Math.max(1, ally.level || 1);
    companion.name = 'Тарен · Следопыт';
    companion.personality = 'SCOUT';
    ally.baseStr = 9 + (level - 1) * 2;
    ally.baseAgi = 15 + (level - 1) * 3;
    ally.skillLevels = db.skills.map((_, i) =>
      ally.skillLevels?.[i] ? ally.skillLevels[i] : [3, 13, 15].includes(i) ? 1 : 0
    );
    ally.skillCooldowns = db.skills.map((_, i) => ally.skillCooldowns?.[i] || 0);
    ally.skillPoints = Math.max(1, ally.skillPoints || 0);
    recomputeHeroStats(ally, db);
    ally.hp = Math.max(1, Math.round(ally.maxHp * hpRatio));
    ally.mp = Math.round(ally.maxMp * mpRatio);
  }
  if (!companion.visitedMaps) companion.visitedMaps = [companion.lastMapId];
  if (!companion.visitedMaps.includes(companion.lastMapId)) {
    companion.visitedMaps.push(companion.lastMapId);
  }

  if (ally.hp <= 0) {
    respawnCompanionAtHub(state, maps, db, 'Тарен пал в бою и возродился в Марьиной роще.');
    return;
  }

  const mapId = companion.lastMapId;
  const map = maps[mapId];
  if (!map) return;

  const sameMap = mapId === state.currentMapId;
  if (sameMap && companion.remoteWorld) {
    companion.remoteWorld = null;
  }
  if (!sameMap && (!companion.remoteWorld || companion.remoteWorld.mapId !== mapId)) {
    const world = buildMapWorldData(maps, db, mapId, ally.level, -1, 0, ally.x, ally.y, false);
    companion.remoteWorld = {
      mapId,
      enemies: world.enemies,
      drops: world.drops,
      resources: world.resources,
      npcs: world.npcs,
      portals: world.portals,
      mapClearTimeSec: 0,
    };
  }

  const activeEnemies = sameMap ? state.enemies : companion.remoteWorld!.enemies;
  const activeResources = sameMap ? state.resources : companion.remoteWorld!.resources;
  const activeDrops = sameMap ? state.drops : companion.remoteWorld!.drops;
  const activeNpcs = sameMap ? state.npcs : companion.remoteWorld!.npcs;
  const activePortals = sameMap ? state.portals : companion.remoteWorld!.portals;

  // Timers & natural regeneration
  companion.attackTimer = Math.max(0, companion.attackTimer - dt);
  companion.repathTimer = Math.max(0, companion.repathTimer - dt);
  companion.travelCooldown = Math.max(0, (companion.travelCooldown || 0) - dt);
  companion.portalLockTimer = Math.max(0, (companion.portalLockTimer || 0) - dt);
  companion.dodgeCooldownTimer = Math.max(0, (companion.dodgeCooldownTimer || 0) - dt);
  ally.hurtTimer = Math.max(0, ally.hurtTimer - dt);
  ally.animTimer = Math.max(0, ally.animTimer - dt);
  ally.attackCooldown = Math.max(0, ally.attackCooldown - dt);
  ally.potionCooldown = Math.max(0, ally.potionCooldown - dt);
  if (ally.titanPowerTimer > 0) {
    const prev = ally.titanPowerTimer;
    ally.titanPowerTimer = Math.max(0, ally.titanPowerTimer - dt);
    if (prev > 0 && ally.titanPowerTimer === 0) recomputeHeroStats(ally, db);
  }
  for (let i = 0; i < ally.skillCooldowns.length; i++) {
    ally.skillCooldowns[i] = Math.max(0, ally.skillCooldowns[i] - dt);
  }
  ally.hp = Math.min(ally.maxHp, ally.hp + (1.6 + ally.level * 0.25) * dt);
  const allyManaRegen = 1.9 + ally.level * 0.25 + (ally.skillLevels[11] || 0) * (db.skills[11]?.dmg ?? 2);
  ally.mp = Math.min(ally.maxMp, ally.mp + allyManaRegen * dt);

  if ((ally.regenerationTimer || 0) > 0) {
    ally.regenerationTimer = Math.max(0, (ally.regenerationTimer || 0) - dt);
    ally.regenerationPulseTimer = (ally.regenerationPulseTimer || 0) - dt;
    if (ally.regenerationPulseTimer <= 0) {
      ally.regenerationPulseTimer = 1;
      const regenLevel = ally.skillLevels[13] || 1;
      const heal = Math.max(1, Math.round(ally.maxHp * (0.04 + regenLevel * 0.008)));
      ally.hp = Math.min(ally.maxHp, ally.hp + heal);
      if (sameMap) {
        state.effects.push({ id: nextUid('fx'), kind: 'REGEN', x: ally.x, y: ally.y, radius: 1.5, ttl: 0.6, maxTtl: 0.6 });
      }
    }
  }

  // Step remote world simulation independently when Тарен is in another location
  if (!sameMap && companion.remoteWorld) {
    const rw = companion.remoteWorld;
    rw.mapClearTimeSec += dt;

    for (let i = rw.drops.length - 1; i >= 0; i--) {
      const drop = rw.drops[i];
      drop.ttl -= dt;
      if (drop.ttl <= 0 && !drop.isChest) {
        rw.drops.splice(i, 1);
        continue;
      }
      if (!drop.isChest && Math.hypot(drop.x - ally.x, drop.y - ally.y) <= 0.85) {
        collectDrop(state, db, i, ally, rw.drops, mapId);
      }
    }

    for (let i = rw.enemies.length - 1; i >= 0; i--) {
      const e = rw.enemies[i];
      if (e.hp <= 0) {
        rw.enemies.splice(i, 1);
        continue;
      }
      e.isMoving = false;
      e.attackAnimTimer = Math.max(0, (e.attackAnimTimer ?? 0) - dt);
      e.hurtTimer = Math.max(0, e.hurtTimer - dt);
      e.attackCooldown = Math.max(0, e.attackCooldown - dt);
      if (e.stunTimer > 0) {
        e.stunTimer = Math.max(0, e.stunTimer - dt);
        continue;
      }
      const slowMult = e.slowTimer > 0 ? 0.55 : 1.0;
      if (e.slowTimer > 0) e.slowTimer = Math.max(0, e.slowTimer - dt);

      const dist = Math.hypot(ally.x - e.x, ally.y - e.y);
      if (dist < 6.2) e.aggro = true;
      else if (dist > 11) e.aggro = false;

      if (e.aggro) {
        if (dist <= 1.3) {
          e.dir = dirFromDelta(ally.x - e.x, ally.y - e.y);
          if (e.attackCooldown <= 0) {
            e.attackCooldown = e.isBoss ? 1.05 : 1.35;
            e.attackAnimTimer = e.isBoss ? 0.5 : 0.42;
            const enemyRaw = e.atk * (0.9 + Math.random() * 0.2);
            const dmg = Math.max(2, Math.round(enemyRaw - ally.def * 0.55));
            ally.hp = Math.max(0, ally.hp - dmg);
            ally.hurtTimer = 0.22;
            if (ally.hp <= 0) {
              respawnCompanionAtHub(state, maps, db, `Тарен пал в «${map.name}» и возродился в Марьиной роще.`);
              return;
            }
          }
        } else {
          const stepSpeed = (e.isBoss ? 2.55 : 2.35) * slowMult;
          const vx = (ally.x - e.x) / dist;
          const vy = (ally.y - e.y) / dist;
          e.dir = dirFromDelta(vx, vy);
          const nx = e.x + vx * stepSpeed * dt;
          const ny = e.y + vy * stepSpeed * dt;
          if (isWalkable(map, nx, ny)) {
            e.x = nx; e.y = ny;
          } else if (isWalkable(map, nx, e.y)) {
            e.x = nx;
          } else if (isWalkable(map, e.x, ny)) {
            e.y = ny;
          }
        }
      }
    }
  } else if (sameMap) {
    // Also auto-pickup nearby non-chest drops on shared map when walking past them
    for (let i = state.drops.length - 1; i >= 0; i--) {
      const drop = state.drops[i];
      if (!drop.isChest && Math.hypot(drop.x - ally.x, drop.y - ally.y) <= 0.78) {
        collectDrop(state, db, i, ally, state.drops, mapId);
      }
    }
  }

  // Adaptive tactic evaluation
  const hpRatio = ally.hp / Math.max(1, ally.maxHp);
  const mpRatio = ally.mp / Math.max(1, ally.maxMp);
  const nearbyEnemies = activeEnemies.filter((e) => e.hp > 0 && Math.hypot(e.x - ally.x, e.y - ally.y) <= 3.5);
  const hasBossNearby = nearbyEnemies.some((e) => e.isBoss);
  const hpPots = countPotions(ally, db, 'HP');
  const tactic: AdaptiveTactic =
    hpRatio < 0.48 || (hasBossNearby && hpRatio < 0.72) || hpPots <= 1
      ? 'CAUTIOUS'
      : hpRatio > 0.76 && nearbyEnemies.length > 0 && !hasBossNearby
      ? 'BERSERK'
      : 'BALANCED';
  companion.tactic = tactic;

  // 1. Survival: HP potion & Regen skill
  const hpThreshold = tactic === 'CAUTIOUS' ? 0.76 : 0.65;
  if (hpRatio < hpThreshold && ally.potionCooldown <= 0 && hpPots > 0) {
    if (usePotion(state, db, 'HP', ally)) {
      companion.thought = `Пью зелье лечения (${Math.round(hpRatio * 100)}% HP)`;
      return;
    }
  }
  if (
    hpRatio < 0.65 &&
    (ally.skillLevels[13] || 0) > 0 &&
    (ally.regenerationTimer || 0) <= 0 &&
    (ally.skillCooldowns[13] || 0) <= 0 &&
    ally.mp >= (db.skills[13]?.mpCost || 38)
  ) {
    const skill = db.skills[13];
    ally.mp -= skill?.mpCost || 38;
    ally.skillCooldowns[13] = skill?.cooldown || 18;
    ally.regenerationTimer = 6;
    ally.regenerationPulseTimer = 0;
    ally.animState = 'CAST';
    ally.animVariant = 'SKILL_MAGIC';
    ally.animTimer = 0.58;
    ally.animDuration = 0.58;
    const heal = Math.round(ally.maxHp * 0.28);
    ally.hp = Math.min(ally.maxHp, ally.hp + heal);
    if (sameMap) {
      state.effects.push({ id: nextUid('fx'), kind: 'HEAL', x: ally.x, y: ally.y, radius: 1.6, ttl: 0.7, maxTtl: 0.7 });
      state.floatingTexts.push({ id: nextUid('ft'), x: ally.x, y: ally.y - 0.7, text: `+${heal} HP`, color: '#6EE7B7', ttl: 0.8, maxTtl: 0.8 });
    }
    companion.thought = 'Включаю регенерацию';
    return;
  }

  // Mana potion when actively fighting
  if (mpRatio < 0.25 && nearbyEnemies.length > 0 && ally.potionCooldown <= 0 && countPotions(ally, db, 'MP') > 0) {
    if (usePotion(state, db, 'MP', ally)) {
      companion.thought = 'Восстанавливаю ману';
      return;
    }
  }

  // 2. Self-upgrade: spend skill points & equip/absorb best looted/bought gear & runes
  const enemyInSwingRange = nearbyEnemies.some((e) => Math.hypot(e.x - ally.x, e.y - ally.y) <= 1.85);
  if (!enemyInSwingRange && state.elapsedSec - (companion.lastGearCheckSec || -99) > 1.5) {
    companion.lastGearCheckSec = state.elapsedSec;
    if (ally.skillPoints > 0 && upgradeAdaptiveSkill(state, db, tactic, ally)) {
      companion.thought = 'Прокачиваю новый навык';
      return;
    }
    if (equipBestFromInventory(state, db, ally)) {
      companion.thought = 'Усиливаюсь снаряжением и рунами';
      return;
    }
  }

  // 3. Kite/retreat when critically low and potion is on cooldown
  if (hpRatio < 0.36 && nearbyEnemies.length > 0 && ally.potionCooldown > 0 && (companion.dodgeCooldownTimer || 0) <= 0) {
    companion.dodgeCooldownTimer = 0.9;
    const threat = nearbyEnemies[0];
    const awayDx = ally.x - threat.x;
    const awayDy = ally.y - threat.y;
    const mag = Math.hypot(awayDx, awayDy) || 1;
    const destX = Math.max(1, Math.min(map.w - 2, Math.round(ally.x + (awayDx / mag) * 2.5)));
    const destY = Math.max(1, Math.min(map.h - 2, Math.round(ally.y + (awayDy / mag) * 2.5)));
    const retreatRoute = buildRouteNetwork(map, ally.x, ally.y, [{ id: 'retreat', kind: 'DANGER', x: destX, y: destY }])[0];
    if (retreatRoute && retreatRoute.path.length > 0) {
      companion.path = retreatRoute.path;
      companion.repathTimer = 0.25;
      companion.thought = `Отступаю от «${threat.name}»`;
    }
  }

  // 4. Route planning across all reachable targets on this map
  const livingEnemies = activeEnemies.filter((e) => e.hp > 0);
  const uncollectedResources = activeResources.filter((r) => !r.collected);
  const validDrops = activeDrops.filter((d) => !d.isChest || d.itemId !== null || d.gold > 0);
  const merchantNpc = activeNpcs.find((n) => n.role === 'MERCHANT') || null;
  const needsShop =
    merchantNpc !== null &&
    (countPotions(ally, db, 'HP') < 4 || countPotions(ally, db, 'MP') < 2 || ally.inventory.length > 9) &&
    ally.gold >= 70 &&
    state.elapsedSec - (companion.lastShopVisitSec || -99) > 16;

  // Build route targets
  const routeTargets = [
    ...livingEnemies
      // On the hero's map, fight near the hero instead of wandering off alone.
      .filter((e) => !sameMap || Math.hypot(e.x - state.hero.x, e.y - state.hero.y) <= 9 || Math.hypot(e.x - ally.x, e.y - ally.y) <= 2.5)
      .map((e) => ({
      id: `e:${e.uid}`,
      kind: e.isBoss ? ('BOSS' as const) : ('ENEMY' as const),
      x: e.x,
      y: e.y,
      urgency:
        (e.uid === companion.targetUid ? 14 : 0) +
        (e.aggro ? 8 : 0) +
        (sameMap && e.uid === state.botIntent.focusUid ? 18 : 0) +
        (sameMap && e.aggro && Math.hypot(e.x - state.hero.x, e.y - state.hero.y) <= 1.9 ? 24 : 0),
    })),
    ...uncollectedResources.map((r) => ({
      id: `r:${r.uid}`,
      kind: r.kind === 'RELIC' && sameMap && db.quests[state.activeQuestIdx]?.targetMap === mapId
        ? ('QUEST_ITEM' as const)
        : ('RESOURCE' as const),
      x: r.x,
      y: r.y,
    })),
    ...validDrops.slice(0, 14).map((d) => ({
      id: `d:${d.uid}`,
      kind: 'LOOT' as const,
      x: d.x,
      y: d.y,
      urgency: d.isChest ? 10 : 4,
    })),
    ...(needsShop && merchantNpc
      ? [{ id: `m:${merchantNpc.uid}`, kind: 'MERCHANT' as const, x: merchantNpc.x, y: merchantNpc.y, urgency: 28 }]
      : []),
  ];

  const allRoutes = buildRouteNetwork(map, ally.x, ally.y, routeTargets);
  const reachableEnemies = allRoutes.filter((r) => r.kind === 'ENEMY' || r.kind === 'BOSS');
  const bestEnemyRoute = reachableEnemies[0] || null;
  const targetEnemy = bestEnemyRoute
    ? livingEnemies.find((e) => `e:${e.uid}` === bestEnemyRoute.id) || null
    : null;

  // Merchant interaction when prioritized & close
  const merchRoute = allRoutes.find((r) => r.kind === 'MERCHANT');
  if (needsShop && merchantNpc && nearbyEnemies.length === 0) {
    const dm = Math.hypot(merchantNpc.x - ally.x, merchantNpc.y - ally.y);
    if (dm <= 1.85) {
      companion.lastShopVisitSec = state.elapsedSec;
      buyRecommendedSupplies(state, db, ally);
      companion.thought = 'Пополняю зелья и экипировку у торговца';
      companion.path = [];
      return;
    }
    if (merchRoute && merchRoute.path.length > 0) {
      companion.path = merchRoute.path;
      companion.repathTimer = 0.25;
      companion.thought = 'Иду к торговцу за припасами';
    }
  }

  // 5. Combat execution against targetEnemy
  if (targetEnemy) {
    companion.targetUid = targetEnemy.uid;
    const d = Math.hypot(targetEnemy.x - ally.x, targetEnemy.y - ally.y);

    // Choose combat skill
    if (companion.attackTimer <= 0) {
      const rangedSkillIdx = [3, 14, 15].find(
        (i) =>
          (ally.skillLevels[i] || 0) > 0 &&
          (ally.skillCooldowns[i] || 0) <= 0 &&
          ally.mp >= (db.skills[i]?.mpCost || 0) &&
          (i !== 14 ? d <= 4.9 : d <= 6.0)
      );
      const aoeSkillIdx =
        nearbyEnemies.length >= 2 || targetEnemy.isBoss
          ? [2, 0].find(
              (i) =>
                (ally.skillLevels[i] || 0) > 0 &&
                (ally.skillCooldowns[i] || 0) <= 0 &&
                ally.mp >= (db.skills[i]?.mpCost || 0) &&
                d <= 2.7
            )
          : undefined;
      const buffSkillReady =
        ally.titanPowerTimer <= 0 &&
        (ally.skillLevels[1] || 0) > 0 &&
        (ally.skillCooldowns[1] || 0) <= 0 &&
        ally.mp >= (db.skills[1]?.mpCost || 35) &&
        (targetEnemy.isBoss || nearbyEnemies.length >= 2);

      if (buffSkillReady) {
        const sk = db.skills[1];
        ally.mp -= sk?.mpCost || 35;
        ally.skillCooldowns[1] = sk?.cooldown || 30;
        ally.titanPowerTimer = 18;
        ally.animState = 'CAST';
        ally.animVariant = 'SKILL_ULT';
        ally.animTimer = 0.72;
        ally.animDuration = 0.72;
        recomputeHeroStats(ally, db);
        if (sameMap) {
          state.effects.push({ id: nextUid('fx'), kind: 'LEVEL_UP', x: ally.x, y: ally.y, radius: 1.3, ttl: 0.6, maxTtl: 0.6 });
        }
        companion.thought = `Активирую «${sk?.name || 'Мощь'}»`;
        return;
      }

      const activeSkillIdx = aoeSkillIdx ?? rangedSkillIdx;
      if (activeSkillIdx !== undefined) {
        const sk = db.skills[activeSkillIdx];
        const lvl = ally.skillLevels[activeSkillIdx] || 1;
        ally.mp -= sk?.mpCost || 22;
        ally.skillCooldowns[activeSkillIdx] = sk?.cooldown || 5;
        ally.dir = dirFromDelta(targetEnemy.x - ally.x, targetEnemy.y - ally.y);
        ally.animState = 'CAST';
        const isHeavyOrUlt = activeSkillIdx === 0 || activeSkillIdx === 2 || activeSkillIdx === 15;
        ally.animVariant = isHeavyOrUlt ? 'SKILL_HEAVY' : 'SKILL_MAGIC';
        const castDur = isHeavyOrUlt ? 0.68 : 0.56;
        ally.animTimer = castDur;
        ally.animDuration = castDur;
        companion.attackTimer = 0.58;
        const skillDmg = (sk?.dmg || 55) + ally.atk * 1.15 + lvl * 22;
        if (activeSkillIdx === 0 || activeSkillIdx === 2) {
          for (const e of [...activeEnemies]) {
            if (e.hp > 0 && Math.hypot(e.x - ally.x, e.y - ally.y) <= 2.8) {
              if (activeSkillIdx === 2) e.stunTimer = Math.max(e.stunTimer, 2.2);
              damageEnemy(state, db, e, skillDmg, true, ally, mapId, activeDrops);
            }
          }
          if (sameMap) {
            state.effects.push({
              id: nextUid('fx'),
              kind: activeSkillIdx === 2 ? 'FIRE_NOVA' : 'AVALANCHE',
              x: ally.x,
              y: ally.y,
              radius: 2.5,
              ttl: 0.55,
              maxTtl: 0.55,
            });
          }
        } else {
          if (activeSkillIdx === 15) {
            const tx = Math.round(targetEnemy.x);
            const ty = Math.round(targetEnemy.y);
            const stepOptions: [number, number][] = [[tx, ty - 1], [tx + 1, ty], [tx, ty + 1], [tx - 1, ty]];
            const landing = stepOptions
              .filter(([sx, sy]) => isWalkable(map, sx, sy))
              .sort((a, b) => Math.hypot(a[0] - ally.x, a[1] - ally.y) - Math.hypot(b[0] - ally.x, b[1] - ally.y))[0];
            if (landing) {
              ally.x = landing[0];
              ally.y = landing[1];
            }
          }
          if (activeSkillIdx === 3) targetEnemy.slowTimer = Math.max(targetEnemy.slowTimer, 3.0);
          damageEnemy(state, db, targetEnemy, skillDmg, true, ally, mapId, activeDrops);
          if (sameMap) {
            state.effects.push({
              id: nextUid('fx'),
              kind: activeSkillIdx === 15 ? 'SHADOW' : activeSkillIdx === 14 ? 'ARCANE' : 'ICE_LANCE',
              x: targetEnemy.x,
              y: targetEnemy.y,
              radius: activeSkillIdx === 15 ? 1.8 : 1.35,
              ttl: 0.55,
              maxTtl: 0.55,
            });
          }
        }
        companion.thought = `${sk?.name || 'Умение'} -> ${targetEnemy.name}`;
        return;
      }

      if (d <= 1.65) {
        ally.dir = dirFromDelta(targetEnemy.x - ally.x, targetEnemy.y - ally.y);
        ally.animState = 'ATTACK';
        ally.animVariant = undefined;
        ally.animTimer = 0.42;
        ally.animDuration = 0.42;
        companion.attackTimer = 0.5;
        damageEnemy(state, db, targetEnemy, ally.atk, false, ally, mapId, activeDrops);
        companion.thought = `Бью «${targetEnemy.name}» (${Math.max(0, Math.round(targetEnemy.hp))} HP)`;
        return;
      }
    }
  }

  // 6. Pick movement goal: Enemy > Resource/Loot > Shop > Independent Portal Travel > Explore
  let movePath: [number, number][] | null = null;
  let goalLabel = '';

  const heroHpPots = countPotions(state.hero, db, 'HP');
  const nonCombatRoute = allRoutes.find((r) => {
    if (r.kind !== 'QUEST_ITEM' && r.kind !== 'RESOURCE' && r.kind !== 'LOOT') return false;
    if (!sameMap) return true;
    if (Math.hypot(r.x - state.hero.x, r.y - state.hero.y) > 8) return false;
    // Leave herbs to the hero when it is shorter on potions.
    const res = r.kind === 'RESOURCE' ? activeResources.find((x) => `r:${x.uid}` === r.id) : null;
    if (res?.kind === 'HERB' && heroHpPots < hpPots && heroHpPots < 4) return false;
    return true;
  });
  if (nonCombatRoute && (!targetEnemy || Math.hypot(targetEnemy.x - ally.x, targetEnemy.y - ally.y) > 4.5)) {
    const dObj = Math.hypot(nonCombatRoute.x - ally.x, nonCombatRoute.y - ally.y);
    if (dObj <= 1.55) {
      if (nonCombatRoute.kind === 'LOOT') {
        const dIdx = activeDrops.findIndex((d) => `d:${d.uid}` === nonCombatRoute.id);
        if (dIdx !== -1) {
          collectDrop(state, db, dIdx, ally, activeDrops, mapId);
          companion.thought = 'Подбираю добычу';
          companion.path = [];
          return;
        }
      } else {
        const res = activeResources.find((r) => `r:${r.uid}` === nonCombatRoute.id && !r.collected);
        if (res) {
          harvestResource(state, db, res, ally, mapId);
          companion.thought = `Собираю: ${res.label}`;
          companion.path = [];
          return;
        }
      }
    }
    movePath = nonCombatRoute.path;
    goalLabel = nonCombatRoute.kind === 'LOOT' ? 'Иду за добычей' : 'Иду к ресурсу';
  } else if (bestEnemyRoute && targetEnemy) {
    movePath = bestEnemyRoute.path;
    goalLabel = `Охочусь на «${targetEnemy.name}»`;
  } else if (needsShop && merchRoute) {
    movePath = merchRoute.path;
    goalLabel = 'Иду к торговцу';
  }
  if (!movePath && sameMap && state.hero.hp > 0 && Math.hypot(state.hero.x - ally.x, state.hero.y - ally.y) > 3.5) {
    const toHero = findPathAStar(map, Math.round(ally.x), Math.round(ally.y), Math.round(state.hero.x), Math.round(state.hero.y));
    if (toHero && toHero.length > 0) {
      movePath = toHero;
      goalLabel = 'Держусь рядом с Бурханом';
    }
  }

  // 7. Independent World Travel via Portals when map is cleared (or out of potions!)
  const mapClearSec = sameMap ? state.mapClearTimeSec : companion.remoteWorld?.mapClearTimeSec || 0;
  const shouldLeaveForSupplies = hpPots <= 1 && ally.gold >= 70 && mapId !== 1;
  const readyToTravel =
    (companion.portalLockTimer || 0) <= 0 &&
    activePortals.length > 0 &&
    (shouldLeaveForSupplies ||
      (!sameMap && nearbyEnemies.length === 0) ||
      (reachableEnemies.length === 0 && !nonCombatRoute && mapClearSec > 3.5 && (companion.travelCooldown || 0) <= 0));

  if (!movePath && readyToTravel) {
    const nextDestMap = chooseCompanionNextMap(state, maps, db, mapId, ally);
    const hopMapId = nextDestMap !== null ? findNextMapToward(maps, mapId, nextDestMap) : null;
    const chosenPortal =
      (hopMapId !== null ? activePortals.find((p) => p.dstMap === hopMapId) : null) ||
      activePortals[Math.floor(Math.random() * activePortals.length)];

    if (chosenPortal) {
      const dp = Math.hypot(chosenPortal.x - ally.x, chosenPortal.y - ally.y);
      if (dp <= 1.35) {
        const targetMap = maps[chosenPortal.dstMap];
        if (targetMap) {
          const [ax, ay] = resolveLandingForMap(targetMap, chosenPortal.dstMap, chosenPortal.dstX, chosenPortal.dstY);
          ally.x = ax;
          ally.y = ay;
          companion.lastMapId = chosenPortal.dstMap;
          companion.path = [];
          companion.repathTimer = 0;
          companion.portalLockTimer = 3.5;
          companion.travelCooldown = 8.0;
          if (!companion.visitedMaps.includes(chosenPortal.dstMap)) {
            companion.visitedMaps.push(chosenPortal.dstMap);
          }
          if (chosenPortal.dstMap === state.currentMapId) {
            companion.remoteWorld = null;
          } else {
            const nextWorld = buildMapWorldData(maps, db, chosenPortal.dstMap, ally.level, -1, 0, ax, ay, false);
            companion.remoteWorld = {
              mapId: chosenPortal.dstMap,
              enemies: nextWorld.enemies,
              drops: nextWorld.drops,
              resources: nextWorld.resources,
              npcs: nextWorld.npcs,
              portals: nextWorld.portals,
              mapClearTimeSec: 0,
            };
          }
          companion.thought = `Перешёл в «${targetMap.name}»`;
          pushLog(state, 'BOT', `Тарен самостоятельно перешёл через портал в «${targetMap.name}»`);
          return;
        }
      } else {
        const pRoute = buildRouteNetwork(map, ally.x, ally.y, [
          { id: `p:${chosenPortal.dstMap}`, kind: 'PORTAL', x: chosenPortal.x, y: chosenPortal.y },
        ])[0];
        if (pRoute && pRoute.path.length > 0) {
          movePath = pRoute.path;
          goalLabel = `Иду к порталу -> ${chosenPortal.dstMapName}`;
        }
      }
    }
  }

  // 8. Patrol / Explore reachable area if waiting for travel cooldown
  if (!movePath) {
    const reachable = computeReachableMask(map, ally.x, ally.y);
    let farthest: [number, number] | null = null;
    let bestD = 3.5;
    for (let y = 1; y < map.h - 1; y += 2) {
      for (let x = 1; x < map.w - 1; x += 2) {
        if (reachable[y * map.w + x] !== 1) continue;
        const d = Math.hypot(x - ally.x, y - ally.y);
        if (d > bestD && d < 14) {
          bestD = d;
          farthest = [x, y];
        }
      }
    }
    if (farthest) {
      const eRoute = buildRouteNetwork(map, ally.x, ally.y, [
        { id: 'patrol', kind: 'EXPLORE', x: farthest[0], y: farthest[1] },
      ])[0];
      if (eRoute && eRoute.path.length > 0) {
        movePath = eRoute.path;
        goalLabel = `Патрулирую «${map.name}»`;
      }
    }
  }

  if (movePath && movePath.length > 0 && (companion.repathTimer <= 0 || companion.path.length === 0)) {
    companion.path = movePath;
    companion.repathTimer = 0.28;
  }
  if (goalLabel) companion.thought = goalLabel;

  while (
    companion.path.length > 0 &&
    Math.hypot(companion.path[0][0] - ally.x, companion.path[0][1] - ally.y) < 0.22
  ) {
    companion.path.shift();
  }

  const waypoint = companion.path[0];
  if (!waypoint) {
    if (ally.animTimer <= 0) {
      ally.animState = ally.hurtTimer > 0 ? 'HURT' : 'IDLE';
    }
    companion.repathTimer = 0.05;
    return;
  }

  const dx = waypoint[0] - ally.x;
  const dy = waypoint[1] - ally.y;
  const dist = Math.hypot(dx, dy) || 1;
  const allySpeed = 4.65 * (1 + (ally.moveSpeedBonus || 0) / 100);
  const step = Math.min(dist, allySpeed * dt);
  const nx = ally.x + (dx / dist) * step;
  const ny = ally.y + (dy / dist) * step;

  if (isWalkable(map, nx, ny)) {
    ally.x = nx;
    ally.y = ny;
  } else if (isWalkable(map, nx, ally.y)) {
    ally.x = nx;
  } else if (isWalkable(map, ally.x, ny)) {
    ally.y = ny;
  } else {
    companion.path = [];
    companion.repathTimer = 0;
    if (ally.animTimer <= 0) {
      ally.animState = ally.hurtTimer > 0 ? 'HURT' : 'IDLE';
    }
    return;
  }

  ally.dir = dirFromDelta(dx, dy);
  if (ally.animTimer <= 0) {
    ally.animState = 'WALK';
  }

  if (sameMap) {
    const previousHero = state.hero;
    state.hero = ally;
    try {
      revealFogAroundHero(state, map);
    } finally {
      state.hero = previousHero;
    }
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
  } else if (chosenKey !== 'UP' && chosenKey !== 'DOWN' && chosenKey !== 'LEFT' && chosenKey !== 'RIGHT') {
    hero.animState = hero.hurtTimer > 0 ? 'HURT' : 'IDLE';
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

  // Ensure active quest map never runs dry of quest enemies or relics
  ensureQuestObjectivesOnCurrentMap(state, maps, db);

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
    const companionOnSameMap = Boolean(
      companionHero && companionHero.hp > 0 && state.companion.lastMapId === state.currentMapId
    );
    const heroDist = Math.hypot(hero.x - e.x, hero.y - e.y);
    const companionDist = companionOnSameMap
      ? Math.hypot(companionHero!.x - e.x, companionHero!.y - e.y)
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
            respawnCompanionAtHub(state, maps, db, 'Тарен пал в бою и возродился в Марьиной роще.');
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
