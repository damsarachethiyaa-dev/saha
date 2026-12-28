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

export class Store {
  readonly #pool: pg.Pool;
  readonly #url: string;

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
    const { rows } = await this.#pool.query("SELECT seq, body FROM updates WHERE document_id = $1 AND seq > $2 ORDER BY seq", [id, seq]);
    return rows.map((r) => ({ seq: Number(r.seq), update: JSON.parse(r.body) }));
  }

  /**
   * Saves changes and tells the other servers, all in one transaction. The row of the document stays locked
   * until the end, so numbers are given out without gaps and in the order in which they become visible.
   */
  async append(id: string, changes: { author: string; update: Update }[], from: string): Promise<number> {
    const client = await this.#pool.connect();
    let broken: Error | undefined;
    // The pool only watches connections that nobody uses. If this one dies between two queries and nobody
    // listens, Node.js stops the whole server.
    const died = (e: Error) => { broken = e; };
    client.on("error", died);
    try {
      await client.query("BEGIN");
      const { rows } = await client.query("UPDATE documents SET last_seq = last_seq + $2 WHERE id = $1 RETURNING last_seq", [id, changes.length]);
      const last = Number(rows[0].last_seq);
      await client.query(
        `INSERT INTO updates (document_id, seq, author, body)
         SELECT $1, $2::bigint + n, author, body FROM unnest($3::text[], $4::text[]) WITH ORDINALITY AS t (author, body, n)`,
        [id, last - changes.length, changes.map((c) => c.author), changes.map((c) => JSON.stringify(c.update))]);
      await client.query("SELECT pg_notify($1, $2)", [CHANNEL, JSON.stringify({ t: "changed", from, id })]);
      await client.query("COMMIT");
      return last;
    } catch (e) {
      broken = e as Error;
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.off("error", died);
      client.release(broken);
    }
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

  /** News for the other servers. Not stored, so only for things that may get lost, such as cursors. */
  async tell(news: object): Promise<void> {
    await this.#pool.query("SELECT pg_notify($1, $2)", [CHANNEL, JSON.stringify(news)]);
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
