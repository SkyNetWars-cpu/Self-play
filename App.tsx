import React, { useCallback, useEffect, useRef, useState } from 'react';
import { GameCanvas } from './components/GameCanvas';
import { GameHud } from './components/GameHud';
import { soundFx } from './engine/audio';
import { computeHumanBotAction, createBotMemory, HumanBotMemory } from './engine/humanBot';
import { repairCompanionPosition, resetBrainIfIdle } from './engine/aiRecovery';
import { createInitialSimulation, stepSimulation, updateCompanionAI } from './engine/rpgEngine';
import {
  AtlasData,
  GameDatabase,
  GameWindow,
  MapData,
  SimulationState,
} from './types/game';

const SAVE_KEY = 'burhan-selfplay-save-v1';
const SAVE_VERSION = 1;

interface StoredGame {
  version: number;
  savedAt: number;
  simulation: SimulationState;
  botMemory: Omit<HumanBotMemory, 'unreachableUntil'> & {
    unreachableUntil: [string, number][];
  };
}

function readSavedGame(mapCount: number): StoredGame | null {
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredGame;
    const sim = parsed?.simulation;
    if (
      parsed.version !== SAVE_VERSION ||
      !sim ||
      !sim.hero ||
      !Array.isArray(sim.enemies) ||
      !Array.isArray(sim.visitedMaps) ||
      !parsed.botMemory ||
      !Number.isInteger(sim.currentMapId) ||
      sim.currentMapId < 0 ||
      sim.currentMapId >= mapCount
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeSavedGame(
  simulation: SimulationState | null,
  botMemory: HumanBotMemory
): void {
  if (!simulation || simulation.phase === 'TITLE_MENU') return;
  try {
    const stored: StoredGame = {
      version: SAVE_VERSION,
      savedAt: Date.now(),
      simulation,
      botMemory: {
        ...botMemory,
        unreachableUntil: Array.from(botMemory.unreachableUntil.entries()),
      },
    };
    localStorage.setItem(SAVE_KEY, JSON.stringify(stored));
  } catch (error) {
    console.error('Не удалось сохранить прогресс Self Play:', error);
  }
}

interface GameAssets {
  atlas: AtlasData;
  maps: MapData[];
  db: GameDatabase;
}

export default function App() {
  const [assets, setAssets] = useState<GameAssets | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openWindow, setOpenWindow] = useState<GameWindow>('NONE');
  const [muted, setMuted] = useState(false);
  const [logoError, setLogoError] = useState(false);
  const [renderTick, setRenderTick] = useState(0);

  const simRef = useRef<SimulationState | null>(null);
  const botMemRef = useRef<HumanBotMemory>(createBotMemory());

  useEffect(() => {
    let cancelled = false;
    async function loadAll() {
      try {
        const [atlasRes, mapsRes, dbRes] = await Promise.all([
          fetch('/game/atlas.json'),
          fetch('/game/maps.json'),
          fetch('/game/db.json'),
        ]);
        if (!atlasRes.ok || !mapsRes.ok || !dbRes.ok) {
          throw new Error('Не удалось загрузить игровые ресурсы.');
        }
        const [atlas, maps, db] = (await Promise.all([
          atlasRes.json(),
          mapsRes.json(),
          dbRes.json(),
        ])) as [AtlasData, MapData[], GameDatabase];

        if (cancelled) return;
        const initial = createInitialSimulation(maps, db);
        const saved = readSavedGame(maps.length);
        if (saved) {
          // Resume the last session instead of starting a new run.
          Object.assign(initial, saved.simulation);
          // Older saves predate the companion; place the new ally beside the restored hero.
          if (!saved.simulation.companion && initial.companion) {
            initial.companion.hero.x = initial.hero.x - 1;
            initial.companion.hero.y = initial.hero.y;
            initial.companion.lastMapId = initial.currentMapId;
            initial.companion.path = [];
          }
          initial.phase = saved.simulation.phase === 'TITLE_MENU'
            ? 'PLAYING'
            : saved.simulation.phase;
          const restoredMemory = saved.botMemory;
          botMemRef.current = {
            ...createBotMemory(),
            ...restoredMemory,
            unreachableUntil: new Map(restoredMemory.unreachableUntil || []),
          };
        } else {
          botMemRef.current = createBotMemory();
        }
        simRef.current = initial;
        setAssets({ atlas, maps, db });
        setRenderTick((t) => t + 1);
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Ошибка загрузки данных.');
        }
      }
    }
    loadAll();
    return () => {
      cancelled = true;
    };
  }, []);

  // Autosave the complete simulation and autonomous bot memory.
  useEffect(() => {
    if (!assets) return;
    const save = () => writeSavedGame(simRef.current, botMemRef.current);
    const intervalId = window.setInterval(save, 2000);
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') save();
    };
    window.addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      save();
      window.clearInterval(intervalId);
      window.removeEventListener('pagehide', save);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [assets]);

  useEffect(() => {
    if (!assets) return;
    let rafId = 0;
    let lastTime = performance.now();
    let uiAccum = 0;

    const frame = (now: number) => {
      const rawDt = Math.min(0.08, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      const sim = simRef.current;
      if (sim && sim.phase === 'PLAYING') {
        const totalDt = rawDt * sim.speedMultiplier;
        const subStep = 0.035;
        let remaining = totalDt;

        while (remaining > 0.0001) {
          const dt = Math.min(subStep, remaining);
          remaining -= dt;
          resetBrainIfIdle(sim, assets.maps, botMemRef.current, dt);
          repairCompanionPosition(sim, assets.maps);
          updateCompanionAI(sim, assets.maps, assets.db, dt);
          const chosenKey = computeHumanBotAction(
            sim,
            assets.maps,
            assets.db,
            botMemRef.current,
            dt
          );
          stepSimulation(sim, assets.maps, assets.db, dt, chosenKey);
        }

        uiAccum += rawDt;
        if (uiAccum >= 0.04) {
          uiAccum = 0;
          setRenderTick((t) => t + 1);
        }
      }

      rafId = requestAnimationFrame(frame);
    };

    rafId = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(rafId);
  }, [assets]);

  const handleStartGame = useCallback(() => {
    if (!simRef.current) return;
    simRef.current.phase = 'PLAYING';
    setRenderTick((t) => t + 1);
  }, []);

  const handleRestart = useCallback(() => {
    if (!assets) return;
    const fresh = createInitialSimulation(assets.maps, assets.db);
    fresh.phase = 'PLAYING';
    simRef.current = fresh;
    botMemRef.current = createBotMemory();
    setOpenWindow('NONE');
    setRenderTick((t) => t + 1);
  }, [assets]);

  const handleTogglePause = useCallback(() => {
    const sim = simRef.current;
    if (!sim) return;
    if (sim.phase === 'PLAYING') sim.phase = 'PAUSED';
    else if (sim.phase === 'PAUSED') sim.phase = 'PLAYING';
    setRenderTick((t) => t + 1);
  }, []);

  const handleSetSpeed = useCallback((speed: 1 | 2 | 4) => {
    if (!simRef.current) return;
    simRef.current.speedMultiplier = speed;
    setRenderTick((t) => t + 1);
  }, []);

  const handleToggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      soundFx.muted = next;
      return next;
    });
  }, []);

  if (loadError) {
    return (
      <div className="fixed inset-0 flex items-center justify-center p-6 bg-[#070A0F]">
        <div className="max-w-md w-full bg-[#0E141D] border border-slate-800 rounded-lg p-6 space-y-3">
          <h1 className="font-display text-lg font-bold text-rose-400">Ошибка загрузки</h1>
          <p className="text-sm text-slate-300">{loadError}</p>
        </div>
      </div>
    );
  }

  if (!assets || !simRef.current) {
    return (
      <div className="fixed inset-0 flex items-center justify-center p-6 bg-[#070A0F]">
        <div className="text-center space-y-2">
          <div className="font-display text-2xl font-bold text-amber-400">Бурхан</div>
          <p className="text-sm text-slate-400">Подготовка мира и текстур высокого разрешения...</p>
        </div>
      </div>
    );
  }

  const sim = simRef.current;

  return (
    <div className="fixed inset-0 overflow-hidden bg-[#070A0F] select-none">
      {/* Full-Screen HD Game World Canvas */}
      <GameCanvas
        state={sim}
        atlas={assets.atlas}
        maps={assets.maps}
        renderTick={renderTick}
      />

      {/* Persistent companion indicator; the ally also appears as an actor in the world. */}
      {sim.phase !== 'TITLE_MENU' && sim.companion?.hero && (
        <div className="fixed bottom-4 left-4 z-20 w-44 rounded-md border border-sky-400/50 bg-[#08131D]/90 px-3 py-2 shadow-lg pointer-events-none">
          <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-sky-200">
            <span>{sim.companion.name}</span>
            <span>Ур. {sim.companion.hero.level}</span>
          </div>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-700">
            <div
              className="h-full bg-sky-400"
              style={{ width: `${Math.max(0, Math.min(100, sim.companion.hero.hp / Math.max(1, sim.companion.hero.maxHp) * 100))}%` }}
            />
          </div>
          <div className="mt-1 text-[10px] text-slate-300">
            HP {Math.round(sim.companion.hero.hp)} / {sim.companion.hero.maxHp}
          </div>
        </div>
      )}

      {/* Full-Screen Title Menu Overlay */}
      {sim.phase === 'TITLE_MENU' && (
        <div className="fixed inset-0 z-30 flex items-center justify-center bg-[#070A0F]/80 backdrop-blur-sm p-6">
          <div className="max-w-md w-full bg-[#0D121B]/95 border border-[#B48E4A]/50 rounded-lg p-8 text-center space-y-6 shadow-2xl">
            <div className="h-28 flex items-center justify-center">
              {!logoError ? (
                <img
                  src="/game/imgs/logo1.png"
                  alt="Бурхан — Убийца Демонов"
                  referrerPolicy="no-referrer"
                  onError={() => setLogoError(true)}
                  className="max-h-full w-auto object-contain pixelated"
                />
              ) : (
                <h1 className="font-display text-3xl font-bold text-amber-400">Бурхан</h1>
              )}
            </div>

            <div className="space-y-2">
              <h1 className="font-display text-xl font-bold text-amber-100 [text-wrap:balance]">
                Бурхан — Убийца Демонов
              </h1>
              <p className="text-sm text-slate-300 leading-relaxed">
                Автономная RPG с адаптивным искусственным интеллектом. Герой сам берёт и сдаёт
                задания, сражается, собирает травы и трофеи, торгует и исследует 48 локаций.
              </p>
            </div>

            <button
              type="button"
              onClick={handleStartGame}
              className="w-full py-3 px-6 text-sm font-semibold bg-amber-500 hover:bg-amber-400 text-slate-950 rounded-md transition-colors"
            >
              Начать игру
            </button>
          </div>
        </div>
      )}

      {/* Authentic In-Game RPG HUD */}
      {sim.phase !== 'TITLE_MENU' && (
        <GameHud
          state={sim}
          db={assets.db}
          maps={assets.maps}
          openWindow={openWindow}
          onSelectWindow={setOpenWindow}
          onTogglePause={handleTogglePause}
          onSetSpeed={handleSetSpeed}
          onToggleMute={handleToggleMute}
          onRestart={handleRestart}
          muted={muted}
        />
      )}

      {/* Pause Overlay */}
      {sim.phase === 'PAUSED' && openWindow === 'NONE' && (
        <div className="fixed inset-0 z-10 flex items-center justify-center bg-black/50 pointer-events-none">
          <div className="pointer-events-auto bg-[#0C1119]/95 border border-[#B48E4A]/50 rounded-lg px-8 py-6 text-center space-y-4 shadow-2xl">
            <div className="font-display text-xl font-bold text-amber-100">Пауза</div>
            <button
              type="button"
              onClick={handleTogglePause}
              className="px-6 py-2 text-sm font-semibold bg-amber-500 hover:bg-amber-400 text-slate-950 rounded-md transition-colors"
            >
              Продолжить
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
