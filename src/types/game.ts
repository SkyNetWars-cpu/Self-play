export type GamePhase = 'TITLE_MENU' | 'PLAYING' | 'PAUSED' | 'GAME_OVER';

// Authentic J2ME actor state order from atlas.json:
// 0 = UP (North), 1 = LEFT (West), 2 = DOWN (South), 3 = RIGHT (East)
export type Direction = 0 | 1 | 2 | 3;

export type VirtualKey =
  | 'NONE'
  | 'UP'
  | 'DOWN'
  | 'LEFT'
  | 'RIGHT'
  | 'ATTACK'
  | 'SKILL_1'
  | 'SKILL_3'
  | 'SKILL_7'
  | 'SKILL_9'
  | 'SKILL_Q'
  | 'SKILL_E'
  | 'SKILL_R'
  | 'SKILL_F'
  | 'SKILL_G'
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
  | 'QUEST_TALK'
  | 'REST'
  | 'ASSIST_ALLY';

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
  critBonus?: number;
  moveSpeedBonus?: number;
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
  animVariant?: 'SKILL_HEAVY' | 'SKILL_MAGIC' | 'SKILL_ULT';
  animTimer: number;
  animDuration?: number;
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
  moveSpeedBonus?: number;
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
  blizzardTimer?: number;
  blizzardPulseTimer?: number;
  regenerationTimer?: number;
  regenerationPulseTimer?: number;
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
  /** Set once when death rewards have been processed. */
  deathHandled?: boolean;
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
  attackAnimTimer: number;
  isMoving: boolean;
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
  kind: 'SLASH' | 'AVALANCHE' | 'FIRE_NOVA' | 'ICE_LANCE' | 'LIGHTNING' | 'BLIZZARD' | 'LEVEL_UP' | 'HEAL' | 'ARCANE' | 'SHADOW' | 'REGEN';
  x: number;
  y: number;
  radius: number;
  ttl: number;
  maxTtl: number;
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
  pathPreview: [number, number][];
  /** Enemy the hero is fighting; the companion focuses the same target. */
  focusUid?: string;
}

export interface GameDatabase {
  monsters: MonsterDef[];
  items: ItemDef[];
  skills: SkillDef[];
  quests: QuestDef[];
}

export interface RemoteCompanionWorld {
  mapId: number;
  enemies: EnemyEntity[];
  drops: LootDrop[];
  resources: ResourceNode[];
  npcs: NpcEntity[];
  portals: PortalPoint[];
  mapClearTimeSec: number;
}

export interface CompanionState {
  name: string;
  personality?: 'SCOUT';
  hero: HeroState;
  path: [number, number][];
  repathTimer: number;
  attackTimer: number;
  lastMapId: number;
  thought?: string;
  tactic?: AdaptiveTactic;
  visitedMaps?: number[];
  travelCooldown?: number;
  portalLockTimer?: number;
  lastShopVisitSec?: number;
  lastGearCheckSec?: number;
  dodgeCooldownTimer?: number;
  noProgressTimer?: number;
  progressBestDist?: number;
  progressGoalId?: string;
  targetUid?: string;
  remoteWorld?: RemoteCompanionWorld | null;
}

export interface SimulationState {
  phase: GamePhase;
  elapsedSec: number;
  speedMultiplier: 1 | 2 | 8 | 20 | 100;
  currentMapId: number;
  visitedMaps: number[];
  exploredCells: Record<number, string[]>;
  hero: HeroState;
  companion: CompanionState;
  enemies: EnemyEntity[];
  drops: LootDrop[];
  resources: ResourceNode[];
  npcs: NpcEntity[];
  portals: PortalPoint[];
  floatingTexts: FloatingText[];
  effects: VisualEffect[];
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
