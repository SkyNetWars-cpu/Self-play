import React, { useEffect, useState } from 'react';
import { Pause, Play, RotateCcw, Volume2, VolumeX, X } from 'lucide-react';
import { countPotions } from '../engine/rpgEngine';
import {
  AdaptiveTactic,
  GameDatabase,
  GameWindow,
  MapData,
  SimulationState,
} from '../types/game';

interface GameHudProps {
  state: SimulationState;
  db: GameDatabase;
  maps: MapData[];
  openWindow: GameWindow;
  onSelectWindow: (win: GameWindow) => void;
  onTogglePause: () => void;
  onSetSpeed: (speed: 1 | 2 | 8 | 20 | 100) => void;
  onToggleMute: () => void;
  onRestart: () => void;
  onTeleportToFirstLocation: () => void;
  muted: boolean;
}

const TACTIC_LABELS: Record<AdaptiveTactic, string> = {
  BERSERK: 'Натиск',
  BALANCED: 'Равновесие',
  CAUTIOUS: 'Осторожно',
  QUEST_HUNTER: 'Задания',
};

const SLOT_LABELS: { key: keyof SimulationState['hero']['equipment']; label: string }[] = [
  { key: 'weapon', label: 'Оружие' },
  { key: 'helm', label: 'Шлем' },
  { key: 'armor', label: 'Доспех' },
  { key: 'boots', label: 'Сапоги' },
  { key: 'belt', label: 'Пояс' },
  { key: 'amulet', label: 'Амулет' },
];

export const GameHud: React.FC<GameHudProps> = ({
  state,
  db,
  maps,
  openWindow,
  onSelectWindow,
  onTogglePause,
  onSetSpeed,
  onToggleMute,
  onRestart,
  onTeleportToFirstLocation,
  muted,
}) => {
  const [iconErr, setIconErr] = useState(false);
  const { hero } = state;
  const currentMap = maps[state.currentMapId];
  const activeQuest = db.quests[state.activeQuestIdx];
  const questMapName = activeQuest ? maps[activeQuest.targetMap]?.name || '' : '';

  const hpPct = Math.min(100, (hero.hp / Math.max(1, hero.maxHp)) * 100);
  const mpPct = Math.min(100, (hero.mp / Math.max(1, hero.maxMp)) * 100);
  const xpPct = Math.min(100, (hero.xp / Math.max(1, hero.xpNext)) * 100);

  const hpPotions = countPotions(hero, db, 'HP');
  const mpPotions = countPotions(hero, db, 'MP');

  const toggleWindow = (win: GameWindow) => {
    onSelectWindow(openWindow === win ? 'NONE' : win);
  };

  useEffect(() => {
    if (openWindow === 'NONE') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onSelectWindow('NONE');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openWindow, onSelectWindow]);

  return (
    <div className="pointer-events-none fixed inset-0 z-20 flex flex-col justify-between p-2.5">
      {/* COMPACT TOP OVERLAYS: Micro Hero Status (Left) + Micro Quest Tracker left of Minimap (Right) */}
      <div className="flex items-start justify-between gap-2">
        <div className="pointer-events-auto w-56 bg-[#0C1119]/84 backdrop-blur-sm border border-[#B48E4A]/40 rounded px-2 py-1.5 shadow-lg space-y-1">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded border border-[#B48E4A]/55 bg-[#141C28] flex items-center justify-center shrink-0 overflow-hidden">
              {!iconErr ? (
                <img
                  src="/game/imgs/icon.png"
                  alt="Бурхан"
                  referrerPolicy="no-referrer"
                  onError={() => setIconErr(true)}
                  className="w-7 h-7 object-contain"
                />
              ) : (
                <span className="font-display text-xs font-bold text-amber-400">Б</span>
              )}
            </div>

            <div className="flex-1 min-w-0 space-y-0.5">
              <div className="flex items-baseline justify-between gap-1 text-[11px]">
                <span className="font-display font-bold text-amber-100 truncate">
                  Ур.{hero.level}
                </span>
                <span className="font-mono-num text-amber-400 shrink-0 tabular-nums">
                  {hero.gold}з
                </span>
              </div>

              <div className="relative h-2 bg-[#070A0F] border border-slate-800 rounded-sm overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-rose-700 to-rose-500 transition-all duration-150"
                  style={{ width: `${hpPct}%` }}
                />
                <span className="absolute inset-0 flex items-center justify-center text-[8px] font-mono-num font-semibold text-white leading-none tabular-nums">
                  {Math.ceil(hero.hp)}/{hero.maxHp}
                </span>
              </div>

              <div className="relative h-1.5 bg-[#070A0F] border border-slate-800 rounded-sm overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-sky-700 to-sky-400 transition-all duration-150"
                  style={{ width: `${mpPct}%` }}
                />
              </div>
            </div>
          </div>

          <div className="h-0.5 bg-[#070A0F] rounded-sm overflow-hidden">
            <div
              className="h-full bg-amber-400 transition-all duration-200"
              style={{ width: `${xpPct}%` }}
            />
          </div>

          <div className="flex items-center justify-between text-[10px] font-mono-num text-slate-300 tabular-nums">
            <span>А{hero.atk}</span>
            <span>З{hero.def}</span>
            <span>Кр{hero.critChance}%</span>
            <span className="text-amber-300">{TACTIC_LABELS[state.botIntent.tactic]}</span>
          </div>

          <div className="text-[10px] text-slate-300/90 truncate" title={state.botIntent.thought}>
            {currentMap?.name}: {state.botIntent.thought}
          </div>
          {state.currentMapId !== 1 && (
            <button
              type="button"
              onClick={onTeleportToFirstLocation}
              className="mt-1 px-1.5 py-0.5 text-[10px] font-medium text-amber-200 bg-[#141C28] border border-[#B48E4A]/35 rounded hover:bg-[#1A2635] hover:text-amber-100 transition-colors"
              title="Переместить героя на первую локацию"
            >
              На 1-ю локацию
            </button>
          )}
        </div>

        {/* Micro Quest Card placed neatly left of the 96px canvas minimap */}
        <div className="pointer-events-auto hidden md:block mr-[112px] w-48 bg-[#0C1119]/82 backdrop-blur-sm border border-[#B48E4A]/40 rounded px-2 py-1.5 shadow-lg">
          {activeQuest ? (
            <div className="space-y-0.5">
              <div className="flex items-center justify-between text-[10px] text-amber-400 font-semibold">
                <span>Задание</span>
                <span className="text-slate-400 font-normal truncate ml-1">{questMapName}</span>
              </div>
              <div className="text-[11px] font-semibold text-slate-100 truncate">
                {activeQuest.name}
              </div>
              <div className="text-[10px] font-mono-num text-slate-300 tabular-nums">
                {state.questTurnInReady
                  ? 'Готово — сдача отчёта'
                  : `Вр ${Math.min(state.questKills, activeQuest.killsNeeded)}/${activeQuest.killsNeeded} · Тр ${state.questItemsFound}/${state.questItemsNeeded}`}
              </div>
            </div>
          ) : (
            <div className="text-[11px] text-emerald-400 font-medium">Все задания сданы</div>
          )}
        </div>
      </div>

      {/* CENTER COMPACT MODAL RPG WINDOWS */}
      {openWindow !== 'NONE' && (
        <div className="pointer-events-auto my-auto mx-auto w-full max-w-2xl bg-[#0D121B]/95 backdrop-blur-md border border-[#B48E4A]/55 rounded-lg shadow-2xl overflow-hidden">
          <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-800 bg-[#121925]">
            <h2 className="font-display text-sm font-bold text-amber-200">
              {openWindow === 'CHARACTER'
                ? 'Персонаж, снаряжение и руны'
                : openWindow === 'SKILLS'
                ? `Навыки и умения (очков: ${hero.skillPoints})`
                : openWindow === 'QUESTS'
                ? 'Журнал заданий'
                : openWindow === 'WORLD_MAP'
                ? `Карта мира (${state.visitedMaps.length} / ${maps.filter((m) => m && m.id >= 1 && m.walk?.some((row) => row.some((tile) => tile === 1))).length})`
                : 'Хроника событий'}
            </h2>
            <button
              type="button"
              onClick={() => onSelectWindow('NONE')}
              aria-label="Закрыть окно"
              className="p-1 text-slate-400 hover:text-slate-100 rounded transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-4 max-h-[55vh] overflow-y-auto">
            {openWindow === 'CHARACTER' && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-3">
                  <div className="grid grid-cols-3 gap-2 text-xs bg-[#090D14] border border-slate-800 p-2.5 rounded tabular-nums">
                    <div>
                      <div className="text-[11px] text-slate-400">Атака</div>
                      <div className="font-mono-num font-semibold text-slate-100">{hero.atk}</div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-400">Защита</div>
                      <div className="font-mono-num font-semibold text-slate-100">{hero.def}</div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-400">Крит</div>
                      <div className="font-mono-num font-semibold text-amber-400">{hero.critChance}%</div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-400">Сила</div>
                      <div className="font-mono-num text-slate-200">{hero.baseStr}</div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-400">Ловкость</div>
                      <div className="font-mono-num text-slate-200">{hero.baseAgi}</div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-400">Вампир</div>
                      <div className="font-mono-num text-emerald-400">{hero.lifesteal}%</div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-400">Убито</div>
                      <div className="font-mono-num text-slate-200">{hero.kills}</div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-400">Сундуков</div>
                      <div className="font-mono-num text-slate-200">{hero.chestsOpened}</div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-400">Трав</div>
                      <div className="font-mono-num text-slate-200">{hero.herbsCollected}</div>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="text-xs font-semibold text-amber-300">Экипировка</div>
                    {SLOT_LABELS.map(({ key, label }) => {
                      const id = hero.equipment[key];
                      const item = id != null ? db.items[id] : null;
                      return (
                        <div
                          key={key}
                          className="flex items-center justify-between text-xs py-1 border-b border-slate-800/70"
                        >
                          <span className="text-slate-400">{label}</span>
                          <span className={item ? 'text-slate-100 font-medium' : 'text-slate-600'}>
                            {item ? item.name : 'Пусто'}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-3">
                  <div className="space-y-1.5">
                    <div className="text-xs font-semibold text-amber-300">Гнёзда рун (6)</div>
                    <div className="grid grid-cols-2 gap-1.5">
                      {hero.runes.map((runeId, idx) => {
                        const rune = runeId != null ? db.items[runeId] : null;
                        return (
                          <div
                            key={idx}
                            className="p-1.5 bg-[#090D14] border border-slate-800 rounded text-[11px]"
                          >
                            <div className="text-slate-500">Гнездо {idx + 1}</div>
                            <div className={rune ? 'text-purple-300 font-medium truncate' : 'text-slate-600'}>
                              {rune ? rune.name : 'Свободно'}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="text-xs font-semibold text-amber-300">
                      Сумка ({hero.inventory.length})
                    </div>
                    <div className="max-h-36 overflow-y-auto space-y-0.5 pr-1">
                      {hero.inventory.map((inv) => {
                        const item = db.items[inv.itemId];
                        if (!item) return null;
                        return (
                          <div key={inv.uid} className="flex justify-between text-xs text-slate-300 py-0.5">
                            <span className="truncate pr-2">
                              {item.name} <span className="font-mono-num text-slate-500">×{inv.qty}</span>
                            </span>
                            <span className="font-mono-num text-slate-400 shrink-0 tabular-nums">
                              {item.atk > 0
                                ? `+${item.atk} АТК`
                                : item.def > 0
                                ? `+${item.def} ЗАЩ`
                                : item.hp > 0
                                ? `+${item.hp} HP`
                                : item.mp > 0
                                ? `+${item.mp} MP`
                                : `${item.price}з`}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {openWindow === 'SKILLS' && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {db.skills.map((skill, idx) => {
                  const lvl = hero.skillLevels[idx] || 0;
                  return (
                    <div
                      key={skill.id}
                      className="p-2.5 bg-[#090D14] border border-slate-800 rounded space-y-1"
                    >
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-slate-100">{skill.name}</span>
                        <span className="font-mono-num text-amber-400 tabular-nums">Ур. {lvl}/5</span>
                      </div>
                      <p className="text-[11px] text-slate-400 leading-snug">{skill.desc}</p>
                      {skill.type !== 'passive' && (
                        <div className="text-[10px] font-mono-num text-slate-500 tabular-nums">
                          Мана: {skill.mpCost} · Откат: {skill.cooldown}с
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {openWindow === 'QUESTS' && (
              <div className="space-y-3">
                {activeQuest && (
                  <div className="p-3 bg-[#090D14] border border-[#B48E4A]/45 rounded space-y-1.5">
                    <div className="text-[11px] font-semibold text-amber-400">Текущее задание</div>
                    <div className="text-sm font-bold text-slate-100">{activeQuest.name}</div>
                    <p className="text-xs text-slate-300 leading-snug">{activeQuest.desc}</p>
                    <div className="text-xs font-mono-num text-slate-400 tabular-nums">
                      Локация: {questMapName} · Враги: {state.questKills}/{activeQuest.killsNeeded} · Трофеи: {state.questItemsFound}/{state.questItemsNeeded}
                    </div>
                  </div>
                )}
                <div className="space-y-1">
                  {db.quests.map((q, idx) => {
                    const done = state.completedQuests.includes(q.id);
                    const cur = idx === state.activeQuestIdx && !done;
                    return (
                      <div
                        key={q.id}
                        className="flex items-center justify-between text-xs py-1 border-b border-slate-800/70"
                      >
                        <span className={done ? 'text-slate-500 line-through' : cur ? 'text-amber-300 font-semibold' : 'text-slate-300'}>
                          {q.name}
                        </span>
                        <span className="font-mono-num text-slate-500 tabular-nums">
                          {done ? 'Сдано' : cur ? 'В работе' : `Ур. ${q.level}`}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {openWindow === 'WORLD_MAP' && (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-1.5">
                {maps
                  .filter((m) => m && m.id >= 1)
                  .map((m) => {
                    const isCur = m.id === state.currentMapId;
                    const isVis = state.visitedMaps.includes(m.id);
                    const isQuest = activeQuest?.targetMap === m.id;
                    return (
                      <div
                        key={m.id}
                        className={`p-2 rounded border text-xs ${
                          isCur
                            ? 'bg-amber-500/15 border-amber-500 text-amber-200'
                            : isQuest
                            ? 'bg-sky-500/10 border-sky-500/50 text-sky-200'
                            : isVis
                            ? 'bg-[#090D14] border-slate-700 text-slate-200'
                            : 'bg-[#070A0F] border-slate-800/60 text-slate-500'
                        }`}
                      >
                        <div className="flex justify-between font-mono-num text-[10px] text-slate-400 tabular-nums">
                          <span>#{m.id}</span>
                          <span>{isCur ? 'Здесь' : isQuest ? 'Цель' : isVis ? 'Открыта' : 'Закрыта'}</span>
                        </div>
                        <div className="font-medium truncate mt-0.5 text-[11px]">{m.name}</div>
                      </div>
                    );
                  })}
              </div>
            )}

            {openWindow === 'LOG' && (
              <div className="space-y-1">
                {state.logs.map((entry) => (
                  <div key={entry.id} className="text-xs text-slate-300 leading-snug">
                    <span className="font-mono-num text-slate-500 mr-2 tabular-nums">{entry.timeStr}</span>
                    <span className="text-amber-400 font-semibold mr-2">[{entry.category}]</span>
                    <span>{entry.message}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SLIM BOTTOM DOCK: Compact Menu Tabs + Potions + Playback Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="pointer-events-auto flex flex-wrap items-center gap-0.5 bg-[#0C1119]/84 backdrop-blur-sm border border-[#B48E4A]/40 rounded p-1 shadow-lg">
          {(
            [
              { id: 'CHARACTER', label: 'Персонаж' },
              { id: 'SKILLS', label: hero.skillPoints > 0 ? `Навыки +${hero.skillPoints}` : 'Навыки' },
              { id: 'QUESTS', label: 'Задания' },
              { id: 'WORLD_MAP', label: 'Карта' },
              { id: 'LOG', label: 'Журнал' },
            ] as { id: GameWindow; label: string }[]
          ).map((btn) => (
            <button
              key={btn.id}
              type="button"
              onClick={() => toggleWindow(btn.id)}
              className={`px-2 py-1 text-[11px] font-semibold rounded transition-colors whitespace-nowrap shrink-0 ${
                openWindow === btn.id
                  ? 'bg-amber-500 text-slate-950'
                  : 'text-slate-200 hover:bg-slate-800'
              }`}
            >
              {btn.label}
            </button>
          ))}
        </div>

        <div className="pointer-events-auto flex items-center gap-1 bg-[#0C1119]/84 backdrop-blur-sm border border-[#B48E4A]/40 rounded p-1 shadow-lg">
          <span className="hidden sm:inline px-1.5 text-[10px] font-mono-num text-emerald-300 tabular-nums">
            HP×{hpPotions}
          </span>
          <span className="hidden sm:inline px-1.5 text-[10px] font-mono-num text-sky-300 tabular-nums border-r border-slate-800 pr-2 mr-0.5">
            MP×{mpPotions}
          </span>
          {([1, 2, 8, 20, 100] as const).map((sp) => (
            <button
              key={sp}
              type="button"
              onClick={() => onSetSpeed(sp)}
              className={`px-1.5 py-0.5 text-[11px] font-mono-num font-semibold rounded transition-colors tabular-nums ${
                state.speedMultiplier === sp
                  ? 'bg-[#1E293B] text-amber-400'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {sp}x
            </button>
          ))}
          <button
            type="button"
            onClick={onTogglePause}
            aria-label={state.phase === 'PLAYING' ? 'Пауза' : 'Продолжить'}
            className="p-1 text-slate-200 hover:bg-slate-800 rounded transition-colors"
          >
            {state.phase === 'PLAYING' ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={onToggleMute}
            aria-label={muted ? 'Включить звук' : 'Выключить звук'}
            className="p-1 text-slate-200 hover:bg-slate-800 rounded transition-colors"
          >
            {muted ? <VolumeX className="w-3.5 h-3.5" /> : <Volume2 className="w-3.5 h-3.5" />}
          </button>
          <button
            type="button"
            onClick={onRestart}
            aria-label="Начать заново"
            className="p-1 text-slate-200 hover:bg-slate-800 rounded transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
