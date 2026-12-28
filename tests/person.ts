import { randomUUID } from "node:crypto";
import { TextDoc, type Update } from "@saha/crdt";
import { WebSocket } from "ws";
import type { FromClient, FromServer, Message, Person as Shown } from "../server/src/protocol.ts";

export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const giveUp = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > giveUp) throw new Error(`gave up waiting: ${what}`);
    await sleep(20);
  }
}

export async function newDocument(server: string): Promise<string> {
  const answer = await fetch(`${server}/api/documents`, { method: "POST" });
  if (answer.status !== 201) throw new Error(`no document: ${answer.status}`);
  return ((await answer.json()) as { key: string }).key;
}

/** Behaves like a browser tab: reconnects by itself, to any server, and sends what the server does not have. */
export class Person {
  readonly client = 1 + Math.floor(Math.random() * 2 ** 40);
  readonly doc = new TextDoc(this.client);
  readonly name: string;
  readonly refused: string[] = [];
  people: Shown[] = [];
  messages: Message[] = [];
  canEdit = false;
  viewKey = "";
  online = false;
  waits: number[] = [];
  reconnects = 0;
  readonly #servers: string[];
  readonly #key: string;
  #socket: WebSocket | null = null;
  #sent = 0;
  #saved = 0;
  #sentAt = new Map<number, number>();
  #next: number;
  #closed = false;

  constructor(name: string, servers: string[], key: string, first = 0) {
    this.name = name;
    this.#servers = servers;
    this.#key = key;
    this.#next = first;
    this.#connect();
  }

  get isSaved(): boolean {
    return this.online && this.#saved === this.#sent;
  }

  insert(at: number, text: string): void {
    this.#send(this.doc.insert(at, text));
  }

  delete(at: number, n: number): void {
    this.#send(this.doc.delete(at, n));
  }

  say(text: string, id = randomUUID()): void {
    this.tell({ t: "say", id, text });
  }

  tell(message: FromClient): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
  }

  raw(text: string): void {
    this.#socket?.send(text);
  }

  goOffline(): void {
    this.#closed = true;
    this.#socket?.terminate();
  }

  goOnline(): void {
    this.#closed = false;
    this.#connect();
  }

  #send(update: Update): void {
    if (!this.online) return; // sent after the next welcome
    this.#sentAt.set(++this.#sent, performance.now());
    this.tell({ t: "edit", n: this.#sent, update });
  }

  #connect(): void {
    const server = this.#servers[this.#next++ % this.#servers.length]!;
    const socket = new WebSocket(`${server.replace("http", "ws")}/live`);
    this.#socket = socket;
    socket.on("open", () => this.tell({ t: "hello", key: this.#key, client: this.client, name: this.name, color: 14, version: this.doc.version() }));
    socket.on("message", (data) => this.#hear(JSON.parse(String(data)) as FromServer));
    socket.on("error", () => undefined);
    socket.on("close", () => {
      if (this.#socket !== socket) return;
      this.online = false;
      if (!this.#closed) setTimeout(() => { this.reconnects++; this.#connect(); }, 100 + Math.random() * 200);
    });
  }

  #hear(m: FromServer): void {
    if (m.t === "welcome") {
      this.doc.apply(m.update);
      Object.assign(this, { canEdit: m.canEdit, viewKey: m.viewKey, people: m.people, messages: m.messages, online: true });
      this.#sentAt.clear();
      this.#saved = this.#sent;
      if (m.canEdit) this.#send(this.doc.missing(m.version));
    } else if (m.t === "saved") {
      for (const [n, at] of this.#sentAt) {
        if (n > m.n) break;
        this.waits.push(performance.now() - at);
        this.#sentAt.delete(n);
      }
      this.#saved = Math.max(this.#saved, m.n);
    } else if (m.t === "update") this.doc.apply(m.update);
    else if (m.t === "person") this.people = [...this.people.filter((p) => p.client !== m.person.client), m.person];
    else if (m.t === "left") this.people = this.people.filter((p) => p.client !== m.client);
    else if (m.t === "message") this.messages = [...this.messages.filter((x) => x.id !== m.message.id), m.message];
    else if (m.t === "refused") this.refused.push(m.why);
  }
}
