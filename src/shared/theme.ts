/**
 * Character metadata, mood labels, touch reactions, and stage themes
 * for Mika (Nano Banana 3 layered Live2D companion).
 */

export type ExpressionId = "calm" | "happy" | "shy" | "surprised" | "sleepy";
export type StageThemeId = "starlight" | "sakura" | "cyber" | "midnight";

export interface ExpressionMeta {
  readonly id: ExpressionId;
  readonly label: string;
  readonly shortLabel: string;
  readonly line: string;
}

export const EXPRESSIONS: readonly ExpressionMeta[] = [
  { id: "calm", label: "Calm", shortLabel: "Calm", line: "Touch or pat my head~" },
  { id: "happy", label: "Happy", shortLabel: "Happy", line: "Hehe, that feels nice!" },
  { id: "shy", label: "Shy", shortLabel: "Shy", line: "W-wait, not my cheeks!" },
  { id: "surprised", label: "Surprised", shortLabel: "Whoa", line: "Wah! You poked me!" },
  { id: "sleepy", label: "Sleepy", shortLabel: "Zzz", line: "Mmm... cozy watch..." },
];

export const EXPRESSION_IDS: readonly ExpressionId[] = [
  "calm",
  "happy",
  "shy",
  "surprised",
  "sleepy",
];

export const STAGE_THEMES: readonly StageThemeId[] = [
  "starlight",
  "sakura",
  "cyber",
  "midnight",
];

export function expressionIndex(id: ExpressionId): number {
  switch (id) {
    case "calm":
      return 0;
    case "happy":
      return 1;
    case "shy":
      return 2;
    case "surprised":
      return 3;
    case "sleepy":
      return 4;
  }
}

export function expressionByIndex(idx: number): ExpressionId {
  const n = ((idx % 5) + 5) % 5;
  switch (n) {
    case 0:
      return "calm";
    case 1:
      return "happy";
    case 2:
      return "shy";
    case 3:
      return "surprised";
    default:
      return "sleepy";
  }
}

export function themeByIndex(idx: number): StageThemeId {
  const n = ((idx % 4) + 4) % 4;
  switch (n) {
    case 0:
      return "starlight";
    case 1:
      return "sakura";
    case 2:
      return "cyber";
    default:
      return "midnight";
  }
}

export function themeLabel(id: StageThemeId): string {
  switch (id) {
    case "starlight":
      return "Starlight";
    case "sakura":
      return "Sakura";
    case "cyber":
      return "Cyber";
    case "midnight":
      return "Midnight";
  }
}

export function pad2(n: number): string {
  const v = Math.floor(n);
  return v < 10 ? `0${v}` : `${v}`;
}
