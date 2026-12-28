import { type Change, type Deletion, TextDoc, UndoStack, type Update } from "@saha/crdt";
import type { Cursor, FromClient, FromServer, Message, Person } from "../../server/src/protocol.ts";
import { clearTexts, loadTexts, type Me, saveText } from "./local.ts";

export type { Message, Person } from "../../server/src/protocol.ts";

export interface View {
  /** opening: nothing to show yet. offline: you can write, and it is kept on this computer. */
  state: "opening" | "live" | "offline" | "missing";
  canEdit: boolean;
  viewKey: string | null;
  /** Something you wrote is not stored on the server yet. */
  unsaved: boolean;
  people: readonly Person[];
  messages: readonly (Message & { waiting?: boolean })[];
  problem: "TOO_LONG" | "BAD_MESSAGE" | null;
}

const EMPTY: Update = { ins: [], del: [] };

/** Keeps one document in step with the server. Everything here also works without a connection. */
export class Live {
  readonly client = 1 + Math.floor(Math.random() * 2 ** 40);
  readonly doc = new TextDoc(this.client);
  readonly undo = new UndoStack(this.doc);
  view: View = { state: "opening", canEdit: false, viewKey: null, unsaved: false, people: [], messages: [], problem: null };
  /** Called with the steps to show a change that was not typed in this editor. */
  onChange: (changes: Change[]) => void = () => undefined;

  readonly #key: string;
  #me: Me;
  readonly #listeners = new Set<() => void>();
  #socket: WebSocket | null = null;
  #welcome = false;
  #outgoing: Update = EMPTY;
  #sent = 0;
  #saved = 0;
  #unsent: { id: string; text: string }[] = [];
  #cursor: Cursor | null = null;
  #cursorSent = 0;
  #heardAt = 0;
  #pause = 300;
  #timers: { send?: number; cursor?: number; keep?: number; connect?: number } = {};
  #beat = 0;
  #old: { client: number; stamp: number }[] = [];
  #closed = false;

  constructor(key: string, me: Me) {
    this.#key = key;
    this.#me = me;
    void this.#open();
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };
  snapshot = () => this.view;

  #set(change: Partial<View>): void {
    this.view = { ...this.view, ...change };
    for (const listener of this.#listeners) listener();
  }

  async #open(): Promise<void> {
    const { updates, entries } = await loadTexts(this.#key);
    if (this.#closed) return;
    this.#old = entries;
    if (updates.length > 0) {
      for (const update of updates) this.#take(update);
      this.#set({ state: "offline", canEdit: true });
    }
    addEventListener("online", this.#now);
    addEventListener("visibilitychange", this.#now);
    this.#beat = window.setInterval(() => this.#check(), 5_000);
    this.#connect();
  }

  close(): void {
    this.#closed = true;
    removeEventListener("online", this.#now);
    removeEventListener("visibilitychange", this.#now);
    clearInterval(this.#beat);
    for (const timer of Object.values(this.#timers)) clearTimeout(timer);
    this.#socket?.close();
  }

  // ---- what you do ----

  /** Takes over a change that was made in the editor. */
  edit(changes: { from: number; to: number; text: string }[]): void {
    const now = Date.now();
    // From the end to the start, so that earlier positions stay correct.
    for (const { from, to, text } of changes.toReversed()) this.#send(this.undo.edit(from, to, text, now));
  }

  /** A change that does not come from the editor, so the editor has to be told too. */
  replace(from: number, to: number, text: string): void {
    this.undo.separate();
    this.edit([{ from, to, text }]);
    this.undo.separate();
    this.onChange([{ from, to, insert: text }]);
  }

  reverse(which: "undo" | "redo"): void {
    const done = this.undo[which]();
    if (!done) return;
    this.onChange(done.changes);
    this.#send(done.update);
  }

  moveCursor(anchor: number, head: number): void {
    this.#cursor = { anchor: this.doc.anchorAt(anchor), head: this.doc.anchorAt(head) };
    this.#timers.cursor ??= window.setTimeout(() => this.#tellCursor(), 60);
  }

  rename(me: Me): void {
    this.#me = me;
    this.#tellCursor();
  }

  say(text: string): void {
    const id = crypto.randomUUID();
    this.#unsent.push({ id, text });
    this.#set({ messages: [...this.view.messages, { id, text, name: this.#me.name, color: this.#me.color, at: new Date().toISOString(), waiting: true }] });
    this.#tell({ t: "say", id, text });
  }

  // ---- sending ----

  #send(update: Update): void {
    this.#outgoing = { ins: [...this.#outgoing.ins, ...update.ins], del: [...this.#outgoing.del, ...update.del] };
    if (!this.view.unsaved) this.#set({ unsaved: true });
    this.#keep();
    // A few letters travel together.
    this.#timers.send ??= window.setTimeout(() => {
      this.#timers.send = undefined;
      this.#flush();
    }, 40);
  }

  #flush(): void {
    // Without a connection nothing has to be remembered here: after the next welcome, everything the server
    // does not have is worked out again from the document itself.
    if (!this.#welcome || this.#outgoing.ins.length + this.#outgoing.del.length === 0) return;
    this.#tell({ t: "edit", n: ++this.#sent, update: this.#outgoing });
    this.#outgoing = EMPTY;
  }

  #tellCursor(): void {
    this.#timers.cursor = undefined;
    // The letters in front of the cursor go first, otherwise nobody knows where it is.
    this.#flush();
    this.#cursorSent = Date.now();
    this.#tell({ t: "cursor", cursor: this.#cursor, name: this.#me.name, color: this.#me.color });
  }

  #tell(message: FromClient): void {
    if (this.#socket?.readyState === WebSocket.OPEN && (this.#welcome || message.t === "hello")) this.#socket.send(JSON.stringify(message));
  }

  /** Writes the document to this computer, a moment after the last change. */
  #keep(): void {
    this.#timers.keep ??= window.setTimeout(() => {
      this.#timers.keep = undefined;
      void saveText(this.#key, this.client, this.doc.missing());
    }, 250);
  }

  // ---- the connection ----

  #connect(): void {
    this.#timers.connect = undefined;
    if (this.#closed) return;
    const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/live`);
    this.#socket = socket;
    this.#heardAt = Date.now();
    socket.onopen = () => this.#tell({ t: "hello", key: this.#key, client: this.client, ...this.#me, version: this.doc.version() });
    socket.onmessage = (event) => {
      this.#heardAt = Date.now();
      this.#hear(JSON.parse(event.data as string) as FromServer);
    };
    socket.onclose = () => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#welcome = false;
      if (this.#closed || this.view.state === "missing") return;
      if (this.view.state === "live") this.#set({ state: "offline", people: [] });
      // Not everybody at the same moment, if a server restarts.
      this.#timers.connect ??= window.setTimeout(() => this.#connect(), this.#pause * (0.5 + Math.random()));
      this.#pause = Math.min(this.#pause * 1.7, 5_000);
    };
  }

  #now = (): void => {
    if (document.hidden || this.#socket || this.#closed || this.view.state === "missing") return;
    clearTimeout(this.#timers.connect);
    this.#connect();
  };

  #check(): void {
    // A connection can be dead without anybody saying so, for example after the laptop was asleep.
    if (this.#socket && Date.now() - this.#heardAt > 14_000) {
      const dead = this.#socket;
      dead.close();
      dead.onclose?.(new CloseEvent("close"));
      return;
    }
    if (Date.now() - this.#cursorSent > 4_500) this.#tellCursor();
    this.#tell({ t: "ping" });
  }

  #hear(message: FromServer): void {
    switch (message.t) {
      case "welcome": {
        this.#welcome = true;
        this.#pause = 300;
        this.#take(message.update);
        const mine = this.doc.missing(message.version);
        this.#outgoing = message.canEdit ? { ins: mine.ins, del: without(mine.del, message.update.del) } : EMPTY;
        const nothing = this.#outgoing.ins.length + this.#outgoing.del.length === 0;
        const known = new Set(message.messages.map((m) => m.id));
        this.#unsent = this.#unsent.filter((m) => !known.has(m.id));
        this.#set({
          state: "live", canEdit: message.canEdit, viewKey: message.viewKey, unsaved: !nothing,
          people: message.people.filter((p) => p.client !== this.client),
          messages: [...message.messages, ...this.view.messages.filter((m) => m.waiting && !known.has(m.id))],
        });
        if (nothing) this.#allSaved();
        this.#flush();
        for (const m of this.#unsent) this.#tell({ t: "say", ...m });
        this.#tellCursor();
        return;
      }
      case "saved":
        this.#saved = Math.max(this.#saved, message.n);
        if (this.#saved === this.#sent && this.#outgoing.ins.length + this.#outgoing.del.length === 0) this.#allSaved();
        return;
      case "update":
        this.#take(message.update);
        return;
      case "person":
        if (message.person.client !== this.client) this.#set({ people: [...this.view.people.filter((p) => p.client !== message.person.client), message.person].sort((a, b) => a.client - b.client) });
        return;
      case "left":
        this.#set({ people: this.view.people.filter((p) => p.client !== message.client) });
        return;
      case "message":
        this.#unsent = this.#unsent.filter((m) => m.id !== message.message.id);
        this.#set({ messages: [...this.view.messages.filter((m) => m.id !== message.message.id), message.message].sort((a, b) => a.at.localeCompare(b.at)) });
        return;
      case "refused":
        if (message.why === "NOT_FOUND") this.#set({ state: "missing" });
        else if (message.why !== "READ_ONLY") this.#set({ problem: message.why });
        return;
      case "pong":
    }
  }

  #take(update: Update): void {
    const changes = this.doc.apply(update);
    if (changes.length === 0) return;
    this.onChange(changes);
    this.#keep();
  }

  #allSaved(): void {
    if (this.view.unsaved) this.#set({ unsaved: false, problem: null });
    const old = this.#old.filter((e) => e.client !== this.client);
    this.#old = [];
    if (old.length > 0) {
      // Their text is in this document now. It is written down first, and only then are the old entries removed.
      void saveText(this.#key, this.client, this.doc.missing()).then(() => clearTexts(this.#key, old));
    }
  }
}

/** The ranges in `mine` that are not covered by `theirs`. */
function without(mine: readonly Deletion[], theirs: readonly Deletion[]): Deletion[] {
  const byClient = new Map<number, Deletion[]>();
  for (const d of theirs) byClient.set(d.i[0], [...(byClient.get(d.i[0]) ?? []), d]);
  const left: Deletion[] = [];
  for (const { i: [client, start], n } of mine) {
    let clock = start;
    const end = start + n;
    for (const d of (byClient.get(client) ?? []).sort((a, b) => a.i[1] - b.i[1])) {
      const [from, to] = [d.i[1], d.i[1] + d.n];
      if (to <= clock) continue;
      if (from >= end) break;
      if (from > clock) left.push({ i: [client, clock], n: from - clock });
      clock = Math.max(clock, to);
    }
    if (clock < end) left.push({ i: [client, clock], n: end - clock });
  }
  return left;
}
