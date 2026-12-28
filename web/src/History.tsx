import { TextDoc, type Update } from "@saha/crdt";
import { useEffect, useMemo, useState } from "react";
import type { Live } from "./live.ts";

interface Step { seq: number; at: string; author: string; update: Update }
interface Moment { until: number; at: string; authors: string[] }

const when = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const PAUSE = 20_000;

/** Every change was kept, so any earlier text can be built again from the first one. */
export function History({ documentKey, live, onClose }: { documentKey: string; live: Live; onClose: () => void }) {
  const [steps, setSteps] = useState<Step[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [chosen, setChosen] = useState(0);

  useEffect(() => {
    let stopped = false;
    (async () => {
      const all: Step[] = [];
      for (;;) {
        const answer = await fetch(`/api/documents/${documentKey}/history?after=${all.at(-1)?.seq ?? 0}`);
        if (!answer.ok) throw new Error(String(answer.status));
        const page = (await answer.json()) as Step[];
        all.push(...page);
        if (page.length < 5_000) break;
      }
      if (stopped) return;
      setSteps(all);
      setChosen(Math.max(0, momentsOf(all).length - 1));
    })().catch(() => !stopped && setFailed(true));
    return () => { stopped = true; };
  }, [documentKey]);

  const moments = useMemo(() => momentsOf(steps ?? []), [steps]);
  const moment = moments[chosen];
  const { before, text } = useMemo(() => ({
    before: textAt(steps ?? [], moments[chosen - 1]?.until ?? 0),
    text: textAt(steps ?? [], moment?.until ?? 0),
  }), [steps, moments, chosen, moment]);

  if (failed) return <Bar onClose={onClose}><p>The history could not be read. Close this and try again.</p></Bar>;
  if (!steps) return <Bar onClose={onClose}><p>Reading the history</p></Bar>;
  if (!moment) return <Bar onClose={onClose}><p>Nothing was written yet.</p></Bar>;

  const restore = () => {
    // A normal change on top, so what is there now can also be brought back.
    const now = live.doc.toString();
    const { start, end, middle } = difference(now, text);
    live.edit([{ from: start, to: now.length - end, text: middle }]);
    onClose();
  };
  const { start, end } = difference(before, text);

  return (
    <>
      <Bar onClose={onClose}>
        <label>
          <span className="hidden">Moment in the history</span>
          <input type="range" min={0} max={moments.length - 1} value={chosen} onChange={(e) => setChosen(Number(e.target.value))} aria-valuetext={`${when.format(new Date(moment.at))}, ${moment.authors.join(", ")}`} />
        </label>
        <p><strong>{when.format(new Date(moment.at))}</strong> {moment.authors.join(", ")}</p>
        {live.view.canEdit && <button className="main" onClick={restore} disabled={text === live.doc.toString()}>Bring this text back</button>}
      </Bar>
      <article className="paper old">
        {text.slice(0, start)}
        {start < text.length - end && <mark>{text.slice(start, text.length - end)}</mark>}
        {text.slice(text.length - end)}
      </article>
    </>
  );
}

function Bar({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  return <section className="history" aria-label="History">{children}<button className="plain" onClick={onClose}>Close the history</button></section>;
}

/** Changes that follow each other quickly are one moment. */
function momentsOf(steps: Step[]): Moment[] {
  const moments: Moment[] = [];
  let first = 0;
  steps.forEach((step, k) => {
    const at = Date.parse(step.at);
    const last = moments.at(-1);
    if (last && at - Date.parse(last.at) < PAUSE / 4 && at - first < PAUSE) {
      Object.assign(last, { until: k + 1, at: step.at });
      if (!last.authors.includes(step.author)) last.authors.push(step.author);
    } else {
      first = at;
      moments.push({ until: k + 1, at: step.at, authors: [step.author] });
    }
  });
  return moments;
}

function textAt(steps: Step[], until: number): string {
  const doc = new TextDoc(0);
  for (const step of steps.slice(0, until)) doc.apply(step.update);
  return doc.toString();
}

/** What is the same at the start and at the end, and what stands between. */
function difference(from: string, to: string): { start: number; end: number; middle: string } {
  const most = Math.min(from.length, to.length);
  let start = 0;
  while (start < most && from[start] === to[start]) start++;
  let end = 0;
  while (end < most - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end++;
  return { start, end, middle: to.slice(start, to.length - end) };
}
