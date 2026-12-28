import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Chat } from "./Chat.tsx";
import { createEditor } from "./editor.ts";
import { History } from "./History.tsx";
import { Live, type View } from "./live.ts";
import { me as whoAmI, rememberMe, rememberRecent } from "./local.ts";
import { People } from "./People.tsx";
import { Share } from "./Share.tsx";

const titleOf = (text: string) => (text.split("\n").find((line) => line.trim()) ?? "").replace(/^[#>*\-\s]+/, "").slice(0, 80);

export function DocumentPage({ documentKey }: { documentKey: string }) {
  const [me, setMe] = useState(whoAmI);
  const [live] = useState(() => new Live(documentKey, me));
  const view = useSyncExternalStore(live.subscribe, live.snapshot);
  const [title, setTitle] = useState("");
  const [chat, setChat] = useState(() => innerWidth > 1100);
  const [history, setHistory] = useState(false);
  const [read, setRead] = useState(0);
  const place = useRef<HTMLDivElement>(null);
  const ready = view.state === "live" || view.state === "offline";

  useEffect(() => () => live.close(), [live]);

  useEffect(() => {
    if (!ready || !place.current) return;
    const editor = createEditor(place.current, live, (text) => setTitle(titleOf(text)));
    if (live.view.canEdit && innerWidth > 1100) editor.focus();
    return () => editor.destroy();
  }, [ready, live]);

  useEffect(() => {
    document.title = title ? `${title} · Saha` : "Saha";
    if (ready) rememberRecent(documentKey, title);
  }, [title, ready, documentKey]);

  const said = view.messages.length;
  useEffect(() => { if (chat) setRead(said); }, [chat, said]);

  // Text that is only here would be lost if this computer could not store it.
  useEffect(() => {
    if (!view.unsaved || view.state !== "live") return;
    const ask = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener("beforeunload", ask);
    return () => removeEventListener("beforeunload", ask);
  }, [view.unsaved, view.state]);

  if (view.state === "missing") {
    return (
      <main className="start">
        <h1>This document does not exist.</h1>
        <p className="lead">Check that the link is complete, or ask the person who sent it.</p>
        <a className="main" href="/">Go to the start</a>
      </main>
    );
  }

  const unread = Math.max(0, said - read);
  return (
    <div className="page" data-chat={chat || undefined}>
      <header>
        <a className="brand" href="/" aria-label="Saha, start page"><img src="/icon.svg" alt="" width="30" height="30" /></a>
        <div className="about">
          <h1>{title || "Untitled"}</h1>
          <Status view={view} />
        </div>
        <People me={me} people={view.people} onChange={(next) => { setMe(next); rememberMe(next); live.rename(next); }} />
        <nav>
          <button className="plain" onClick={() => setHistory(true)} disabled={view.state !== "live"}>History</button>
          <button className="plain" aria-expanded={chat} onClick={() => setChat(!chat)}>
            Chat{unread > 0 && !chat && <span className="count" aria-label={`${unread} new`}>{unread}</span>}
          </button>
          <Share documentKey={documentKey} view={view} />
        </nav>
      </header>
      {view.problem && (
        <p className="alert" role="alert">
          {view.problem === "TOO_LONG" ? "This document is full. Your last change is only on this computer. Make the text shorter to save it."
            : "The server could not take your last change. Copy your text, then reload the page."}
        </p>
      )}
      <main>
        {!ready && <p className="opening">Opening the document</p>}
        <div className="paper" ref={place} hidden={history} />
        {history && <History documentKey={documentKey} live={live} onClose={() => setHistory(false)} />}
      </main>
      {chat && <Chat view={view} me={me} onSay={(text) => live.say(text)} onClose={() => setChat(false)} />}
    </div>
  );
}

function Status({ view }: { view: View }) {
  const [text, kind] =
    view.state === "opening" ? ["Connecting", ""]
      : view.state === "offline" ? [view.unsaved ? "Offline. Your changes are kept on this computer." : "Offline. You can keep writing.", "away"]
        : !view.canEdit ? ["You can read this document", ""]
          : view.unsaved ? ["Saving", ""] : ["Saved", ""];
  return <p className="status" data-kind={kind} role="status">{text}</p>;
}
