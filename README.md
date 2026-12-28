# Saha

Write one document together, at the same time, with live cursors and chat. Nobody's words get lost: not when two people type in the same place, not without internet, and not when a server is killed.

*Saha* (සහ) means "with" in Sinhala. Made by Chethiya Rathnasekara. TypeScript, React, Node.js, WebSockets and PostgreSQL.

![Two people write a packing list, with a live cursor and a chat](docs/img/document.png)

## What it can do

- **Write together.** Everybody sees every letter and every cursor right away.
- **Write offline.** Changes are kept on your computer, also after closing the tab, and merged later.
- **Undo only your own words**, never somebody else's.
- **History.** Every earlier text can be looked at and brought back.
- **Two links:** one for writing and one for reading only.
- **Chat** beside the text, headings and lists in Markdown, dark mode, and phones.

## How it works

```mermaid
flowchart LR
    A[Browser A<br/>own copy of the text] <-->|WebSocket| S1[Server 1]
    B[Browser B<br/>own copy of the text] <-->|WebSocket| S2[Server 2]
    S1 --> P[(PostgreSQL<br/>every change ever made)]
    S2 --> P
    S1 <-.->|"news: something changed"| S2
```

**The merging** (`crdt/`) is written from scratch, without a library. Every letter has an id that never changes. A new letter does not say "I am at position 7", because positions move while others type. It says "I was typed between these two letters". Everybody who has the same letters then builds the same text, in whatever order they arrived. This is called a CRDT, and the ordering rule is YATA, which the well-known library Yjs uses too.

**Nothing is shown before it is stored.** A server first saves a change, then shows it to others and says "Saved". So nobody ever sees a word that can still get lost.

**Any server can be killed.** Browsers connect to another one and both sides work out what the other does not have. Repeats change nothing.

## How it was tested

| What | Result |
|---|---|
| Random editing by up to 5 people, compared with Yjs after every step | 300 sessions of 120 steps, always the same text |
| Random order, repeats and pieces | 200 sessions, always the same text |
| 10 people type while both servers are killed and all database connections are cut | About 2,100 pieces of text, each one there exactly once |
| Two real Chrome windows: writing, offline, reading link, history, phone | Passes |

## Speed

Two servers, PostgreSQL and the test program ran on one laptop (Ryzen 7 260, 16 GB). Everybody typed 6 letters per second for 20 seconds without a break.

| People typing | Letters per second | Saved within, p50 / p99 |
|---|---|---|
| 50 in one document | 300 | 23 ms / 155 ms |
| 100 in one document | 600 | 28 ms / 125 ms |
| 125 in 25 documents | 751 | 17 ms / 51 ms |
| 250 in 50 documents | 1,513 | 19 ms / 69 ms |

With 500 people in 100 documents, all typing without a break, this laptop could not keep up: saving took seconds. Nothing was lost there either.

The merging code against Yjs 13.6, with one person's 100,000 edits (`npm run bench`): typing 77 ms against 465 ms, receiving 63 ms against 314 ms, opening the finished text 22 ms against 21 ms. Yjs is clearly better at size: 469 KB against 1,456 KB, because Saha sends readable JSON. This is one made-up writing session, not a general comparison. Yjs can also do much more than plain text.

## Run it

You need Docker.

```
docker compose up -d --build --wait
```

Open http://localhost:8099 in two windows.

| Command | What it does |
|---|---|
| `npm ci && npm test` | Tests the merging |
| `node --test tests/live.test.ts` | Tests two servers, and kills them. Needs a PostgreSQL in `DATABASE_URL` |
| `node --test tests/ui.test.ts` | Clicks through the running system in Chrome |
| `node tests/load.ts 1 100` | 100 people type in one document |

## Known limits

- Whoever has the writing link can change everything. There are no user accounts.
- Every change is kept for the history, so the database only grows.
- Deleted letters leave a small mark behind in the document, as in every CRDT of this kind.
- The number of new documents per visitor is counted in each server's memory.
- Text only: no pictures, tables or comments.

## Licence

[MIT](LICENSE). You may use, change and share the code, as long as the copyright notice stays with it.
