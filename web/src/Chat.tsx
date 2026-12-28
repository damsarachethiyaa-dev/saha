import { type FormEvent, useEffect, useRef } from "react";
import type { Me } from "./local.ts";
import type { View } from "./live.ts";

const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

export function Chat({ view, me, onSay, onClose }: { view: View; me: Me; onSay: (text: string) => void; onClose: () => void }) {
  const list = useRef<HTMLUListElement>(null);
  const count = view.messages.length;
  useEffect(() => { list.current?.scrollTo({ top: list.current.scrollHeight }); }, [count]);

  const say = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem("text") as HTMLInputElement;
    const text = field.value.trim();
    if (!text) return;
    onSay(text);
    field.value = "";
  };

  return (
    <aside className="chat" aria-label="Chat">
      <div className="head"><h2>Chat</h2><button className="plain" onClick={onClose}>Close</button></div>
      <ul ref={list} aria-live="polite">
        {count === 0 && <li className="empty">No messages yet. Everybody in this document can read what you write here.</li>}
        {view.messages.map((m) => (
          <li key={m.id} style={{ "--hue": m.color } as React.CSSProperties}>
            <p className="who"><strong>{m.name}</strong><span>{m.waiting ? "Waiting for a connection" : clock.format(new Date(m.at))}</span></p>
            <p>{m.text}</p>
          </li>
        ))}
      </ul>
      {view.canEdit ? (
        <form onSubmit={say}>
          <input name="text" aria-label={`Message as ${me.name}`} placeholder="Message" maxLength={2000} autoComplete="off" />
          <button className="main">Send</button>
        </form>
      ) : <p className="empty">With this link you can read the chat, but not write in it.</p>}
    </aside>
  );
}
