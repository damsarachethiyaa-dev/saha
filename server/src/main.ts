import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { gzip } from "node:zlib";
import type { Update } from "@saha/crdt";
import { type WebSocket, WebSocketServer } from "ws";
import { type FromServer, type Person, read } from "./protocol.ts";
import { type Member, Room } from "./room.ts";
import { Store } from "./store.ts";

const PORT = Number(process.env.PORT ?? 4600);
const NEW_PER_MINUTE = Number(process.env.NEW_DOCUMENTS_PER_MINUTE ?? 20);
const TRUST_PROXY = process.env.TRUST_PROXY === "true";
const WEB = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const DATABASE = process.env.DATABASE_URL;
if (!DATABASE) throw new Error("DATABASE_URL must be set");

const server = randomUUID();
const store = new Store(DATABASE);
const rooms = new Map<string, Promise<Room>>();
const openRooms = new Map<string, Room>();

function roomOf(id: string): Promise<Room> {
  let room = rooms.get(id);
  if (!room) {
    room = Room.open(id, store, server);
    rooms.set(id, room);
    room.then(async (r) => {
      openRooms.set(id, r);
      // Something may have been saved between reading the document and hearing news about it.
      await r.catchUp();
    }).catch(() => rooms.delete(id));
  }
  return room;
}

const stopListening = store.listen((news) => {
  if (news.from === server) return;
  const room = openRooms.get(String(news.id));
  if (!room) return;
  if (news.t === "changed") room.changedElsewhere(Number(news.last), (news.updates as Update[] | undefined) ?? null);
  else if (news.t === "person") room.movedElsewhere(news.person as Person);
  else if (news.t === "left") room.leftElsewhere(Number(news.client));
  else if (news.t === "message") room.saidElsewhere(String(news.message)).catch(() => undefined);
}, () => {
  for (const room of openRooms.values()) room.catchUp().catch(() => undefined);
});

// Looks for missed changes now and then, and closes documents that nobody has open.
const idleSince = new Map<string, number>();
const housekeeping = setInterval(() => {
  for (const [id, room] of openRooms) {
    room.forgetSilent();
    if (!room.isIdle) {
      idleSince.delete(id);
      room.catchUp().catch(() => undefined);
    } else if (!idleSince.has(id)) {
      idleSince.set(id, Date.now());
    } else if (Date.now() - idleSince.get(id)! > 30_000) {
      idleSince.delete(id);
      openRooms.delete(id);
      rooms.delete(id);
      room.close();
    }
  }
}, 5_000);

// ---- web pages and the small HTTP API ----

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".webmanifest": "application/manifest+json",
};
const SAFE = {
  "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  // The address of a document is its key, so it must not be told to other websites.
  "Referrer-Policy": "no-referrer",
};

const created = new Map<string, number>();
setInterval(() => created.clear(), 60_000).unref();

const http = createServer((request, response) => {
  answer(request, response).catch((e: Error) => {
    console.error("request failed:", e.message);
    if (!response.headersSent) response.writeHead(503, { "Retry-After": "2" });
    response.end();
  });
});

async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const { pathname, searchParams } = new URL(request.url ?? "/", "http://server");
  const json = (status: number, body: unknown) => {
    const text = JSON.stringify(body);
    const headers = { ...SAFE, "Content-Type": "application/json", "Cache-Control": "no-store" };
    if (text.length < 2_000 || !/\bgzip\b/.test(request.headers["accept-encoding"] ?? "")) return void response.writeHead(status, headers).end(text);
    gzip(text, (e, small) => (e ? response.writeHead(status, headers).end(text) : response.writeHead(status, { ...headers, "Content-Encoding": "gzip" }).end(small)));
  };

  if (pathname === "/api/health") return json((await store.isUp()) ? 200 : 503, { server });

  if (pathname === "/api/documents" && request.method === "POST") {
    const visitor = (TRUST_PROXY && String(request.headers["x-forwarded-for"] ?? "").split(",").at(-1)!.trim()) || request.socket.remoteAddress!;
    const count = (created.get(visitor) ?? 0) + 1;
    created.set(visitor, count);
    if (NEW_PER_MINUTE > 0 && count > NEW_PER_MINUTE) return json(429, {});
    return json(201, { key: (await store.create()).editKey });
  }

  const history = /^\/api\/documents\/([\w-]{22})\/history$/.exec(pathname);
  if (history && request.method === "GET") {
    const found = await store.find(history[1]!);
    if (!found) return json(404, {});
    return json(200, await store.history(found.id, Number(searchParams.get("after")) || 0, 5_000));
  }

  if (pathname.startsWith("/api/") || (request.method !== "GET" && request.method !== "HEAD")) return json(404, {});
  await sendFile(pathname, response);
}

async function sendFile(pathname: string, response: ServerResponse): Promise<void> {
  const wanted = normalize(join(WEB, decodeURIComponent(pathname)));
  const exists = wanted.startsWith(normalize(WEB)) && extname(wanted) !== "" && (await stat(wanted).then((s) => s.isFile(), () => false));
  // Every other address is a document, and the page itself knows what to do with it.
  const file = exists ? wanted : join(WEB, "index.html");
  const forever = exists && pathname.startsWith("/assets/");
  response.writeHead(200, { ...SAFE, "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "Cache-Control": forever ? "public, max-age=31536000, immutable" : "no-cache" });
  createReadStream(file).on("error", () => response.destroy()).pipe(response);
}

// ---- live connections ----

// Compressing is done again for every person, so it is only worth it when somebody opens a long document.
// The threshold is ignored without serverNoContextTakeover.
const sockets = new WebSocketServer({ server: http, path: "/live", maxPayload: 8 * 1024 * 1024, perMessageDeflate: { threshold: 32 * 1024, serverNoContextTakeover: true } });

sockets.on("connection", (socket: WebSocket) => {
  let room: Room | null = null;
  let member: Member | null = null;
  let alive = true;
  // Messages are handled one after the other, although some of them wait for the database.
  let line: Promise<void> = Promise.resolve();

  const sendText = (text: string) => {
    if (socket.readyState !== socket.OPEN) return;
    // Somebody whose connection is far too slow is cut off. They reconnect and get what they missed.
    if (socket.bufferedAmount > 16 * 1024 * 1024) return socket.terminate();
    socket.send(text);
  };
  const send = (message: FromServer) => sendText(JSON.stringify(message));
  const refuse = (why: (FromServer & { t: "refused" })["why"]) => {
    send({ t: "refused", why });
    socket.close(1008, why);
  };

  const handle = async (raw: string): Promise<void> => {
    const message = read(raw);
    if (!message) return refuse("BAD_MESSAGE");
    if (message.t === "ping") return send({ t: "pong" });
    if (message.t === "hello") {
      if (member) return refuse("BAD_MESSAGE");
      const found = await store.find(message.key);
      if (!found) return refuse("NOT_FOUND");
      const opened = await roomOf(found.id);
      const messages = await store.messages(found.id);
      if (socket.readyState !== socket.OPEN) return;
      // No waiting from here on, so no change can slip in between the welcome and joining.
      room = opened;
      member = { client: message.client, name: message.name.trim(), color: message.color, cursor: null, canEdit: found.canEdit, send, sendText };
      send({ t: "welcome", canEdit: found.canEdit, viewKey: found.viewKey, version: opened.doc.version(), update: opened.doc.missing(message.version), people: opened.people(), messages });
      opened.join(member);
      return;
    }
    if (!member || !room) return refuse("BAD_MESSAGE");
    if (message.t === "cursor") {
      Object.assign(member, { cursor: message.cursor, name: message.name.trim(), color: message.color });
      room.moved(member);
    } else if (!member.canEdit) {
      send({ t: "refused", why: "READ_ONLY" });
    } else if (message.t === "edit") {
      room.edit(member, message.n, message.update);
    } else {
      await room.say(member, message.id, message.text);
    }
  };

  socket.on("message", (data) => {
    line = line.then(() => handle(String(data))).catch((e: Error) => {
      console.warn("connection closed after an error:", e.message);
      socket.close(1011);
    });
  });
  socket.on("pong", () => { alive = true; });
  const heartbeat = setInterval(() => {
    if (!alive) return socket.terminate();
    alive = false;
    socket.ping();
  }, 20_000);
  socket.on("error", () => undefined);
  socket.on("close", () => {
    clearInterval(heartbeat);
    if (member && room) room.leave(member);
  });
});

for (let wait = 500; ; wait = Math.min(wait * 2, 5_000)) {
  try {
    await store.prepare();
    break;
  } catch (e) {
    console.warn("waiting for the database:", (e as Error).message);
    await new Promise((done) => setTimeout(done, wait));
  }
}
http.listen(PORT, () => console.log(`Saha server ${server.slice(0, 8)} on port ${PORT}`));

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    clearInterval(housekeeping);
    stopListening();
    for (const socket of sockets.clients) socket.close(1012, "the server restarts");
    http.close();
    setTimeout(() => void store.close().finally(() => process.exit(0)), 500);
  });
}
