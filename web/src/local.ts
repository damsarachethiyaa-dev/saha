import type { Update } from "@saha/crdt";

/** What this computer remembers: who you are, recent documents, and text that is not on the server yet. */

export interface Me {
  name: string;
  color: number;
}

const ANIMALS = ["Leopard", "Peacock", "Elephant", "Turtle", "Hornbill", "Loris", "Kingfisher", "Dolphin", "Deer", "Junglefowl"];
/** Colours that are far apart and readable on white and on black. */
const COLORS = [14, 212, 145, 280, 45, 330, 180, 95];

function read<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as T | null;
  } catch {
    return null;
  }
}
function write(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage is full or switched off. The document itself is not affected.
  }
}
const pick = <T>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)]!;

export function me(): Me {
  const known = read<Me>("me");
  if (known) return known;
  const fresh = { name: pick(ANIMALS), color: pick(COLORS) };
  write("me", fresh);
  return fresh;
}
export const rememberMe = (value: Me) => write("me", value);

export interface Recent {
  key: string;
  title: string;
  at: number;
}
export const recent = () => read<Recent[]>("recent") ?? [];
export function rememberRecent(key: string, title: string): void {
  write("recent", [{ key, title, at: Date.now() }, ...recent().filter((r) => r.key !== key)].slice(0, 12));
}
export function forgetRecent(key: string): void {
  write("recent", recent().filter((r) => r.key !== key));
}

// ---- text, in IndexedDB. Every open tab has its own entry, so two offline tabs never overwrite each other. ----

interface Entry {
  document: string;
  client: number;
  stamp: number;
  text: string;
}

let database: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  database ??= new Promise((done, failed) => {
    const request = indexedDB.open("saha", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("texts", { keyPath: ["document", "client"] });
    request.onsuccess = () => done(request.result);
    request.onerror = () => failed(request.error);
  });
  return database;
}
const ofDocument = (key: string) => IDBKeyRange.bound([key, 0], [key, Infinity]);

export async function loadTexts(key: string): Promise<{ updates: Update[]; entries: { client: number; stamp: number }[] }> {
  try {
    const store = (await open()).transaction("texts").objectStore("texts");
    const found = await new Promise<Entry[]>((done, failed) => {
      const request = store.getAll(ofDocument(key));
      request.onsuccess = () => done(request.result as Entry[]);
      request.onerror = () => failed(request.error);
    });
    return { updates: found.map((e) => JSON.parse(e.text) as Update), entries: found.map(({ client, stamp }) => ({ client, stamp })) };
  } catch {
    return { updates: [], entries: [] };
  }
}

export async function saveText(key: string, client: number, update: Update): Promise<void> {
  try {
    const entry: Entry = { document: key, client, stamp: Date.now(), text: JSON.stringify(update) };
    (await open()).transaction("texts", "readwrite").objectStore("texts").put(entry);
  } catch {
    // Private windows may refuse. Then only an open tab keeps unsent text.
  }
}

/** Removes entries whose text has reached the server, unless their tab wrote something new since. */
export async function clearTexts(key: string, entries: { client: number; stamp: number }[]): Promise<void> {
  try {
    const store = (await open()).transaction("texts", "readwrite").objectStore("texts");
    for (const { client, stamp } of entries) {
      const request = store.get([key, client]);
      request.onsuccess = () => {
        if ((request.result as Entry | undefined)?.stamp === stamp) store.delete([key, client]);
      };
    }
  } catch {
    // Kept a little longer. Reading old text again changes nothing.
  }
}
