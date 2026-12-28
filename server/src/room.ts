import { TextDoc, type Update } from "@saha/crdt";
import { type Cursor, type FromServer, LIMITS, type Person } from "./protocol.ts";
import type { Store } from "./store.ts";

export interface Member {
  client: number;
  name: string;
  color: number;
  cursor: Cursor | null;
  canEdit: boolean;
  send(message: FromServer): void;
}

interface Waiting {
  member: Member;
  n: number;
  update: Update;
}

const FORGET_AFTER = 15_000;
const SNAPSHOT_EVERY = 500;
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

  /** Everything that arrives while one write runs goes into the next one. That keeps many typists cheap. */
  async #write(): Promise<void> {
    this.#writing = true;
    let pause = 100;
    while (this.#waiting.length > 0 && !this.#closed) {
      const batch = this.#waiting;
      this.#waiting = [];
      try {
        await this.#save(batch);
        pause = 100;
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
    if (!batch.every((w) => this.doc.canApply(w.update))) await this.catchUp();
    const fresh: { author: string; update: Update }[] = [];
    const accepted: Waiting[] = [];
    let length = this.doc.length;
    // Changes in one batch may build on each other, so they are tried on a list that grows.
    const known: Update = { ins: [], del: [] };
    const all = known as { ins: Update["ins"][number][]; del: Update["del"][number][] };
    for (const w of batch) {
      const added = w.update.ins.reduce((sum, x) => sum + (x.s?.length ?? 0), 0);
      const together = { ins: [...all.ins, ...w.update.ins], del: [...all.del, ...w.update.del] };
      if (added > LIMITS.textAtOnce || length + added > LIMITS.documentLength) {
        w.member.send({ t: "refused", why: "TOO_LONG" });
      } else if (!this.doc.canApply(together)) {
        w.member.send({ t: "refused", why: "BAD_MESSAGE" });
      } else {
        const update = this.doc.onlyNew(w.update);
        if (update) {
          fresh.push({ author: w.member.name, update });
          all.ins.push(...update.ins);
          all.del.push(...update.del);
          length += added;
        }
        accepted.push(w);
      }
    }
    if (fresh.length > 0) {
      const last = await this.#store.append(this.id, fresh, this.#server);
      if (last - fresh.length === this.#seq) {
        this.#seq = last;
        for (const { update } of fresh) this.#show(update);
      } else {
        // Another server saved something in between. Read it all in the right order.
        await this.catchUp();
      }
    }
    for (const w of accepted) w.member.send({ t: "saved", n: w.n });
    if (this.#seq - this.#snapshotSeq >= SNAPSHOT_EVERY) this.#takeSnapshot();
  }

  #show(update: Update): void {
    const fresh = this.doc.onlyNew(update);
    if (!fresh) return;
    this.doc.apply(fresh);
    // Also to the person who typed it. For them nothing in it is new, so nothing happens.
    this.#toAll({ t: "update", update: fresh });
  }

  /** Reads what other servers saved. Two calls at once become one read, and one more after it. */
  catchUp(): Promise<void> {
    if (this.#reading) {
      this.#readAgain = true;
      return this.#reading;
    }
    this.#reading = (async () => {
      try {
        do {
          this.#readAgain = false;
          for (const { seq, update } of await this.#store.since(this.id, this.#seq)) {
            if (seq <= this.#seq) continue;
            this.#seq = seq;
            this.#show(update);
          }
        } while (this.#readAgain);
      } finally {
        this.#reading = null;
      }
    })();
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
    for (const member of this.members) if (member !== except) member.send(message);
  }

  #tell(news: object): void {
    this.#store.tell({ ...news, from: this.#server, id: this.id }).catch(() => undefined);
  }
}

const toPerson = ({ client, name, color, cursor }: Member): Person => ({ client, name, color, cursor });
