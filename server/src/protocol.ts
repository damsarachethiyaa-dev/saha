import type { Deletion, Id, Insertion, Update, Version } from "@saha/crdt";

export interface Cursor {
  anchor: Id | null;
  head: Id | null;
}

export interface Person {
  client: number;
  name: string;
  color: number;
  cursor: Cursor | null;
}

export interface Message {
  id: string;
  name: string;
  color: number;
  text: string;
  at: string;
}

export type FromClient =
  | { t: "hello"; key: string; client: number; name: string; color: number; version: Version }
  | { t: "edit"; n: number; update: Update }
  | { t: "cursor"; cursor: Cursor | null; name: string; color: number }
  | { t: "say"; id: string; text: string }
  | { t: "ping" };

export type FromServer =
  | { t: "welcome"; canEdit: boolean; viewKey: string; version: Version; update: Update; people: Person[]; messages: Message[] }
  /** Every edit up to `n` is stored safely. */
  | { t: "saved"; n: number }
  | { t: "update"; update: Update }
  | { t: "person"; person: Person }
  | { t: "left"; client: number }
  | { t: "message"; message: Message }
  | { t: "refused"; why: "NOT_FOUND" | "READ_ONLY" | "BAD_MESSAGE" | "TOO_LONG" }
  | { t: "pong" };

export const LIMITS = { textAtOnce: 1_000_000, documentLength: 1_000_000, partsAtOnce: 100_000, message: 2_000, name: 40 };

const isNumber = (x: unknown, max = 2 ** 48): x is number => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= max;
const isId = (x: unknown): x is Id => Array.isArray(x) && x.length === 2 && isNumber(x[0]) && isNumber(x[1]);
const isPlace = (x: unknown): x is Id | null => x === null || isId(x);
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

const isInsertion = (x: unknown): x is Insertion =>
  isObject(x) && isId(x.i) && isPlace(x.l) && isPlace(x.r) &&
  (typeof x.s === "string" ? x.s.length > 0 && x.n === undefined : isNumber(x.n) && x.n > 0);
const isDeletion = (x: unknown): x is Deletion => isObject(x) && isId(x.i) && isNumber(x.n) && x.n > 0;

function isUpdate(x: unknown): x is Update {
  return isObject(x) && Array.isArray(x.ins) && Array.isArray(x.del) &&
    x.ins.length + x.del.length <= LIMITS.partsAtOnce && x.ins.every(isInsertion) && x.del.every(isDeletion);
}
const isCursor = (x: unknown): x is Cursor | null => x === null || (isObject(x) && isPlace(x.anchor) && isPlace(x.head));
const isName = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0 && x.length <= LIMITS.name;

/** Never trusts what arrives. null: not a message we know. */
export function read(raw: string): FromClient | null {
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(m)) return null;
  switch (m.t) {
    case "hello":
      return typeof m.key === "string" && isNumber(m.client) && isName(m.name) && isNumber(m.color, 360) && isObject(m.version) &&
        Object.values(m.version).every((v) => isNumber(v)) ? (m as FromClient) : null;
    case "edit":
      return isNumber(m.n) && isUpdate(m.update) ? (m as FromClient) : null;
    case "cursor":
      return isCursor(m.cursor) && isName(m.name) && isNumber(m.color, 360) ? (m as FromClient) : null;
    case "say":
      return typeof m.id === "string" && /^[0-9a-f-]{36}$/.test(m.id) && typeof m.text === "string" &&
        m.text.trim().length > 0 && m.text.length <= LIMITS.message ? (m as FromClient) : null;
    case "ping":
      return { t: "ping" };
    default:
      return null;
  }
}
