import { storage } from "starhermit:storage";
import { Content, Rules, type Cfg, type Cmd } from "./classic.ts";

export const SAVED_SHIELD_KEY = "guardiansketch.lastreplay";

interface SavedShield {
  version: 1;
  kind: string;
  id: string;
  seed: number;
  date?: string;
  commands: Cmd[];
  finalHash: string;
}

export function keepShield(cfg: Cfg, commands: Cmd[], finalHash: string): void {
  const record: SavedShield = {
    version: 1, kind: cfg.kind, id: cfg.id, seed: cfg.seed, date: cfg.date, commands, finalHash,
  };
  storage.set(SAVED_SHIELD_KEY, JSON.stringify(record));
}

export function readShield(): SavedShield | null {
  try {
    const raw = storage.getText(SAVED_SHIELD_KEY);
    if (!raw) return null;
    const record = JSON.parse(raw) as SavedShield;
    if (record?.version !== 1 || !Number.isInteger(record.seed) || record.seed < 0 ||
        record.seed > 0xffffffff || typeof record.finalHash !== "string" || !Array.isArray(record.commands)) return null;
    return record;
  } catch {
    return null;
  }
}

export function restoreShield(record: SavedShield) {
  const cfg = recoverStorm(record);
  if (!cfg || cfg.id !== record.id || cfg.seed !== record.seed ||
      record.commands.length > cfg.ink.maxStrokes + 1) return null;

  let state = Rules.createGame(cfg);
  for (const [index, command] of record.commands.entries()) {
    const expected = index === record.commands.length - 1 ? "release" : "stroke";
    if (command?.type !== expected || Rules.validateCommandShape(command)) return null;
    const next = Rules.applyCommand(state, command);
    if (!next.ok) return null;
    state = next.state;
  }
  if (!state.trace || !state.strokes.length || String(Rules.hashState(state)) !== record.finalHash) return null;
  return state;
}

function recoverStorm(record: SavedShield): Cfg | undefined {
  switch (record.kind) {
    case "journey": return Content.JOURNEY.find((cfg) => cfg.id === record.id);
    case "challenge": return Content.CHALLENGES.find((cfg) => cfg.id === record.id);
    case "custom": return Content.makeCustom(Content.decodeStorm(record.id.replace(/^custom-/, "")) ?? { cx: 0, budget: 0, hazards: [] }) ?? undefined;
    case "score": return Content.makeStorm(record.seed);
    case "tutorial": return Content.tutorialLessons().find((lesson) => lesson.cfg.id === record.id)?.cfg;
    case "practice": {
      const preset = Content.PRACTICE.find(({ id }) => "practice-" + id === record.id);
      return preset ? Content.makePractice(preset.id, record.seed) : undefined;
    }
    case "daily": return typeof record.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(record.date)
      ? Content.dailyConfig(record.date) : undefined;
    default: return undefined;
  }
}
