// Many people type at once: node tests/load.ts <documents> <people in each> [seconds]
// The people are spread over several processes. One process is too slow to play hundreds of browsers.
import { fork } from "node:child_process";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { newDocument, Person, sleep, until } from "./person.ts";

const BASE = process.env.BASE ?? "http://localhost:8099";
const LETTERS_PER_SECOND = 6; // about 70 words a minute, everybody without a break
const PROCESSES = 8;
const share = (list: number[], part: number) => Math.round(list.sort((a, b) => a - b)[Math.floor(list.length * part)] ?? 0);

if (process.send) {
  process.once("message", async ({ keys, seconds }: { keys: string[]; seconds: number }) => {
    const people = keys.map((key, n) => new Person(`P${process.pid}-${n}`, [BASE], key));
    await until("connected", () => people.every((p) => p.online), 60_000);
    process.send!("ready");
    await new Promise((go) => process.once("message", go));
    const delay = monitorEventLoopDelay({ resolution: 5 });
    delay.enable();
    await Promise.all(people.map(async (p) => {
      await sleep(Math.random() * 1000);
      const end = Date.now() + seconds * 1000;
      for (let n = 0; Date.now() < end; n++) {
        p.insert(Math.floor(Math.random() * (p.doc.length + 1)), "abcdefghij klmnop"[n % 17]!);
        await sleep(1000 / LETTERS_PER_SECOND);
      }
    }));
    delay.disable();
    await until("saved", () => people.every((p) => p.isSaved), 60_000);
    process.send!("saved");
    await new Promise((go) => process.once("message", go));
    await sleep(1_500); // the last letters of the others arrive
    process.send!({ waits: people.flatMap((p) => p.waits), texts: people.map((p, n) => [keys[n], p.doc.toString()]), late: delay.percentile(99) / 1e6, reconnects: people.reduce((s, p) => s + p.reconnects, 0) });
    setTimeout(() => process.exit(0), 200);
  });
} else {
  const [documents = 1, each = 50, seconds = 12] = process.argv.slice(2).map(Number);
  const keys = await Promise.all(Array.from({ length: documents }, () => newDocument(BASE)));
  const seats = keys.flatMap((key) => Array.from({ length: each }, () => key));
  type Report = { waits: number[]; texts: [string, string][]; late: number; reconnects: number };
  const reports: Report[] = [];
  const children = Array.from({ length: PROCESSES }, (_, k) => {
    const child = fork(fileURLToPath(import.meta.url));
    child.send({ keys: seats.filter((_, n) => n % PROCESSES === k), seconds });
    return child;
  });
  const all = (what: unknown) => Promise.all(children.map((c) => new Promise<void>((done, failed) => {
    c.once("message", (m) => { if (what === "report") reports.push(m as Report); done(); });
    c.once("exit", (code) => code && failed(new Error("one test process failed")));
  })));
  for (const what of ["ready", "saved", "report"]) {
    const answers = all(what);
    if (what !== "ready") for (const c of children) c.send("go");
    await answers;
  }
  const waits = reports.flatMap((r) => r.waits);
  const texts = new Map<string, Set<string>>();
  for (const [key, text] of reports.flatMap((r) => r.texts)) texts.set(key, (texts.get(key) ?? new Set()).add(text));
  console.log(JSON.stringify({
    documents, peopleInEach: each, seconds, lettersTyped: waits.length, lettersPerSecond: Math.round(waits.length / seconds),
    savedWithinMs: { p50: share(waits, 0.5), p95: share(waits, 0.95), p99: share(waits, 0.99) },
    sameTextForEverybody: [...texts.values()].every((t) => t.size === 1), reconnects: reports.reduce((s, r) => s + r.reconnects, 0),
    testProgramLateMs: Math.round(Math.max(...reports.map((r) => r.late))),
  }));
  process.exit(0);
}
