import { defaultKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Annotation, Compartment, EditorState, type Range, StateEffect, StateField, type TransactionSpec } from "@codemirror/state";
import { Decoration, type DecorationSet, drawSelection, EditorView, keymap, placeholder, WidgetType } from "@codemirror/view";
import type { Change } from "@saha/crdt";
import { tags } from "@lezer/highlight";
import type { Live, Person } from "./live.ts";

const LONGEST = 1_000_000;
const fromOutside = Annotation.define<boolean>();
const setPeople = StateEffect.define<DecorationSet>();

const looks = HighlightStyle.define([
  { tag: tags.heading1, class: "md-h1" },
  { tag: tags.heading2, class: "md-h2" },
  { tag: [tags.heading3, tags.heading4, tags.heading5, tags.heading6], class: "md-h3" },
  { tag: tags.strong, class: "md-strong" },
  { tag: tags.emphasis, class: "md-em" },
  { tag: tags.strikethrough, class: "md-gone" },
  { tag: [tags.monospace, tags.contentSeparator], class: "md-code" },
  { tag: tags.quote, class: "md-quote" },
  { tag: [tags.link, tags.url], class: "md-link" },
  { tag: [tags.processingInstruction, tags.labelName], class: "md-mark" },
]);

class Caret extends WidgetType {
  readonly person: Person;
  constructor(person: Person) {
    super();
    this.person = person;
  }
  override eq(other: Caret) {
    return other.person.client === this.person.client && other.person.name === this.person.name && other.person.color === this.person.color;
  }
  override toDOM() {
    const caret = document.createElement("span");
    caret.className = "caret";
    caret.style.setProperty("--hue", String(this.person.color));
    const name = document.createElement("span");
    name.textContent = this.person.name;
    caret.append("\u2060", name);
    return caret;
  }
  override ignoreEvent() {
    return true;
  }
}

const peopleField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(shown, transaction) {
    for (const effect of transaction.effects) if (effect.is(setPeople)) return effect.value;
    return shown.map(transaction.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

export interface Editor {
  destroy(): void;
  focus(): void;
}

export function createEditor(parent: HTMLElement, live: Live, onText: (text: string) => void): Editor {
  const editable = new Compartment();
  const mayEdit = () => [EditorState.readOnly.of(!live.view.canEdit), EditorView.editable.of(live.view.canEdit)];
  let canEdit = live.view.canEdit;

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: live.doc.toString(),
      extensions: [
        // Letters are counted the same way here and in the shared document.
        EditorState.lineSeparator.of("\n"),
        EditorState.allowMultipleSelections.of(true),
        EditorState.changeFilter.of((t) => t.annotation(fromOutside) === true || t.newDoc.length <= LONGEST),
        editable.of(mayEdit()),
        // Undo is our own. The editor's would also undo what other people typed.
        keymap.of([
          { key: "Mod-z", run: () => (live.reverse("undo"), true), preventDefault: true },
          { key: "Mod-y", mac: "Mod-Shift-z", run: () => (live.reverse("redo"), true), preventDefault: true },
          { key: "Mod-Shift-z", run: () => (live.reverse("redo"), true), preventDefault: true },
          ...defaultKeymap,
        ]),
        drawSelection(),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ "aria-label": "Document", spellcheck: "true", autocapitalize: "sentences" }),
        placeholder("Write something. Share the link, and write it together."),
        markdown(),
        syntaxHighlighting(looks),
        peopleField,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            for (const t of update.transactions) {
              if (!t.docChanged || t.annotation(fromOutside)) continue;
              const changes: { from: number; to: number; text: string }[] = [];
              t.changes.iterChanges((from, to, _a, _b, text) => changes.push({ from, to, text: text.toString() }));
              live.edit(changes);
            }
            onText(update.state.doc.sliceString(0, 200));
          }
          if (update.docChanged || update.selectionSet) {
            const { anchor, head } = update.state.selection.main;
            live.moveCursor(anchor, head);
          }
        }),
      ],
    }),
  });

  const show = (changes: Change[]) => {
    const annotations = fromOutside.of(true);
    if (changes.length <= 200) {
      view.dispatch(...changes.map((c): TransactionSpec => ({ changes: c, sequential: true, annotations })));
      return;
    }
    // So many steps come only after a long time away. One step is faster, and the cursor goes back to its letter.
    const text = live.doc.toString();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, annotations });
  };
  live.onChange = show;

  const showPeople = () => {
    if (canEdit !== live.view.canEdit) {
      canEdit = live.view.canEdit;
      view.dispatch({ effects: editable.reconfigure(mayEdit()) });
    }
    const length = view.state.doc.length;
    const marks: Range<Decoration>[] = [];
    for (const person of live.view.people) {
      if (!person.cursor) continue;
      const anchor = live.doc.indexOf(person.cursor.anchor);
      const head = live.doc.indexOf(person.cursor.head);
      if (anchor === null || head === null || Math.max(anchor, head) > length) continue;
      if (anchor !== head) marks.push(Decoration.mark({ class: "chosen", attributes: { style: `--hue:${person.color}` } }).range(Math.min(anchor, head), Math.max(anchor, head)));
      marks.push(Decoration.widget({ widget: new Caret(person), side: 1 }).range(head));
    }
    view.dispatch({ effects: setPeople.of(Decoration.set(marks, true)) });
  };
  // Not right away: the news may come while the editor is in the middle of a change.
  let seen = live.view;
  const stop = live.subscribe(() => {
    if (seen.people === live.view.people && seen.canEdit === live.view.canEdit) return;
    seen = live.view;
    queueMicrotask(() => !gone && showPeople());
  });
  let gone = false;
  showPeople();
  onText(view.state.doc.sliceString(0, 200));

  return {
    destroy() {
      gone = true;
      stop();
      live.onChange = () => undefined;
      view.destroy();
    },
    focus: () => view.focus(),
  };
}
