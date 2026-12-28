import { type Deletion, type Insertion, TextDoc, type Update } from "@saha/crdt";
import { type Cursor, type FromServer, LIMITS, type Person } from "./protocol.ts";
import type { Store } from "./store.ts";

export interface Member {
  client: number;
  name: string;
  color: number;
  cursor: Cursor | null;
  canEdit: boolean;
  send(message: FromServer): void;
  /** For a message that goes to many people: it is turned into text only once. */
  sendText(text: string): void;
}

interface Waiting {
  member: Member;
  n: number;
  update: Update;
}

const FORGET_AFTER = 15_000;
const SNAPSHOT_EVERY = 500;
const SAVE_EVERY = 25;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** One open document on this server. */
export class Room {
  readonly id: string;
  readonly members = new Set<Member>();
  /** Only holds what is safely stored. Nobody is ever shown a change that could still get lost. */
  readonly doc = new TextDoc(0);
  readonly #store: Store;
  readonly #server: string;
  /** People connected to other servers. */
  readonly #elsewhere = new Map<number, { person: Person; seenAt: number }>();
  #seq = 0;
  #snapshotSeq = 0;
  #waiting: Waiting[] = [];
  #writing = false;
  #reading: Promise<void> | null = null;
  #readAgain = false;
  #catchingUp = false;
  #closed = false;

  private constructor(id: string, store: Store, server: string) {
    this.id = id;
    this.#store = store;
    this.#server = server;
  }

  static async open(id: string, store: Store, server: string): Promise<Room> {
    const room = new Room(id, store, server);
    const { snapshot, seq, later } = await store.load(id);
    if (snapshot) room.doc.apply(snapshot);
    for (const saved of later) room.doc.apply(saved.update);
    room.#snapshotSeq = seq;
    room.#seq = later.at(-1)?.seq ?? seq;
    return room;
  }

  // ---- changes ----

  edit(member: Member, n: number, update: Update): void {
    this.#waiting.push({ member, n, update });
    if (!this.#writing) void this.#write();
  }

  /**
   * The first change is saved at once. Everything that arrives in the 25 ms after that goes into the next
   * write, and to everybody in one message. Without this, 50 typists keep a server fully busy.
   */
  async #write(): Promise<void> {
    this.#writing = true;
    let pause = 100;
    while (this.#waiting.length > 0 && !this.#closed) {
      const batch = this.#waiting;
      this.#waiting = [];
      const next = Date.now() + SAVE_EVERY;
      try {
        await this.#save(batch);
        pause = 100;
        await sleep(Math.max(0, next - Date.now()));
      } catch (e) {
        // The database is away. Nobody was told "saved", so nothing is lost: try the same changes again.
        console.warn(`could not save, trying again: ${(e as Error).message}`);
        this.#waiting = [...batch, ...this.#waiting];
        await sleep(pause);
        pause = Math.min(pause * 2, 5_000);
      }
    }
    this.#writing = false;
  }

  async #save(batch: Waiting[]): Promise<void> {
    // Somebody who came from another server may build on changes that this server has not heard of yet.
    const first = this.doc.checker();
    if (!batch.every((w) => first(w.update))) {
      await this.#reading;
      await this.#readNew();
    }
    const fresh: { author: string; update: Update }[] = [];
    const accepted: Waiting[] = [];
    let length = this.doc.length;
    const canApply = this.doc.checker();
    for (const w of batch) {
      const added = w.update.ins.reduce((sum, x) => sum + (x.s?.length ?? 0), 0);
      if (added > LIMITS.textAtOnce || length + added > LIMITS.documentLength) {
        w.member.send({ t: "refused", why: "TOO_LONG" });
      } else if (!canApply(w.update)) {
        w.member.send({ t: "refused", why: "BAD_MESSAGE" });
      } else {
        const update = this.doc.onlyNew(w.update);
        if (update) {
          fresh.push({ author: w.member.name, update });
          length += added;
        }
        accepted.push(w);
      }
    }
    if (fresh.length > 0) {
      const last = await this.#store.append(this.id, fresh, this.#server);
      if (last - fresh.length === this.#seq) {
        this.#seq = last;
        const writers = new Set(accepted.map((w) => w.member));
        this.#show(fresh.map((f) => f.update), writers.size === 1 ? accepted[0]!.member : undefined);
      } else {
        // Another server saved something in between. Read on until our own change, and not until nothing is
        // new: while people type there is always something new, and nobody would ever hear "saved".
        while (this.#seq < last) await this.#readNew();
      }
    }
    // "Saved up to here", so the last number of each person is enough.
    const upTo = new Map(accepted.map((w) => [w.member, w.n]));
    for (const [member, n] of upTo) member.send({ t: "saved", n });
    if (this.#seq - this.#snapshotSeq >= SNAPSHOT_EVERY) this.#takeSnapshot();
  }

  #show(updates: Update[], writer?: Member): void {
    const all: { ins: Insertion[]; del: Deletion[] } = { ins: [], del: [] };
    for (const update of updates) {
      const fresh = this.doc.onlyNew(update);
      if (!fresh) continue;
      this.doc.apply(fresh);
      for (const x of fresh.ins) all.ins.push(x);
      for (const x of fresh.del) all.del.push(x);
    }
    // One message for everything that was saved together. If several people wrote it, they all get it too.
    // Their own part is not new to them, so nothing happens with it.
    if (all.ins.length + all.del.length > 0) this.#toAll({ t: "update", update: all }, writer);
  }

  /** Another server saved something, and sent it along if it was small. */
  changedElsewhere(last: number, updates: Update[] | null): void {
    if (last <= this.#seq) return;
    if (updates && last - updates.length === this.#seq) {
      this.#seq = last;
      this.#show(updates);
    } else {
      this.catchUp().catch(() => undefined);
    }
  }

  /** Called when something may have been missed. Many calls at once become one or two reads. */
  async catchUp(): Promise<void> {
    this.#readAgain = true;
    if (this.#catchingUp) return;
    this.#catchingUp = true;
    try {
      while (this.#readAgain) {
        this.#readAgain = false;
        await this.#readNew();
      }
    } finally {
      this.#catchingUp = false;
    }
  }

  /** One read of what is new. Only one runs at a time, so changes are always shown in their order. */
  #readNew(): Promise<void> {
    this.#reading ??= (async () => {
      const later = (await this.#store.since(this.id, this.#seq)).filter((saved) => saved.seq > this.#seq);
      if (later.length === 0) return;
      this.#seq = later.at(-1)!.seq;
      this.#show(later.map((saved) => saved.update));
    })().finally(() => { this.#reading = null; });
    return this.#reading;
  }

  #takeSnapshot(): void {
    const seq = this.#seq;
    this.#snapshotSeq = seq;
    this.#store.saveSnapshot(this.id, seq, this.doc.missing()).catch((e: Error) => console.warn("no snapshot:", e.message));
  }

  // ---- people ----

  people(): Person[] {
    return [...[...this.members].map(toPerson), ...[...this.#elsewhere.values()].map((x) => x.person)];
  }

  join(member: Member): void {
    this.members.add(member);
    this.moved(member);
  }

  moved(member: Member): void {
    const person = toPerson(member);
    this.#toAll({ t: "person", person }, member);
    this.#tell({ t: "person", person });
  }

  leave(member: Member): void {
    if (!this.members.delete(member)) return;
    this.#toAll({ t: "left", client: member.client });
    this.#tell({ t: "left", client: member.client });
  }

  movedElsewhere(person: Person): void {
    this.#elsewhere.set(person.client, { person, seenAt: Date.now() });
    this.#toAll({ t: "person", person });
  }

  leftElsewhere(client: number): void {
    if (this.#elsewhere.delete(client)) this.#toAll({ t: "left", client });
  }

  /** A server that crashed cannot say goodbye for its people. */
  forgetSilent(): void {
    for (const [client, { seenAt }] of this.#elsewhere) if (Date.now() - seenAt > FORGET_AFTER) this.leftElsewhere(client);
  }

  // ---- chat ----

  async say(member: Member, id: string, text: string): Promise<void> {
    const message = await this.#store.say(this.id, { id, name: member.name, color: member.color, text: text.trim() });
    this.#toAll({ t: "message", message });
    this.#tell({ t: "message", message: id });
  }

  async saidElsewhere(id: string): Promise<void> {
    const message = await this.#store.message(id);
    if (message) this.#toAll({ t: "message", message });
  }

  // ----

  get isIdle(): boolean {
    return this.members.size === 0 && !this.#writing;
  }

  close(): void {
    this.#closed = true;
    if (this.#seq - this.#snapshotSeq >= 50) this.#takeSnapshot();
  }

  #toAll(message: FromServer, except?: Member): void {
    const text = JSON.stringify(message);
    for (const member of this.members) if (member !== except) member.sendText(text);
  }

  #tell(news: object): void {
    this.#store.tell({ ...news, from: this.#server, id: this.id });
  }
}

const toPerson = ({ client, name, color, cursor }: Member): Person => ({ client, name, color, cursor });
