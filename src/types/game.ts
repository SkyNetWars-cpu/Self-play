export type GamePhase = 'TITLE_MENU' | 'PLAYING' | 'PAUSED' | 'GAME_OVER' | 'VICTORY';

// Authentic J2ME actor state order from atlas.json:
// 0 = UP (North), 1 = LEFT (West), 2 = DOWN (South), 3 = RIGHT (East)
export type Direction = 0 | 1 | 2 | 3;

export type VirtualKey =
  | 'NONE'
  | 'UP'
  | 'DOWN'
  | 'LEFT'
  | 'RIGHT'
  | 'MOVE' // плавное движение по вектору botIntent.moveVec
  | 'ATTACK'
  | 'SKILL_1'
  | 'SKILL_3'
  | 'SKILL_7'
  | 'SKILL_9'
  | 'SKILL_Q'
  | 'SKILL_E'
  | 'POTION_HP'
  | 'POTION_MP'
  | 'INTERACT';

export type AdaptiveTactic = 'BERSERK' | 'BALANCED' | 'CAUTIOUS' | 'QUEST_HUNTER';

export type BotDecisionState =
  | 'IDLE_THINK'
  | 'EXPLORE_MAP'
  | 'ENGAGE_ENEMY'
  | 'COMBAT_SKILL'
  | 'KITE_RETREAT'
  | 'COLLECT_LOOT'
  | 'HARVEST_RESOURCE'
  | 'HEAL_POTION'
  | 'MANAGE_GEAR'
  | 'SHOPPING'
  | 'TRAVEL_PORTAL'
  | 'QUEST_TALK';

export type GameWindow = 'NONE' | 'CHARACTER' | 'SKILLS' | 'QUESTS' | 'WORLD_MAP' | 'LOG';

export interface AtlasData {
  sprites: [number, number, number, number, number, number][]; // [imgId, sx, sy, tr, w, h]
  composites: [number, number, number][][]; // [spriteIdx, dx, dy][]
  actors: number[][][]; // actorId -> state -> compositeFrameIds[]
}

export interface MapData {
  id: number;
  name: string;
  w: number;
  h: number;
  tiles: number[][];
  walk: number[][];
  events: number[][];
  portals: [number, number, number, number][]; // [groupIdx, dstMap, dx, dy]
  actors: number[];
  props: number[];
  texts: string[];
}

export interface MonsterDef {
  id: number;
  name: string;
  hp: number;
  atk: number;
  def: number;
  xp: number;
  gold: number;
  isBoss: boolean;
  mapHint: number;
  /** Рассчитывается normalizeDatabase. */
  level?: number;
  actorId: number;
  drops: number[];
}

export interface ItemDef {
  id: number;
  name: string;
  cat: number; // 1=Weapon,2=Helm,3=Armor,4=Boots,5=Belt,6=Amulet,7=Rune,8=Potion
  hp: number;
  mp: number;
  str: number;
  agi: number;
  atk: number;
  def: number;
  lifesteal: number;
  price: number;
  reqLevel: number;
  desc: string;
}

export interface SkillDef {
  id: number;
  name: string;
  type: 'active' | 'toggle' | 'passive';
  key: string;
  cooldown: number;
  mpCost: number;
  dmg: number;
  desc: string;
}

export interface QuestDef {
  id: number;
  name: string;
  level: number;
  targetMap: number;
  desc: string;
  killsNeeded: number;
  xpReward: number;
  goldReward: number;
}

export interface InventoryItem {
  uid: string;
  itemId: number;
  qty: number;
}

export interface EquipmentSlots {
  weapon: number | null;
  helm: number | null;
  armor: number | null;
  boots: number | null;
  belt: number | null;
  amulet: number | null;
}

export interface HeroState {
  x: number;
  y: number;
  dir: Direction;
  animState: 'IDLE' | 'WALK' | 'ATTACK' | 'CAST' | 'HURT';
  animTimer: number;
  /** Фаза шага: растёт пропорционально пройденному пути, а не времени (ноги не «топчутся» на месте). */
  walkPhase: number;
  level: number;
  xp: number;
  xpNext: number;
  hp: number;
  maxHp: number;
  mp: number;
  maxMp: number;
  baseStr: number;
  baseAgi: number;
  atk: number;
  def: number;
  critChance: number;
  lifesteal: number;
  gold: number;
  kills: number;
  deaths: number;
  chestsOpened: number;
  herbsCollected: number;
  questsCompletedCount: number;
  skillPoints: number;
  skillLevels: number[];
  skillCooldowns: number[];
  lightningShieldOn: boolean;
  titanPowerTimer: number;
  attackCooldown: number;
  potionCooldown: number;
  hurtTimer: number;
  equipment: EquipmentSlots;
  runes: (number | null)[];
  inventory: InventoryItem[];
}

export interface EnemyEntity {
  uid: string;
  defId: number;
  name: string;
  actorId: number;
  isBoss: boolean;
  x: number;
  y: number;
  spawnX: number;
  spawnY: number;
  dir: Direction;
  hp: number;
  maxHp: number;
  atk: number;
  def: number;
  xp: number;
  gold: number;
  aggro: boolean;
  attackCooldown: number;
  stunTimer: number;
  slowTimer: number;
  hurtTimer: number;
  wanderTimer: number;
  animPhase: number;
  /** Куда смотрит моб по горизонтали: спрайты мобов боковые (вправо/влево). */
  faceRight: boolean;
  animState: 'IDLE' | 'WALK' | 'ATTACK' | 'HURT' | 'DEAD';
  /** Фаза шага моба (по пройденному пути). */
  walkPhase: number;
  /** Секунды до момента, когда замах атаки нанесёт урон (0 — атаки нет). */
  attackWindup: number;
  /** Секунды проигрывания анимации атаки. */
  attackAnim: number;
  /** Секунды, оставшиеся до удаления трупа (анимация смерти); 0 — моб жив. */
  deathTimer: number;
  wanderTarget: [number, number] | null;
  path: [number, number][];
  repathTimer: number;
  /** Моб потерял героя и возвращается к точке спавна. */
  returning: boolean;
  /** Время с последнего продвижения — для выхода из застреваний. */
  stuckTimer: number;
}

export interface LootDrop {
  uid: string;
  x: number;
  y: number;
  itemId: number | null;
  gold: number;
  isChest: boolean;
  ttl: number;
}

export interface ResourceNode {
  uid: string;
  kind: 'HERB' | 'RELIC' | 'RUNE_SHRINE';
  label: string;
  x: number;
  y: number;
  collected: boolean;
}

export interface NpcEntity {
  uid: string;
  name: string;
  role: 'QUEST' | 'MERCHANT';
  x: number;
  y: number;
  actorId: number;
  talked: boolean;
}

export interface PortalPoint {
  x: number;
  y: number;
  dstMap: number;
  dstMapName: string;
  dstX: number;
  dstY: number;
  isWaypoint: boolean;
}

export interface FloatingText {
  id: string;
  x: number;
  y: number;
  text: string;
  color: string;
  ttl: number;
  maxTtl: number;
}

export interface VisualEffect {
  id: string;
  kind:
    | 'SLASH'
    | 'AVALANCHE'
    | 'FIRE_NOVA'
    | 'ICE_LANCE'
    | 'LIGHTNING'
    | 'BLIZZARD'
    | 'LEVEL_UP'
    | 'HEAL'
    | 'MANA'
    | 'TITAN'
    | 'SHIELD_ON'
    | 'SHIELD_OFF'
    | 'HIT_SPARK'
    | 'CRIT_BURST'
    | 'PORTAL'
    | 'SKILL_LEARN';
  x: number;
  y: number;
  radius: number;
  ttl: number;
  maxTtl: number;
  /** Направление эффекта в радианах (для ледяной стрелы и взмаха). */
  angle?: number;
  /** Индекс умения для SKILL_LEARN либо произвольный вариант оформления. */
  variant?: number;
}

/** Постоянная зона урона (например, «Ледяное поле», действует несколько секунд). */
export interface DamageZone {
  id: string;
  kind: 'BLIZZARD';
  x: number;
  y: number;
  radius: number;
  ttl: number;
  tickTimer: number;
  tickInterval: number;
  dmg: number;
}

export interface LogEntry {
  id: string;
  timeStr: string;
  category: 'BOT' | 'COMBAT' | 'LOOT' | 'QUEST' | 'SYSTEM';
  message: string;
}

export interface BotIntentInfo {
  tactic: AdaptiveTactic;
  tacticReason: string;
  state: BotDecisionState;
  thought: string;
  targetLabel: string;
  lastKey: VirtualKey;
  /** Единичный вектор движения для ключа 'MOVE'. */
  moveVec: [number, number];
  /** Карта-назначение портала, который бот хочет использовать при INTERACT (null — ближайший). */
  portalDst: number | null;
  pathPreview: [number, number][];
}

export interface GameDatabase {
  monsters: MonsterDef[];
  items: ItemDef[];
  skills: SkillDef[];
  quests: QuestDef[];
}

export interface SimulationState {
  phase: GamePhase;
  elapsedSec: number;
  speedMultiplier: 1 | 2 | 4;
  currentMapId: number;
  visitedMaps: number[];
  exploredCells: Record<number, string[]>;
  hero: HeroState;
  enemies: EnemyEntity[];
  drops: LootDrop[];
  resources: ResourceNode[];
  npcs: NpcEntity[];
  portals: PortalPoint[];
  floatingTexts: FloatingText[];
  effects: VisualEffect[];
  zones: DamageZone[];
  activeQuestIdx: number;
  questAccepted: boolean;
  questKills: number;
  questItemsFound: number;
  questItemsNeeded: number;
  questTurnInReady: boolean;
  completedQuests: number[];
  logs: LogEntry[];
  botIntent: BotIntentInfo;
  mapClearTimeSec: number;
  recentDamageTaken: number;
}
