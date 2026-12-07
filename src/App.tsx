import React, { useCallback, useEffect, useRef, useState } from 'react';
import { GameCanvas } from './components/GameCanvas';
import { GameHud } from './components/GameHud';
import { soundFx } from './engine/audio';
import { preloadAtlasSheets } from './engine/hdTextures';
import {
  computeHumanBotAction,
  createBotMemory,
  HumanBotMemory,
  stepCachedPathSteering,
} from './engine/humanBot';
import {
  createInitialSimulation,
  loadMapIntoState,
  recomputeHeroStats,
  stepSimulation,
  syncUidCounter,
  updateCompanionAI,
} from './engine/rpgEngine';
import { repairCompanionPosition, resetBrainIfIdle } from './engine/aiRecovery';
import { computeReachableMask } from './engine/pathfinding';
import {
  AtlasData,
  GameDatabase,
  GameWindow,
  MapData,
  SimulationState,
  VirtualKey,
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
    const raw = window.localStorage.getItem(SAVE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredGame;
    const sim = parsed?.simulation;
    if (
      parsed.version !== SAVE_VERSION ||
      !sim?.hero ||
      !Array.isArray(sim.enemies) ||
      !Array.isArray(sim.visitedMaps) ||
      !parsed.botMemory ||
      !Number.isInteger(sim.currentMapId) ||
      sim.currentMapId < 0 ||
      sim.currentMapId >= mapCount
    ) return null;
    return parsed;
  } catch (error) {
    console.error('Не удалось прочитать сохранение Self Play:', error);
    return null;
  }
}

function writeSavedGame(simulation: SimulationState | null, botMemory: HumanBotMemory): void {
  if (!simulation || simulation.phase === 'TITLE_MENU') return;
  try {
    const snapshot: SimulationState = {
      ...simulation,
      logs: simulation.logs.slice(-120),
      floatingTexts: [],
      effects: [],
    };
    const stored: StoredGame = {
      version: SAVE_VERSION,
      savedAt: Date.now(),
      simulation: snapshot,
      botMemory: {
        ...botMemory,
        cachedPath: botMemory.cachedPath.slice(0, 160),
        unreachableUntil: Array.from(botMemory.unreachableUntil.entries()).slice(-300),
      },
    };
    window.localStorage.setItem(SAVE_KEY, JSON.stringify(stored));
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
          Object.assign(initial, saved.simulation);
          // Ids in the save were issued by the previous page session; continue after them.
          syncUidCounter(initial);
          initial.phase = saved.simulation.phase === 'TITLE_MENU' ? 'PLAYING' : saved.simulation.phase;
          // Preserve progress and append slots for newly added skills.
          initial.hero.skillLevels = db.skills.map((_, idx) => initial.hero.skillLevels?.[idx] || 0);
          initial.hero.skillCooldowns = db.skills.map((_, idx) => initial.hero.skillCooldowns?.[idx] || 0);
          if (initial.companion?.hero) {
            initial.companion.hero.skillLevels = db.skills.map(
              (_, idx) => initial.companion.hero.skillLevels?.[idx] || 0
            );
            initial.companion.hero.skillCooldowns = db.skills.map(
              (_, idx) => initial.companion.hero.skillCooldowns?.[idx] || 0
            );
            recomputeHeroStats(initial.companion.hero, db);
            if (!initial.companion.visitedMaps) {
              initial.companion.visitedMaps = [initial.companion.lastMapId || initial.currentMapId];
            }
          }
          botMemRef.current = {
            ...createBotMemory(),
            ...saved.botMemory,
            unreachableUntil: new Map(saved.botMemory.unreachableUntil || []),
          };
        } else {
          botMemRef.current = createBotMemory();
        }

        // Repair old saves that still place the hero in Zapolyarye's isolated upper section.
        let repairedZapolyaryeSave = false;
        if (saved && initial.currentMapId === 18 && maps[18]?.id === 18) {
          const questAreaMask = computeReachableMask(maps[18], 10, 10);
          const heroX = Math.round(initial.hero.x);
          const heroY = Math.round(initial.hero.y);
          const heroIndex = heroY * maps[18].w + heroX;
          if (
            heroX < 0 || heroY < 0 ||
            heroX >= maps[18].w || heroY >= maps[18].h ||
            questAreaMask[heroIndex] !== 1
          ) {
            loadMapIntoState(initial, maps, db, 18, 10, 10);
            botMemRef.current = createBotMemory();
            repairedZapolyaryeSave = true;
          }
        }

        simRef.current = initial;
        if (repairedZapolyaryeSave) {
          writeSavedGame(initial, botMemRef.current);
        }
        await Promise.race([
          preloadAtlasSheets(atlas),
          new Promise<void>((resolve) => window.setTimeout(resolve, 1500)),
        ]);
        if (cancelled) return;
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

  // Persist the live simulation; this file is the actual application entry point.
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
    // Expensive planning is deliberately decoupled from the 35 ms simulation
    // substeps. Rebuilding full-map BFS trees several times per rendered frame
    // was freezing the browser even at normal playback speed.
    let botThinkElapsed = 0;
    let companionThinkElapsed = 0;
    let recoveryElapsed = 0;
    let currentBotKey: VirtualKey = 'NONE';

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
          botThinkElapsed += dt;
          companionThinkElapsed += dt;
          recoveryElapsed += dt;

          // The hero planner and companion planner both perform map-wide BFS.
          // Run them at a bounded decision rate, not once per physics substep.
          if (recoveryElapsed >= 0.5) {
            repairCompanionPosition(sim, assets.maps);
            resetBrainIfIdle(sim, assets.maps, botMemRef.current, recoveryElapsed);
            recoveryElapsed = 0;
          }
          if (companionThinkElapsed >= 0.14) {
            updateCompanionAI(sim, assets.maps, assets.db, companionThinkElapsed);
            companionThinkElapsed = 0;
          }

          // O(1) substep path steering prevents corner overshoots between 140 ms BFS ticks.
          const activeMap = assets.maps[sim.currentMapId];
          if (activeMap && botThinkElapsed < 0.14) {
            const steered = stepCachedPathSteering(sim, activeMap, botMemRef.current, currentBotKey);
            currentBotKey = steered.key;
            if (steered.shouldReplan) {
              botThinkElapsed = 0.14;
            }
          }

          if (botThinkElapsed >= 0.14) {
            currentBotKey = computeHumanBotAction(
              sim,
              assets.maps,
              assets.db,
              botMemRef.current,
              botThinkElapsed
            );
            botThinkElapsed = 0;
          }

          stepSimulation(sim, assets.maps, assets.db, dt, currentBotKey);
          // Skills/interactions are edge-triggered; only movement persists
          // between planner decisions.
          if (currentBotKey !== 'UP' && currentBotKey !== 'DOWN' &&
              currentBotKey !== 'LEFT' && currentBotKey !== 'RIGHT') {
            currentBotKey = 'NONE';
          }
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

  const handleSetSpeed = useCallback((speed: 1 | 2 | 8 | 20 | 100) => {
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
