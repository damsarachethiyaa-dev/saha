import assert from "node:assert/strict";
import { test } from "node:test";
import { type Change, TextDoc, UndoStack } from "../src/index.ts";
import { random } from "./random.ts";

const play = (text: string, changes: readonly Change[]) =>
  changes.reduce((t, c) => t.slice(0, c.from) + c.insert + t.slice(c.to), text);

test("undo and redo typing, deleting and replacing", () => {
  const doc = new TextDoc(1);
  const mine = new UndoStack(doc);
  mine.edit(0, 0, "Hello world", 0);
  mine.edit(6, 11, "Nana", 5_000);
  assert.equal(doc.toString(), "Hello Nana");
  mine.undo();
  assert.equal(doc.toString(), "Hello world");
  mine.undo();
  assert.equal(doc.toString(), "");
  mine.redo();
  mine.redo();
  assert.equal(doc.toString(), "Hello Nana");
  assert.equal(mine.redo(), null);
});

test("quick typing is undone together", () => {
  const doc = new TextDoc(1);
  const mine = new UndoStack(doc);
  [..."quick"].forEach((c, i) => mine.edit(i, i, c, i * 100));
  mine.edit(5, 5, " later", 9_000);
  mine.undo();
  assert.equal(doc.toString(), "quick");
  mine.undo();
  assert.equal(doc.toString(), "");
  mine.edit(0, 0, "one", 20_000);
  mine.separate();
  mine.edit(3, 3, " two", 20_001);
  mine.undo();
  assert.equal(doc.toString(), "one");
});

test("undo never touches what others typed", () => {
  const [a, b] = [new TextDoc(1), new TextDoc(2)];
  const mine = new UndoStack(a);
  b.apply(mine.edit(0, 0, "my words", 0));
  a.apply(b.insert(2, " OTHER"));
  const undone = mine.undo()!;
  b.apply(undone.update);
  assert.equal(a.toString(), " OTHER");
  assert.equal(b.toString(), " OTHER");
});

test("random undo and redo: the editor and everybody else always agree", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = random(seed * 104729);
    const people = [1, 2].map((id) => {
      const doc = new TextDoc(id);
      return { doc, undo: new UndoStack(doc), shown: "" };
    });
    let now = 0;
    for (let step = 0; step < 100; step++) {
      const p = r.pick(people);
      const q = people.find((x) => x !== p)!;
      const action = r.next();
      now += r.below(1_500);
      let update;
      if (action < 0.6) {
        const from = r.below(p.doc.length + 1);
        const to = Math.min(p.doc.length, from + (r.next() < 0.4 ? r.below(6) : 0));
        const word = to > from && r.next() < 0.5 ? "" : r.word();
        update = p.undo.edit(from, to, word, now);
        p.shown = p.shown.slice(0, from) + word + p.shown.slice(to);
      } else {
        const done = action < 0.85 ? p.undo.undo() : p.undo.redo();
        if (!done) continue;
        p.shown = play(p.shown, done.changes);
        update = done.update;
      }
      q.shown = play(q.shown, q.doc.apply(update));
      for (const x of people) assert.equal(x.shown, x.doc.toString(), `seed ${seed}, step ${step}`);
      assert.equal(p.doc.toString(), q.doc.toString(), `seed ${seed}, step ${step}`);
    }
  }
});

test("undoing everything gives an empty text, and redoing everything brings it all back", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = random(seed * 15485863);
    const doc = new TextDoc(1);
    const mine = new UndoStack(doc);
    let now = 0;
    for (let step = 0; step < 60; step++) {
      now += r.below(1_500);
      const from = r.below(doc.length + 1);
      const to = Math.min(doc.length, from + r.below(5));
      mine.edit(from, to, r.next() < 0.3 ? "" : r.word(), now);
      if (r.next() < 0.2 && mine.undo()) mine.redo();
    }
    const final = doc.toString();
    for (let round = 0; round < 2; round++) {
      while (mine.undo());
      assert.equal(doc.toString(), "", `seed ${seed}`);
      while (mine.redo());
      assert.equal(doc.toString(), final, `seed ${seed}`);
    }
  }
});
