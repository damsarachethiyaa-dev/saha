import { randomBytes } from "node:crypto";
import type { Update } from "@saha/crdt";
import pg from "pg";
import type { Message } from "./protocol.ts";

export interface Found {
  id: string;
  viewKey: string;
  canEdit: boolean;
}

export interface Saved {
  seq: number;
  update: Update;
}

export interface Change {
  author: string;
  update: Update;
}

interface Append {
  id: string;
  changes: Change[];
  from: string;
  done: (last: number) => void;
  failed: (e: unknown) => void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS documents (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  edit_key     text NOT NULL UNIQUE,
  view_key     text NOT NULL UNIQUE,
  last_seq     bigint NOT NULL DEFAULT 0,
  -- Everything up to snapshot_seq in one piece, so that opening a long document is fast.
  snapshot     text,
  snapshot_seq bigint NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now()
);
-- Every change ever made. History is played back from here, so nothing is deleted.
CREATE TABLE IF NOT EXISTS updates (
  document_id uuid NOT NULL REFERENCES documents,
  seq         bigint NOT NULL,
  author      text NOT NULL,
  body        text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, seq)
);
CREATE TABLE IF NOT EXISTS messages (
  id          uuid PRIMARY KEY,
  document_id uuid NOT NULL REFERENCES documents,
  name        text NOT NULL,
  color       int NOT NULL,
  body        text NOT NULL,
  at          timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS messages_by_document ON messages (document_id, at);
`;

const CHANNEL = "saha";
/** PostgreSQL allows 8000 bytes. */
const NEWS_LIMIT = 7_800;

export class Store {
  readonly #pool: pg.Pool;
  readonly #url: string;
  #appends: Append[] = [];
  #appending = false;
  #news: string[] = [];
  #telling = false;

  constructor(url: string) {
    this.#url = url;
    this.#pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 5_000 });
    // Without this, one lost connection would stop the whole server.
    this.#pool.on("error", (e) => console.warn("database connection lost:", e.message));
  }

  async prepare(): Promise<void> {
    const client = await this.#pool.connect();
    try {
      // Two servers that start together must not create the tables at the same time.
      await client.query("SELECT pg_advisory_lock(42)");
      await client.query(SCHEMA);
      await client.query("SELECT pg_advisory_unlock(42)");
    } finally {
      client.release();
    }
  }

  async isUp(): Promise<boolean> {
    return this.#pool.query("SELECT 1").then(() => true, () => false);
  }

  async create(): Promise<{ editKey: string }> {
    const key = () => randomBytes(16).toString("base64url");
    const editKey = key();
    await this.#pool.query("INSERT INTO documents (edit_key, view_key) VALUES ($1, $2)", [editKey, key()]);
    return { editKey };
  }

  async find(key: string): Promise<Found | null> {
    const { rows } = await this.#pool.query("SELECT id, edit_key, view_key FROM documents WHERE edit_key = $1 OR view_key = $1", [key]);
    const row = rows[0];
    return row ? { id: row.id, viewKey: row.view_key, canEdit: row.edit_key === key } : null;
  }

  async load(id: string): Promise<{ snapshot: Update | null; seq: number; later: Saved[] }> {
    const { rows } = await this.#pool.query("SELECT snapshot, snapshot_seq FROM documents WHERE id = $1", [id]);
    const seq = Number(rows[0].snapshot_seq);
    return { snapshot: rows[0].snapshot && JSON.parse(rows[0].snapshot), seq, later: await this.since(id, seq) };
  }

  async since(id: string, seq: number): Promise<Saved[]> {
    const { rows } = await this.#pool.query({ name: "since", text: "SELECT seq, body FROM updates WHERE document_id = $1 AND seq > $2 ORDER BY seq", values: [id, seq] });
    return rows.map((r) => ({ seq: Number(r.seq), update: JSON.parse(r.body) }));
  }

  /** Saves changes to one document and returns the number of the last one. */
  append(id: string, changes: Change[], from: string): Promise<number> {
    return new Promise<number>((done, failed) => {
      this.#appends.push({ id, changes, from, done, failed });
      if (!this.#appending) void this.#appendAll();
    });
  }

  /**
   * One save at a time, and everything that is waiting, for all documents, goes along with the next one.
   * Each save waits for the disk once, no matter how many documents are in it.
   */
  async #appendAll(): Promise<void> {
    this.#appending = true;
    while (this.#appends.length > 0) {
      const all = this.#appends;
      this.#appends = [];
      try {
        const last = await this.#save(all);
        for (const a of all) {
          const seq = last.get(a.id)!;
          a.done(seq);
          // Not in the same transaction: PostgreSQL finishes transactions with news one after the other. If
          // this server dies right here, the others notice the change a few seconds later by themselves.
          const news = { t: "changed", from: a.from, id: a.id, last: seq };
          const whole = { ...news, updates: a.changes.map((c) => c.update) };
          this.tell(Buffer.byteLength(JSON.stringify(whole)) < NEWS_LIMIT ? whole : news);
        }
      } catch (e) {
        for (const a of all) a.failed(e);
      }
    }
    this.#appending = false;
  }

  /**
   * One statement, so all of it happens or nothing. The rows of the documents stay locked until the end, so
   * numbers are given out without gaps and in the order in which they become visible. Locking them in the
   * order of their ids keeps two servers from blocking each other. A room never has two saves waiting.
   */
  async #save(all: Append[]): Promise<Map<string, number>> {
    const lines = all.flatMap((a) => a.changes.map((c, k) => ({ id: a.id, k: k + 1, author: c.author, body: JSON.stringify(c.update) })));
    const { rows } = await this.#pool.query({
      name: "append",
      text: `
        WITH input AS (
          SELECT * FROM unnest($1::uuid[], $2::int[]) AS t (id, n)
        ), locked AS MATERIALIZED (
          SELECT d.id FROM documents d JOIN input USING (id) ORDER BY d.id FOR UPDATE OF d
        ), document AS (
          UPDATE documents d SET last_seq = d.last_seq + input.n
          FROM input JOIN locked USING (id) WHERE d.id = input.id
          RETURNING d.id, d.last_seq, input.n
        ), saved AS (
          INSERT INTO updates (document_id, seq, author, body)
          SELECT document.id, last_seq - n + k, author, body
          FROM document JOIN unnest($3::uuid[], $4::int[], $5::text[], $6::text[]) AS line (id, k, author, body) USING (id)
        )
        SELECT id, last_seq FROM document`,
      values: [all.map((a) => a.id), all.map((a) => a.changes.length), lines.map((l) => l.id), lines.map((l) => l.k), lines.map((l) => l.author), lines.map((l) => l.body)],
    });
    return new Map(rows.map((r) => [r.id as string, Number(r.last_seq)]));
  }

  async saveSnapshot(id: string, seq: number, all: Update): Promise<void> {
    await this.#pool.query("UPDATE documents SET snapshot = $3, snapshot_seq = $2 WHERE id = $1 AND snapshot_seq < $2", [id, seq, JSON.stringify(all)]);
  }

  async history(id: string, after: number, limit: number): Promise<{ seq: number; at: string; author: string; update: Update }[]> {
    const { rows } = await this.#pool.query(
      "SELECT seq, at, author, body FROM updates WHERE document_id = $1 AND seq > $2 ORDER BY seq LIMIT $3", [id, after, limit]);
    return rows.map((r) => ({ seq: Number(r.seq), at: r.at.toISOString(), author: r.author, update: JSON.parse(r.body) }));
  }

  async messages(id: string): Promise<Message[]> {
    const { rows } = await this.#pool.query(
      "SELECT * FROM (SELECT id, name, color, body, at FROM messages WHERE document_id = $1 ORDER BY at DESC LIMIT 200) m ORDER BY at", [id]);
    return rows.map(toMessage);
  }

  async message(messageId: string): Promise<Message | null> {
    const { rows } = await this.#pool.query("SELECT id, name, color, body, at FROM messages WHERE id = $1", [messageId]);
    return rows[0] ? toMessage(rows[0]) : null;
  }

  /** The id comes from the browser, so a message that is sent again is saved once. */
  async say(id: string, message: Omit<Message, "at">): Promise<Message> {
    await this.#pool.query(
      "INSERT INTO messages (id, document_id, name, color, body) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING",
      [message.id, id, message.name, message.color, message.text]);
    return (await this.message(message.id))!;
  }

  /** News for the other servers. It may get lost, so nothing may depend on it alone. */
  tell(news: object): void {
    this.#news.push(JSON.stringify(news));
    if (!this.#telling) void this.#tellAll();
  }

  /** One trip at a time, so the news stays in order, and everything new goes along with the next one. */
  async #tellAll(): Promise<void> {
    this.#telling = true;
    while (this.#news.length > 0) {
      const all = this.#news;
      this.#news = [];
      await this.#pool.query({ name: "tell", text: `SELECT pg_notify('${CHANNEL}', news) FROM unnest($1::text[]) AS news`, values: [all] }).catch(() => undefined);
    }
    this.#telling = false;
  }

  /** Hears what other servers tell. Calls `again` after a lost connection, because news may have been missed. */
  listen(hear: (news: Record<string, unknown>) => void, again: () => void): () => void {
    let stopped = false;
    let current: pg.Client | null = null;
    const connect = async (first: boolean): Promise<void> => {
      if (stopped) return;
      const client = new pg.Client({ connectionString: this.#url, connectionTimeoutMillis: 5_000, keepAlive: true });
      let lost = false;
      const retry = () => {
        if (lost) return;
        lost = true;
        client.end().catch(() => undefined);
        setTimeout(() => void connect(false), 500);
      };
      client.on("error", retry);
      client.on("end", retry);
      client.on("notification", (n) => n.payload && hear(JSON.parse(n.payload)));
      try {
        await client.connect();
        await client.query(`LISTEN ${CHANNEL}`);
        current = client;
        if (!first) again();
      } catch {
        retry();
      }
    };
    void connect(true);
    return () => {
      stopped = true;
      void current?.end().catch(() => undefined);
    };
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }
}

const toMessage = (r: { id: string; name: string; color: number; body: string; at: Date }): Message =>
  ({ id: r.id, name: r.name, color: r.color, text: r.body, at: r.at.toISOString() });
