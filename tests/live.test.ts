// Runs two real servers on one PostgreSQL. DATABASE_URL=... node --test tests/live.test.ts
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { after, before, test } from "node:test";
import pg from "pg";
import { newDocument, Person, sleep, until } from "./person.ts";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://postgres:dev@127.0.0.1:5434/postgres";
const PORTS = [4611, 4612];
const SERVERS = PORTS.map((p) => `http://127.0.0.1:${p}`);
const [ONE, TWO] = SERVERS as [string, string];
const running = new Map<number, ChildProcess>();
const db = new pg.Pool({ connectionString: DATABASE_URL });
db.on("error", () => undefined);

function startServer(port: number): void {
  const child = spawn(process.execPath, ["server/src/main.ts"], {
    env: { ...process.env, DATABASE_URL, PORT: String(port), NEW_DOCUMENTS_PER_MINUTE: "0" }, stdio: ["ignore", "ignore", "inherit"],
  });
  running.set(port, child);
}
const healthy = (server: string) => until(`${server} answers`, () => fetch(`${server}/api/health`).then((a) => a.ok, () => false));

before(async () => {
  PORTS.forEach(startServer);
  await Promise.all(SERVERS.map(healthy));
});
after(async () => {
  for (const child of running.values()) child.kill("SIGKILL");
  await db.end();
});

async function sameText(people: Person[]): Promise<string> {
  await until("everybody is saved", () => people.every((p) => p.isSaved && !p.doc.isWaiting));
  await until("everybody has the same text", () => new Set(people.map((p) => p.doc.toString())).size === 1);
  return people[0]!.doc.toString();
}
const ready = (...people: Person[]) => until("connected", () => people.every((p) => p.online));

test("two people on two different servers write in one document", async () => {
  const key = await newDocument(ONE);
  const [a, b] = [new Person("A", [ONE], key), new Person("B", [TWO], key)];
  await ready(a, b);
  a.insert(0, "Hello");
  await until("B reads it", () => b.doc.toString() === "Hello");
  b.insert(5, " world");
  a.insert(0, "> ");
  assert.equal(await sameText([a, b]), "> Hello world");
  a.goOffline();
  b.goOffline();
});

test("what was written offline is merged later", async () => {
  const key = await newDocument(ONE);
  const [a, b] = [new Person("A", [ONE], key), new Person("B", [TWO], key)];
  await ready(a, b);
  a.insert(0, "one two three");
  await sameText([a, b]);
  a.goOffline();
  await until("A is away", () => !a.online);
  a.insert(3, " and a half");
  a.delete(0, 3);
  b.delete(4, 3);
  b.insert(b.doc.length, " four");
  await until("B is saved", () => b.isSaved);
  a.goOnline();
  assert.equal(await sameText([a, b]), " and a half  three four");
  a.goOffline();
  b.goOffline();
});

test("the reading link can watch, but not change or chat", async () => {
  const key = await newDocument(ONE);
  const writer = new Person("W", [ONE], key);
  await ready(writer);
  const reader = new Person("R", [TWO], writer.viewKey);
  await ready(reader);
  assert.equal(reader.canEdit, false);
  writer.insert(0, "public");
  await until("the reader sees it", () => reader.doc.toString() === "public");
  reader.insert(0, "hacked ");
  reader.say("hello");
  await until("both are refused", () => reader.refused.length === 2);
  assert.deepEqual(reader.refused, ["READ_ONLY", "READ_ONLY"]);
  await sleep(200);
  assert.equal(writer.doc.toString(), "public");
  assert.equal(writer.messages.length, 0);
  assert.notEqual(reader.viewKey, key);
  writer.goOffline();
  reader.goOffline();
});

test("chat reaches everybody once, in both directions", async () => {
  const key = await newDocument(ONE);
  const [a, b] = [new Person("A", [ONE], key), new Person("B", [TWO], key)];
  await ready(a, b);
  const id = crypto.randomUUID();
  a.say("hi", id);
  a.say("hi", id);
  b.say("hello");
  await until("both have both", () => a.messages.length === 2 && b.messages.length === 2);
  const late = new Person("C", [ONE], key);
  await ready(late);
  assert.deepEqual(late.messages.map((m) => m.text).sort(), ["hello", "hi"]);
  for (const p of [a, b, late]) p.goOffline();
});

test("cursors and names travel between servers, and leave with their person", async () => {
  const key = await newDocument(ONE);
  const [a, b] = [new Person("A", [ONE], key), new Person("B", [TWO], key)];
  await ready(a, b);
  a.insert(0, "abc");
  a.tell({ t: "cursor", cursor: { anchor: [a.client, 0], head: [a.client, 2] }, name: "Nana", color: 212 });
  await until("B sees the cursor", () => b.people.some((p) => p.client === a.client && p.name === "Nana" && p.cursor?.head?.[1] === 2));
  a.goOffline();
  await until("A is gone for B", () => !b.people.some((p) => p.client === a.client));
  b.goOffline();
});

test("nonsense is refused and hurts nobody", async () => {
  const key = await newDocument(ONE);
  const good = new Person("G", [ONE], key);
  await ready(good);
  good.insert(0, "fine");
  const bad = [
    "not json", "[]", '{"t":"edit"}', '{"t":"edit","n":1,"update":{"ins":[{"i":[1,-1],"l":null,"r":null,"s":"x"}],"del":[]}}',
    '{"t":"edit","n":1,"update":{"ins":[{"i":["a",0],"l":null,"r":null,"s":"x"}],"del":[]}}', '{"t":"say","id":"x","text":"y"}',
  ];
  for (const text of bad) {
    const p = new Person("X", [ONE], key);
    await ready(p);
    p.raw(text);
    await until(`refused: ${text}`, () => p.refused.includes("BAD_MESSAGE"));
    p.goOffline();
  }
  // Builds on letters that do not exist.
  const liar = new Person("L", [ONE], key);
  await ready(liar);
  liar.tell({ t: "edit", n: 99, update: { ins: [{ i: [liar.client, 0], l: [123, 45], r: null, s: "ghost" }], del: [] } });
  await until("the ghost is refused", () => liar.refused.includes("BAD_MESSAGE"));
  const nobody = new Person("N", [ONE], "x".repeat(22));
  await until("no such document", () => nobody.refused.includes("NOT_FOUND"));
  liar.goOffline();
  nobody.goOffline();
  assert.equal(await sameText([good]), "fine");
  good.goOffline();
});

test("history plays back to the same text, and repeats are not stored twice", async () => {
  const key = await newDocument(ONE);
  const a = new Person("A", [ONE, TWO], key);
  await ready(a);
  for (let k = 0; k < 30; k++) a.insert(Math.floor(Math.random() * (a.doc.length + 1)), `w${k} `);
  a.delete(3, 10);
  const text = await sameText([a]);
  const read = async () => (await (await fetch(`${TWO}/api/documents/${key}/history`)).json()) as { author: string; update: Parameters<Person["doc"]["apply"]>[0] }[];
  const steps = await read();
  const { TextDoc } = await import("@saha/crdt");
  const again = new TextDoc(0);
  for (const s of steps) again.apply(s.update);
  assert.equal(again.toString(), text);
  assert.ok(steps.every((s) => s.author === "A"));
  a.goOffline();
  await until("away", () => !a.online);
  a.goOnline();
  await sameText([a]);
  assert.equal((await read()).length, steps.length);
  a.goOffline();
});

test("servers and database connections die while ten people type: no letter is lost", { timeout: 90_000 }, async () => {
  const key = await newDocument(ONE);
  const people = Array.from({ length: 10 }, (_, k) => new Person(`P${k}`, SERVERS, key, k));
  await ready(...people);
  const typed = new Map<Person, string[]>(people.map((p) => [p, []]));
  let stop = false;
  const typing = people.map(async (p, k) => {
    for (let n = 0; !stop; n++) {
      // Marks that can be found again: every one must be there exactly once at the end.
      const mark = `<${k}.${n}>`;
      p.insert(Math.random() < 0.5 ? p.doc.length : 0, mark);
      typed.get(p)!.push(mark);
      await sleep(15 + Math.random() * 25);
    }
  });
  await sleep(1_200);
  for (const port of PORTS) {
    running.get(port)!.kill("SIGKILL");
    await sleep(1_200);
    startServer(port);
    await healthy(`http://127.0.0.1:${port}`);
    await sleep(600);
  }
  await db.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database()").catch(() => undefined);
  await sleep(1_500);
  for (const port of PORTS) assert.equal(running.get(port)!.exitCode, null, `the server on ${port} stopped by itself`);
  stop = true;
  await Promise.all(typing);
  const text = await sameText(people);
  let marks = 0;
  for (const list of typed.values()) {
    for (const mark of list) {
      assert.equal(text.split(mark).length, 2, `${mark} must be there exactly once`);
      marks++;
    }
  }
  assert.equal(text.length, [...typed.values()].flat().join("").length, "and nothing else");
  const reconnects = people.reduce((sum, p) => sum + p.reconnects, 0);
  assert.ok(reconnects >= 10);
  console.log(`# ${marks} pieces of text by 10 people, ${reconnects} reconnects, 0 lost`);
  for (const p of people) p.goOffline();
});
