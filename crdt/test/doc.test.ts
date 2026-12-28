import assert from "node:assert/strict";
import { test } from "node:test";
import * as Y from "yjs";
import { type Change, TextDoc, type Update } from "../src/index.ts";
import { random } from "./random.ts";

const play = (text: string, changes: readonly Change[]) =>
  changes.reduce((t, c) => t.slice(0, c.from) + c.insert + t.slice(c.to), text);

test("typing and deleting", () => {
  const doc = new TextDoc(1);
  doc.insert(0, "Hello world");
  doc.insert(5, ",");
  doc.delete(0, 1);
  doc.insert(0, "J");
  assert.equal(doc.toString(), "Jello, world");
  assert.equal(doc.length, 12);
  assert.throws(() => doc.insert(13, "x"), RangeError);
  assert.throws(() => doc.delete(10, 3), RangeError);
});

test("two people type at the same place: both texts stay whole", () => {
  const [a, b] = [new TextDoc(1), new TextDoc(2)];
  b.apply(a.insert(0, "[]"));
  const fromA = [..."apple"].map((c, i) => a.insert(1 + i, c));
  const fromB = [..."berry"].map((c, i) => b.insert(1 + i, c));
  for (const u of fromB) a.apply(u);
  for (const u of fromA) b.apply(u);
  assert.equal(a.toString(), b.toString());
  assert.equal(a.toString(), "[appleberry]");
});

test("one deletes a sentence while the other types in it: the new words stay", () => {
  const [a, b] = [new TextDoc(1), new TextDoc(2)];
  b.apply(a.insert(0, "The old sentence."));
  const gone = a.delete(0, 17);
  const typed = b.insert(8, "good ");
  a.apply(typed);
  b.apply(gone);
  assert.equal(a.toString(), "good ");
  assert.equal(b.toString(), "good ");
});

test("a change that arrives too early waits for the one it builds on", () => {
  const [a, b] = [new TextDoc(1), new TextDoc(2)];
  const first = a.insert(0, "abc");
  const second = a.insert(1, "X");
  const third = a.delete(1, 1);
  assert.deepEqual(b.apply(third), []);
  assert.deepEqual(b.apply(second), []);
  assert.equal(b.isWaiting, true);
  b.apply(first);
  assert.equal(b.isWaiting, false);
  assert.equal(b.toString(), "abc");
});

test("everybody ends with the same text as Yjs, after every single exchange", () => {
  for (let seed = 1; seed <= 300; seed++) {
    const r = random(seed);
    const people = Array.from({ length: 2 + r.below(4) }, () => {
      const id = 1 + r.below(1_000_000);
      const y = new Y.Doc();
      y.clientID = id;
      // A list of letters and not Y.Text, because Y.Text first skips deleted letters when it inserts.
      return { doc: new TextDoc(id), y, text: y.getArray<string>("t") };
    });
    for (let step = 0; step < 120; step++) {
      const p = r.pick(people);
      const action = r.next();
      if (action < 0.5) {
        const at = r.below(p.doc.length + 1);
        const word = r.word();
        p.doc.insert(at, word);
        p.text.insert(at, word.split(""));
      } else if (action < 0.7 && p.doc.length > 0) {
        const at = r.below(p.doc.length);
        const n = Math.min(1 + r.below(8), p.doc.length - at);
        p.doc.delete(at, n);
        p.text.delete(at, n);
      } else {
        const from = r.pick(people);
        const shown = play(p.doc.toString(), p.doc.apply(from.doc.missing(p.doc.version())));
        assert.equal(shown, p.doc.toString(), `seed ${seed}: the steps for the editor`);
        Y.applyUpdate(p.y, Y.encodeStateAsUpdate(from.y, Y.encodeStateVector(p.y)));
      }
      assert.equal(p.doc.toString(), p.text.toArray().join(""), `seed ${seed}, step ${step}`);
      assert.equal(p.doc.length, p.doc.toString().length);
    }
  }
});

test("any order of arrival, with repeats and in pieces, gives the same text", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = random(seed * 7919);
    const people = [11, 22, 33].map((id) => new TextDoc(id));
    const log: Update[] = [];
    for (let step = 0; step < 90; step++) {
      const p = r.pick(people);
      if (r.next() < 0.7) log.push(p.insert(r.below(p.length + 1), r.word()));
      else if (p.length > 0) {
        const at = r.below(p.length);
        log.push(p.delete(at, Math.min(1 + r.below(10), p.length - at)));
      }
      if (r.next() < 0.3) p.apply(r.pick(people).missing(p.version()));
    }
    const arrivals = [1, 2, 3].map((n) => {
      const doc = new TextDoc(900 + n);
      let shown = "";
      for (const u of r.shuffle([...log, ...r.shuffle(log).slice(0, 30)])) shown = play(shown, doc.apply(JSON.parse(JSON.stringify(u))));
      assert.equal(doc.isWaiting, false, `seed ${seed}`);
      assert.equal(shown, doc.toString(), `seed ${seed}: the steps for the editor`);
      return doc.toString();
    });
    for (const p of people) for (const q of people) p.apply(q.missing(p.version()));
    for (const p of people) p.apply(people[0]!.missing(p.version()));
    assert.equal(new Set([...arrivals, people[0]!.toString()]).size, 1, `seed ${seed}`);
  }
});

test("a new copy made from a finished one can go on", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const r = random(seed * 31);
    const a = new TextDoc(5);
    for (let k = 0; k < 80; k++) {
      if (r.next() < 0.7 || a.length === 0) a.insert(r.below(a.length + 1), r.word());
      else a.delete(r.below(a.length), 1);
    }
    const b = new TextDoc(6);
    b.apply(a.missing());
    assert.equal(b.toString(), a.toString());
    const at = r.below(a.length + 1);
    const [x, y] = [a.insert(at, "one"), b.insert(at, "two")];
    a.apply(y);
    b.apply(x);
    assert.equal(a.toString(), b.toString());
  }
});

test("a cursor stays at its letter while others type", () => {
  const [a, b] = [new TextDoc(1), new TextDoc(2)];
  b.apply(a.insert(0, "one two three"));
  const cursor = a.anchorAt(7);
  a.apply(b.insert(0, "zero "));
  assert.equal(a.indexOf(cursor), 12);
  a.apply(b.delete(9, 4));
  assert.equal(a.toString(), "zero one three");
  assert.equal(a.indexOf(cursor), 9);
  assert.equal(a.indexOf([99, 0]), null);
  assert.equal(a.indexOf(null), 0);
});

test("only what is new is kept, and what cannot be applied is noticed", () => {
  for (let seed = 1; seed <= 150; seed++) {
    const r = random(seed * 6151);
    const [a, b] = [new TextDoc(1), new TextDoc(2)];
    for (let k = 0; k < 40; k++) {
      const p = r.pick([a, b]);
      if (r.next() < 0.7 || p.length === 0) p.insert(r.below(p.length + 1), r.word());
      else p.delete(r.below(p.length), 1);
      if (r.next() < 0.2) a.apply(b.missing(a.version()));
      if (r.next() < 0.2) b.apply(a.missing(b.version()));
    }
    const all = a.missing();
    assert.equal(b.canApply(all), true);
    const fresh = b.onlyNew(all);
    const copy = new TextDoc(3);
    copy.apply(b.missing());
    if (fresh) copy.apply(fresh);
    b.apply(all);
    assert.equal(copy.toString(), b.toString(), `seed ${seed}`);
    assert.equal(b.onlyNew(all), null, `seed ${seed}`);
  }
  const check = new TextDoc(1).checker();
  assert.equal(check({ ins: [{ i: [7, 0], l: null, r: null, s: "ab" }], del: [] }), true);
  assert.equal(check({ ins: [{ i: [7, 3], l: [7, 2], r: null, s: "gap" }], del: [] }), false);
  assert.equal(check({ ins: [{ i: [7, 2], l: [7, 1], r: null, s: "c" }], del: [{ i: [7, 0], n: 3 }] }), true);
  const doc = new TextDoc(1);
  assert.equal(doc.canApply({ ins: [{ i: [9, 0], l: [8, 3], r: null, s: "x" }], del: [] }), false);
  assert.equal(doc.canApply({ ins: [{ i: [9, 5], l: null, r: null, s: "x" }], del: [] }), false);
  assert.equal(doc.canApply({ ins: [], del: [{ i: [9, 0], n: 1 }] }), false);
});
