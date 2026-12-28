import { TextDoc } from "@saha/crdt";
import { useEffect, useState } from "react";

const START = "Tea at four?";
const FIRST = { name: "Nimali", color: 14, at: 11, text: ", at my place" };
const SECOND = { name: "Kasun", color: 212, at: 0, text: "Yes! " };

/** Two people type in one sentence. This is the real merging code, running here with two copies. */
export function Demo() {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const [shown, setShown] = useState(() => (still ? play(99) : play(0)));

  useEffect(() => {
    if (still) return;
    let step = 0;
    const timer = setInterval(() => {
      step = step > 48 ? 0 : step + 1;
      setShown(play(step));
    }, 190);
    return () => clearInterval(timer);
  }, [still]);

  const [left, right] = shown.cursors;
  return (
    <p className="demo" aria-label="Example: two people change one sentence at the same time.">
      <span aria-hidden="true">
        {shown.text.slice(0, left!.at)}
        <Caret {...left!} />
        {shown.text.slice(left!.at, right!.at)}
        <Caret {...right!} />
        {shown.text.slice(right!.at)}
      </span>
    </p>
  );
}

function Caret({ name, color }: { name: string; color: number }) {
  return <span className="caret open" style={{ "--hue": color } as React.CSSProperties}>{"\u2060"}<span>{name}</span></span>;
}

function play(step: number) {
  const [a, b] = [new TextDoc(1), new TextDoc(2)];
  b.apply(a.insert(0, START));
  const typed = (person: typeof FIRST, from: number) => person.text.slice(0, Math.max(0, step - from));
  const one = a.insert(FIRST.at, typed(FIRST, 6));
  const two = b.insert(SECOND.at, typed(SECOND, 9));
  const cursors = [{ ...SECOND, id: b.anchorAt(SECOND.at + typed(SECOND, 9).length) }, { ...FIRST, id: a.anchorAt(FIRST.at + typed(FIRST, 6).length) }];
  a.apply(two);
  b.apply(one);
  return { text: a.toString(), cursors: cursors.map((c) => ({ ...c, at: a.indexOf(c.id)! })) };
}
