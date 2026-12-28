import { useRef, useState } from "react";
import type { View } from "./live.ts";
import { useOutside } from "./useOutside.ts";

export function Share({ documentKey, view }: { documentKey: string; view: View }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState("");
  const box = useRef<HTMLDivElement>(null);
  useOutside(box, () => setOpen(false));

  const link = (key: string) => `${location.origin}/d/${key}`;
  const copy = async (key: string) => {
    await navigator.clipboard.writeText(link(key));
    setCopied(key);
  };
  const row = (key: string, title: string, text: string) => (
    <div className="link">
      <p><strong>{title}</strong>{text}</p>
      <input readOnly aria-label={title} value={link(key)} onFocus={(e) => e.target.select()} />
      <button className="main" onClick={() => copy(key)}>{copied === key ? "Copied" : "Copy link"}</button>
    </div>
  );

  return (
    <div className="share" ref={box}>
      <button className="main" aria-expanded={open} onClick={() => { setOpen(!open); setCopied(""); }}>Share</button>
      {open && (
        <div className="box" role="dialog" aria-label="Share this document">
          {view.canEdit && row(documentKey, "Can write", "Everybody with this link can change the text.")}
          {view.viewKey ? row(view.viewKey, "Can read", "Everybody with this link can watch, but not change anything.")
            : <p>The link for reading appears when you are connected.</p>}
        </div>
      )}
    </div>
  );
}
