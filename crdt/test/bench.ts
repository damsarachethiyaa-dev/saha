/** Compares speed and size with Yjs on the same made-up writing session. npm run bench */
import * as Y from "yjs";
import { TextDoc, type Update } from "../src/index.ts";
import { random } from "./random.ts";

const EDITS = 100_000;
const r = random(42);
const session: { at: number; n: number; s: string }[] = [];
let length = 0;
let cursor = 0;
for (let k = 0; k < EDITS; k++) {
  if (r.next() < 0.02) cursor = r.below(length + 1);
  if (r.next() < 0.12 && cursor > 0) {
    session.push({ at: --cursor, n: 1, s: "" });
    length--;
  } else {
    session.push({ at: cursor++, n: 0, s: r.pick([..."etaoin shrdlu"]) });
    length++;
  }
}
const time = <T>(name: string, work: () => T): T => {
  const start = performance.now();
  const result = work();
  console.log(`${name.padEnd(44)} ${(performance.now() - start).toFixed(0).padStart(6)} ms`);
  return result;
};
for (const round of ["warm-up", "measured"]) {
  console.log(`\n${round}: ${EDITS.toLocaleString("en")} edits, ${length.toLocaleString("en")} letters at the end`);
  const updates: Update[] = [];
  const doc = new TextDoc(1);
  time("Saha: type everything", () => { for (const e of session) updates.push(e.n ? doc.delete(e.at, e.n) : doc.insert(e.at, e.s)); });
  const y = new Y.Doc();
  const yUpdates: Uint8Array[] = [];
  y.on("update", (u: Uint8Array) => yUpdates.push(u));
  const text = y.getText("t");
  time("Yjs:  type everything", () => { for (const e of session) e.n ? text.delete(e.at, e.n) : text.insert(e.at, e.s); });
  time("Saha: receive every edit", () => { const d = new TextDoc(2); for (const u of updates) d.apply(u); if (d.toString() !== doc.toString()) throw new Error("different"); });
  time("Yjs:  receive every edit", () => { const d = new Y.Doc(); for (const u of yUpdates) Y.applyUpdate(d, u); });
  const all = JSON.stringify(doc.missing());
  const yAll = Y.encodeStateAsUpdate(y);
  time("Saha: open the finished text", () => new TextDoc(3).apply(JSON.parse(all)));
  time("Yjs:  open the finished text", () => Y.applyUpdate(new Y.Doc(), yAll));
  console.log(`size of the finished text: Saha ${(all.length / 1024).toFixed(0)} KB, Yjs ${(yAll.length / 1024).toFixed(0)} KB, plain ${(doc.length / 1024).toFixed(0)} KB`);
  if (doc.toString() !== text.toString()) throw new Error("different");
}
