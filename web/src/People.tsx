import { useRef, useState } from "react";
import type { Me } from "./local.ts";
import type { Person } from "./live.ts";
import { useOutside } from "./useOutside.ts";

const COLORS = [14, 45, 95, 145, 180, 212, 280, 330];
const NAMES = ["red", "yellow", "green", "dark green", "turquoise", "blue", "violet", "pink"];
const hue = (color: number) => ({ "--hue": color }) as React.CSSProperties;
const initial = (name: string) => [...name.trim()][0]?.toUpperCase() ?? "?";

export function People({ me, people, onChange }: { me: Me; people: readonly Person[]; onChange: (me: Me) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useOutside(box, () => setOpen(false));
  const shown = people.slice(0, 4);

  return (
    <div className="people" ref={box}>
      <ul aria-label={`${people.length} other people are here`}>
        {shown.map((p) => <li key={p.client} className="face" style={hue(p.color)} title={p.name}><span aria-hidden="true">{initial(p.name)}</span><span className="hidden">{p.name}</span></li>)}
        {people.length > shown.length && <li className="face more">+{people.length - shown.length}</li>}
      </ul>
      <button className="face me" style={hue(me.color)} aria-expanded={open} aria-label={`You are ${me.name}. Change your name or colour.`} onClick={() => setOpen(!open)}>
        {initial(me.name)}
      </button>
      {open && (
        <form className="box" onSubmit={(e) => { e.preventDefault(); setOpen(false); }}>
          <label>Your name
            <input autoFocus maxLength={40} defaultValue={me.name} onChange={(e) => e.target.value.trim() && onChange({ ...me, name: e.target.value })} />
          </label>
          <fieldset>
            <legend>Your colour</legend>
            {COLORS.map((color, i) => (
              <label key={color} className="dot" style={hue(color)}>
                <input type="radio" name="color" aria-label={NAMES[i]} checked={me.color === color} onChange={() => onChange({ ...me, color })} />
              </label>
            ))}
          </fieldset>
          <button className="main">Done</button>
        </form>
      )}
    </div>
  );
}
