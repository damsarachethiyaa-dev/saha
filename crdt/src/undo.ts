import type { Change, Deletion, Id, Insertion, TextDoc, Update } from "./doc.ts";

type Step =
  | { kind: "typed"; ids: readonly Deletion[] }
  /** `ids` are the characters of `text`, one by one. */
  | { kind: "deleted"; behind: Id | null; text: string; ids: readonly Deletion[] };

const PAUSE = 600;

/** Undoes your own changes only. What others typed in the meantime stays. */
export class UndoStack {
  readonly #doc: TextDoc;
  readonly #undo: Step[][] = [];
  #redo: Step[][] = [];
  #lastAt = -Infinity;
  /**
   * A deleted character can never come back. Undo types it again, so it gets a new id. Older steps still
   * know it by its old id, and find the new one here.
   */
  readonly #retyped = new Map<string, Id>();

  constructor(doc: TextDoc) {
    this.#doc = doc;
  }

  get canUndo(): boolean {
    return this.#undo.length > 0;
  }

  get canRedo(): boolean {
    return this.#redo.length > 0;
  }

  /** Replaces a range as one change that can be undone. */
  edit(from: number, to: number, text: string, now = Date.now()): Update {
    const steps: Step[] = [];
    let del: readonly Deletion[] = [];
    let ins: readonly Insertion[] = [];
    if (to > from) {
      const cut = this.#doc.slice(from, to - from);
      del = this.#doc.delete(from, to - from).del;
      steps.push({ kind: "deleted", ...cut, ids: del });
    }
    if (text) {
      ins = this.#doc.insert(from, text).ins;
      steps.push({ kind: "typed", ids: ranges(ins) });
    }
    // Quick typing is undone together, not letter by letter.
    if (now - this.#lastAt < PAUSE && this.#undo.length > 0) this.#undo.at(-1)!.push(...steps);
    else this.#undo.push(steps);
    this.#lastAt = now;
    this.#redo = [];
    return { ins, del };
  }

  /** The next change starts a new step, even if it comes quickly. */
  separate(): void {
    this.#lastAt = -Infinity;
  }

  undo(): { update: Update; changes: Change[] } | null {
    return this.#reverse(this.#undo, this.#redo);
  }

  redo(): { update: Update; changes: Change[] } | null {
    return this.#reverse(this.#redo, this.#undo);
  }

  #reverse(from: Step[][], to: Step[][]): { update: Update; changes: Change[] } | null {
    const steps = from.pop();
    if (!steps) return null;
    this.#lastAt = -Infinity;
    const ins: Insertion[] = [];
    const del: Deletion[] = [];
    const changes: Change[] = [];
    const reversed: Step[] = [];
    for (const step of steps.toReversed()) {
      if (step.kind === "typed") {
        for (const { ids, text } of this.#doc.visibleParts(this.#current(step.ids))) {
          const { update, changes: made } = this.#doc.deleteIds([ids]);
          del.push(...update.del);
          changes.push(...made);
          reversed.push({ kind: "deleted", behind: [ids.i[0], ids.i[1] + ids.n - 1], text, ids: [ids] });
        }
      } else {
        const typed = this.#doc.insertBehind(step.behind, step.text).ins;
        ins.push(...typed);
        const first = typed[0]!.i;
        const at = this.#doc.indexOf(first)! - 1;
        changes.push({ from: at, to: at, insert: step.text });
        let k = 0;
        for (const id of each(step.ids)) this.#retyped.set(id.join(":"), [first[0], first[1] + k++]);
        reversed.push({ kind: "typed", ids: ranges(typed) });
      }
    }
    to.push(reversed);
    return { update: { ins, del }, changes };
  }

  #current(old: readonly Deletion[]): Deletion[] {
    if (this.#retyped.size === 0) return [...old];
    const now: Deletion[] = [];
    for (let id of each(old)) {
      for (let next = this.#retyped.get(id.join(":")); next; next = this.#retyped.get(id.join(":"))) id = next;
      const last = now.at(-1);
      if (last && last.i[0] === id[0] && last.i[1] + last.n === id[1]) now[now.length - 1] = { i: last.i, n: last.n + 1 };
      else now.push({ i: id, n: 1 });
    }
    return now;
  }
}

function* each(list: readonly Deletion[]): Generator<Id> {
  for (const { i, n } of list) for (let k = 0; k < n; k++) yield [i[0], i[1] + k];
}

const ranges = (ins: readonly Insertion[]): Deletion[] => ins.map((x) => ({ i: x.i, n: x.s!.length }));
