/**
 * A text that many people can change at the same time, also while they are offline.
 *
 * Every character has an id that never changes: who typed it, and that person's how-many-eth character it
 * is. A new character does not say "I am at position 7", because positions move when others type. It says
 * "I was typed between these two characters". Everybody who has the same characters then builds exactly the
 * same text, no matter in which order the characters arrived.
 *
 * The ordering rule is the one from the YATA paper (Nicolaescu et al., 2016), which Yjs uses too.
 */

/** Who typed the character, and that person's how-many-eth character it is. */
export type Id = readonly [client: number, clock: number];

/** Characters typed in one go. `s` is the text; `n` is used instead when the text is already deleted. */
export interface Insertion {
  readonly i: Id;
  readonly l: Id | null;
  readonly r: Id | null;
  readonly s?: string;
  readonly n?: number;
}

/** `n` characters, starting with this one, are deleted. */
export interface Deletion {
  readonly i: Id;
  readonly n: number;
}

export interface Update {
  readonly ins: readonly Insertion[];
  readonly del: readonly Deletion[];
}

/** For each person, how many of their characters are known. */
export type Version = Record<number, number>;

/** One step for a text editor: replace `from`..`to` with `insert`. Steps are applied one after the other. */
export interface Change {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

/** Characters by one person that stand next to each other and were typed one after the other. */
class Run {
  readonly client: number;
  readonly clock: number;
  length: number;
  /** null: deleted. The run stays, because other characters may say that they stand next to it. */
  text: string | null;
  readonly left: Id | null;
  readonly right: Id | null;
  next: Run | null = null;
  bucket!: Bucket;

  constructor(client: number, clock: number, length: number, text: string | null, left: Id | null, right: Id | null) {
    this.client = client;
    this.clock = clock;
    this.length = length;
    this.text = text;
    this.left = left;
    this.right = right;
  }

  get visible(): number {
    return this.text === null ? 0 : this.length;
  }

  get lastId(): Id {
    return [this.client, this.clock + this.length - 1];
  }
}

/** Runs in text order are kept in buckets that know their length, so finding a position is fast. */
class Bucket {
  readonly runs: Run[] = [];
  visible = 0;
}

const BUCKET_SIZE = 256;

const same = (a: Id | null, b: Id | null) => a === b || (a !== null && b !== null && a[0] === b[0] && a[1] === b[1]);

export class TextDoc {
  readonly client: number;
  /** All runs of one person, in the order they were typed. There are never gaps. */
  readonly #byClient = new Map<number, Run[]>();
  #first: Run | null = null;
  readonly #buckets: Bucket[] = [new Bucket()];
  #waiting: { ins: Insertion[]; del: Deletion[] } = { ins: [], del: [] };

  constructor(client: number) {
    this.client = client;
  }

  get length(): number {
    return this.#buckets.reduce((sum, b) => sum + b.visible, 0);
  }

  toString(): string {
    const parts: string[] = [];
    for (let run = this.#first; run; run = run.next) if (run.text !== null) parts.push(run.text);
    return parts.join("");
  }

  /** True while something arrived that builds on characters we do not have yet. */
  get isWaiting(): boolean {
    return this.#waiting.ins.length > 0 || this.#waiting.del.length > 0;
  }

  // ---- changes made here ----

  insert(index: number, text: string): Update {
    if (index < 0 || index > this.length) throw new RangeError(`no position ${index}`);
    if (text === "") return { ins: [], del: [] };
    const left = this.#runEndingAt(index);
    return this.#insertAfter(left, text);
  }

  delete(index: number, count: number): Update {
    if (index < 0 || count < 0 || index + count > this.length) throw new RangeError(`no range ${index}+${count}`);
    const del: Deletion[] = [];
    let left = this.#runEndingAt(index);
    while (count > 0) {
      let run = left ? left.next : this.#first;
      while (run && run.text === null) run = run.next;
      if (!run) break;
      if (run.length > count) this.#split(run, count);
      count -= run.length;
      pushRange(del, run.client, run.clock, run.length);
      this.#hide(run);
      left = run;
    }
    return { ins: [], del };
  }

  /** Puts text right behind a character, even if that character is deleted. Undo uses this. */
  insertBehind(id: Id | null, text: string): Update {
    return this.#insertAfter(id === null ? null : this.#endingWith(id), text);
  }

  /** Deletes these characters if they are still there. Undo uses this. */
  deleteIds(ranges: readonly Deletion[]): { update: Update; changes: Change[] } {
    const changes: Change[] = [];
    const del: Deletion[] = [];
    for (const range of ranges) this.#deleteKnown(range, changes, del);
    return { update: { ins: [], del }, changes };
  }

  #insertAfter(left: Run | null, text: string): Update {
    const right = left ? left.next : this.#first;
    const insertion: Insertion = {
      i: [this.client, this.#known(this.client)],
      l: left ? left.lastId : null,
      r: right ? [right.client, right.clock] : null,
      s: text,
    };
    this.#integrate(insertion);
    return { ins: [insertion], del: [] };
  }

  // ---- changes made by others ----

  /** Takes in changes in any order, also repeated ones. Returns the steps for a text editor. */
  apply(update: Update): Change[] {
    const changes: Change[] = [];
    let ins = [...this.#waiting.ins, ...update.ins];
    const del = [...this.#waiting.del, ...update.del];
    // Something that arrives now may be what an earlier change was waiting for, so go on while it helps.
    for (let before = -1; ins.length > 0 && ins.length !== before; ) {
      before = ins.length;
      ins = ins.filter((insertion) => !this.#take(insertion, changes));
    }
    const stillDel: Deletion[] = [];
    for (const deletion of del) {
      const known = Math.min(deletion.n, this.#known(deletion.i[0]) - deletion.i[1]);
      if (known > 0) this.#deleteKnown({ i: deletion.i, n: known }, changes);
      const done = Math.max(known, 0);
      if (done < deletion.n) stillDel.push({ i: [deletion.i[0], deletion.i[1] + done], n: deletion.n - done });
    }
    this.#waiting = { ins, del: stillDel };
    return changes;
  }

  /** False if it has to wait for characters that are not here yet. */
  #take(insertion: Insertion, changes: Change[]): boolean {
    const [client, clock] = insertion.i;
    const length = insertion.s?.length ?? insertion.n ?? 0;
    const known = this.#known(client);
    if (clock + length <= known) return true; // a repeat
    if (clock > known || !this.#has(insertion.l) || !this.#has(insertion.r)) return false;
    let rest = insertion;
    if (clock < known) {
      // The first part is a repeat, the rest is new.
      const cut = known - clock;
      rest = { i: [client, known], l: [client, known - 1], r: insertion.r, ...(insertion.s === undefined ? { n: length - cut } : { s: insertion.s.slice(cut) }) };
    }
    const run = this.#integrate(rest);
    if (rest.s !== undefined) {
      const end = this.#indexOf(run) + run.length;
      changes.push({ from: end - rest.s.length, to: end - rest.s.length, insert: rest.s });
    }
    return true;
  }

  /** The heart of it: finds the one place where everybody will put this run. */
  #integrate(insertion: Insertion): Run {
    const [client, clock] = insertion.i;
    let left = insertion.l ? this.#endingWith(insertion.l) : null;
    const right = insertion.r ? this.#startingWith(insertion.r) : null;

    // Others may have typed at the same spot at the same time. Their runs now stand between left and right.
    const seen = new Set<Run>();
    const rivals = new Set<Run>();
    for (let other = left ? left.next : this.#first; other && other !== right; other = other.next) {
      seen.add(other);
      rivals.add(other);
      if (same(insertion.l, other.left)) {
        if (other.client < client) {
          // Typed behind the same character: the lower number goes first.
          left = other;
          rivals.clear();
        } else if (same(insertion.r, other.right)) {
          break;
        }
      } else {
        const root = other.left && this.#containing(other.left);
        if (!root || !seen.has(root)) break;
        if (!rivals.has(root)) {
          // It belongs to a run that goes before ours, so it goes before ours too.
          left = other;
          rivals.clear();
        }
      }
    }

    const length = insertion.s?.length ?? insertion.n ?? 0;
    const runs = this.#runsOf(client);
    // Typing one letter after another makes one long run, not one run per letter.
    if (left && left === runs.at(-1) && left.text !== null && insertion.s !== undefined
        && same(left.lastId, insertion.l) && same(left.right, insertion.r)) {
      left.text += insertion.s;
      left.length += length;
      left.bucket.visible += length;
      return left;
    }
    const run = new Run(client, clock, length, insertion.s ?? null, insertion.l, insertion.r);
    this.#place(run, left);
    runs.push(run);
    return run;
  }

  #deleteKnown(range: Deletion, changes: Change[], record?: Deletion[]): void {
    const [client, start] = range.i;
    const end = start + range.n;
    for (let clock = start; clock < end; ) {
      let run = this.#containing([client, clock]);
      if (run.text === null) {
        clock = run.clock + run.length;
        continue;
      }
      if (run.clock < clock) run = this.#split(run, clock - run.clock);
      if (run.clock + run.length > end) this.#split(run, end - run.clock);
      const from = this.#indexOf(run);
      changes.push({ from, to: from + run.length, insert: "" });
      if (record) pushRange(record, client, run.clock, run.length);
      this.#hide(run);
      clock = run.clock + run.length;
    }
  }

  // ---- sending ----

  version(): Version {
    const version: Version = {};
    for (const [client, runs] of this.#byClient) if (runs.length > 0) version[client] = this.#known(client);
    return version;
  }

  /** Everything that somebody with this version does not have. */
  missing(version: Version = {}): Update {
    const ins: Insertion[] = [];
    const del: Deletion[] = [];
    for (const [client, runs] of this.#byClient) {
      const from = version[client] ?? 0;
      for (const run of runs) {
        // Deletions carry no version, so all of them are sent. They are small, and repeats change nothing.
        if (run.text === null) pushRange(del, client, run.clock, run.length);
        const skip = Math.max(0, from - run.clock);
        if (skip >= run.length) continue;
        ins.push({
          i: [client, run.clock + skip],
          l: skip ? [client, run.clock + skip - 1] : run.left,
          r: run.right,
          ...(run.text === null ? { n: run.length - skip } : { s: run.text.slice(skip) }),
        });
      }
    }
    return { ins, del };
  }

  /** The parts of an update that are new here. null: all of it is known already. */
  onlyNew(update: Update): Update | null {
    const ins: Insertion[] = [];
    const del: Deletion[] = [];
    for (const insertion of update.ins) {
      const [client, clock] = insertion.i;
      const length = insertion.s?.length ?? insertion.n ?? 0;
      const skip = this.#known(client) - clock;
      if (skip >= length) continue;
      if (skip <= 0) ins.push(insertion);
      else ins.push({ i: [client, clock + skip], l: [client, clock + skip - 1], r: insertion.r, ...(insertion.s === undefined ? { n: length - skip } : { s: insertion.s.slice(skip) }) });
    }
    for (const { i: [client, clock], n } of update.del) {
      const known = Math.max(0, Math.min(n, this.#known(client) - clock));
      if (known > 0) for (const { ids } of this.visibleParts([{ i: [client, clock], n: known }])) pushRange(del, ids.i[0], ids.i[1], ids.n);
      if (known < n) pushRange(del, client, clock + known, n - known);
    }
    return ins.length + del.length > 0 ? { ins, del } : null;
  }

  /** False if an update builds on characters that are neither here nor in the update itself. */
  canApply(update: Update): boolean {
    return this.checker()(update);
  }

  /**
   * Checks a line of updates that are not applied yet. Each one may build on those before it that passed.
   * What passed is remembered, so nothing is looked at twice.
   */
  checker(): (update: Update) => boolean {
    const passed = new Map<number, number>();
    return (update) => {
      const known = new Map<number, number>();
      const end = (client: number) => known.get(client) ?? passed.get(client) ?? this.#known(client);
      const has = (id: Id | null) => id === null || id[1] < end(id[0]);
      let left = update.ins;
      for (let before = -1; left.length > 0 && left.length !== before; ) {
        before = left.length;
        left = left.filter(({ i: [client, clock], l, r, s, n }) => {
          if (clock > end(client) || !has(l) || !has(r)) return true;
          known.set(client, Math.max(end(client), clock + (s?.length ?? n ?? 0)));
          return false;
        });
      }
      if (left.length > 0 || !update.del.every(({ i, n }) => i[1] + n <= end(i[0]))) return false;
      for (const [client, clock] of known) passed.set(client, clock);
      return true;
    };
  }

  // ---- places that stay correct while others type ----

  /** The character in front of a position. null: the start of the text. */
  anchorAt(index: number): Id | null {
    const found = this.#find(index);
    return found ? [found.run.client, found.run.clock + found.offset - 1] : null;
  }

  /** Where that character is now. If it was deleted, where it used to be. */
  indexOf(anchor: Id | null): number | null {
    if (anchor === null) return 0;
    if (!this.#has(anchor)) return null;
    const run = this.#containing(anchor);
    return this.#indexOf(run) + (run.text === null ? 0 : anchor[1] - run.clock + 1);
  }

  /** The characters in a range, so that undo can bring them back. */
  slice(index: number, count: number): { behind: Id | null; text: string } {
    let text = "";
    let run = this.#first;
    const found = this.#find(index);
    let offset = 0;
    if (found) {
      run = found.run;
      offset = found.offset;
    }
    for (; run && text.length < count; run = run.next, offset = 0) if (run.text !== null) text += run.text.slice(offset, offset + count - text.length);
    return { behind: this.anchorAt(index), text };
  }

  /** The parts of these characters that are not deleted. Text by others may stand between two parts. */
  visibleParts(ranges: readonly Deletion[]): { ids: Deletion; text: string }[] {
    const parts: { ids: Deletion; text: string }[] = [];
    for (const { i: [client, start], n } of ranges) {
      for (let clock = start; clock < start + n; ) {
        const run = this.#containing([client, clock]);
        const end = Math.min(run.clock + run.length, start + n);
        if (run.text !== null) parts.push({ ids: { i: [client, clock], n: end - clock }, text: run.text.slice(clock - run.clock, end - run.clock) });
        clock = end;
      }
    }
    return parts;
  }

  // ---- finding runs ----

  #runsOf(client: number): Run[] {
    let runs = this.#byClient.get(client);
    if (!runs) this.#byClient.set(client, (runs = []));
    return runs;
  }

  #known(client: number): number {
    const last = this.#byClient.get(client)?.at(-1);
    return last ? last.clock + last.length : 0;
  }

  #has(id: Id | null): boolean {
    return id === null || id[1] < this.#known(id[0]);
  }

  #position(client: number, clock: number): number {
    const runs = this.#byClient.get(client) ?? [];
    let low = 0;
    let high = runs.length - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const run = runs[middle]!;
      if (clock < run.clock) high = middle - 1;
      else if (clock >= run.clock + run.length) low = middle + 1;
      else return middle;
    }
    throw new Error(`no character ${client}:${clock}`);
  }

  #containing(id: Id): Run {
    return this.#byClient.get(id[0])![this.#position(id[0], id[1])]!;
  }

  #endingWith(id: Id): Run {
    const run = this.#containing(id);
    if (id[1] < run.clock + run.length - 1) this.#split(run, id[1] - run.clock + 1);
    return run;
  }

  #startingWith(id: Id): Run {
    const run = this.#containing(id);
    return id[1] > run.clock ? this.#split(run, id[1] - run.clock) : run;
  }

  /** The visible run that contains the character in front of `index`. */
  #find(index: number): { run: Run; offset: number } | null {
    if (index === 0) return null;
    for (const bucket of this.#buckets) {
      if (index > bucket.visible) {
        index -= bucket.visible;
        continue;
      }
      for (const run of bucket.runs) {
        if (index <= run.visible) return { run, offset: index };
        index -= run.visible;
      }
    }
    throw new RangeError("no such position");
  }

  #runEndingAt(index: number): Run | null {
    const found = this.#find(index);
    if (found && found.offset < found.run.length) this.#split(found.run, found.offset);
    return found && found.run;
  }

  #indexOf(run: Run): number {
    let index = 0;
    for (const bucket of this.#buckets) {
      if (bucket === run.bucket) break;
      index += bucket.visible;
    }
    for (const other of run.bucket.runs) {
      if (other === run) break;
      index += other.visible;
    }
    return index;
  }

  // ---- changing runs ----

  #hide(run: Run): void {
    run.bucket.visible -= run.visible;
    run.text = null;
  }

  /** Cuts a run in two and returns the second part. */
  #split(run: Run, at: number): Run {
    const second = new Run(run.client, run.clock + at, run.length - at, run.text === null ? null : run.text.slice(at),
      [run.client, run.clock + at - 1], run.right);
    run.bucket.visible -= second.visible;
    run.length = at;
    if (run.text !== null) run.text = run.text.slice(0, at);
    this.#place(second, run);
    const runs = this.#byClient.get(run.client)!;
    runs.splice(this.#position(run.client, run.clock) + 1, 0, second);
    return second;
  }

  #place(run: Run, left: Run | null): void {
    const bucket = left ? left.bucket : this.#buckets[0]!;
    bucket.runs.splice(left ? bucket.runs.indexOf(left) + 1 : 0, 0, run);
    bucket.visible += run.visible;
    run.bucket = bucket;
    if (left) {
      run.next = left.next;
      left.next = run;
    } else {
      run.next = this.#first;
      this.#first = run;
    }
    if (bucket.runs.length > BUCKET_SIZE) this.#halve(bucket);
  }

  #halve(bucket: Bucket): void {
    const second = new Bucket();
    second.runs.push(...bucket.runs.splice(BUCKET_SIZE >> 1));
    for (const run of second.runs) {
      run.bucket = second;
      second.visible += run.visible;
    }
    bucket.visible -= second.visible;
    this.#buckets.splice(this.#buckets.indexOf(bucket) + 1, 0, second);
  }
}

/** Joins ranges that follow each other. */
function pushRange(ranges: Deletion[], client: number, clock: number, n: number): void {
  const last = ranges.at(-1);
  if (last && last.i[0] === client && last.i[1] + last.n === clock) ranges[ranges.length - 1] = { i: last.i, n: last.n + n };
  else ranges.push({ i: [client, clock], n });
}
