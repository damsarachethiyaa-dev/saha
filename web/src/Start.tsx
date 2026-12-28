import { useState } from "react";
import { Demo } from "./Demo.tsx";
import { forgetRecent, recent } from "./local.ts";

const when = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function Start({ wrongAddress }: { wrongAddress: boolean }) {
  const [problem, setProblem] = useState(wrongAddress ? "There is no document at this address. Check that the link is complete." : "");
  const [busy, setBusy] = useState(false);
  const [list, setList] = useState(recent);

  const create = async () => {
    setBusy(true);
    setProblem("");
    try {
      const answer = await fetch("/api/documents", { method: "POST" });
      if (answer.status === 429) throw new Error("Too many new documents from your network. Wait a minute, then try again.");
      if (!answer.ok) throw new Error("The server could not make a document. Try again in a moment.");
      location.assign(`/d/${((await answer.json()) as { key: string }).key}`);
    } catch (e) {
      setProblem(e instanceof TypeError ? "The server does not answer. Check your connection." : (e as Error).message);
      setBusy(false);
    }
  };

  return (
    <main className="start">
      <p className="brand"><img src="/icon.svg" alt="" width="30" height="30" /> Saha</p>
      <h1>Write it together, at the same time.</h1>
      <Demo />
      <p className="lead">Start a document and send somebody the link. You both type, you see each other's cursor, and nobody's words get lost, not even without internet.</p>
      <button className="main" disabled={busy} onClick={create}>New document</button>
      <p className="problem" role="alert">{problem}</p>
      {list.length > 0 && (
        <section className="recent">
          <h2>Recent on this computer</h2>
          <ul>
            {list.map((r) => (
              <li key={r.key}>
                <a href={`/d/${r.key}`}>{r.title || "Empty document"}</a>
                <span>{when.format(r.at)}</span>
                <button className="plain" aria-label={`Remove ${r.title || "Empty document"} from this list`} onClick={() => { forgetRecent(r.key); setList(recent()); }}>Remove</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
