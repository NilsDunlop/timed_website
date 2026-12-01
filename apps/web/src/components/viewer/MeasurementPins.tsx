import { useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";

import { measurementSignalLabel, measurementViewLabel } from "./measurementPresentation";
import {
  intensityCompartment, measurementFeatureText, type IntensityFeature,
} from "./useIntensityMeasurements";

type DraftItem = { key: number; term: string; feature: IntensityFeature | null };

function splitInput(input: string) {
  const terms: string[] = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < input.length; index += 1) {
    if (input[index] === '"') {
      if (quoted && input[index + 1] === '"') index += 1;
      else if (quoted || !input.slice(start, index).trim()) quoted = !quoted;
    } else if (input[index] === "," && !quoted) {
      terms.push(input.slice(start, index));
      start = index + 1;
    }
  }
  return { terms, remainder: input.slice(start) };
}

function readTerm(term: string) {
  const text = term.trim();
  return text.length > 1 && text.startsWith('"') && text.endsWith('"')
    ? text.slice(1, -1).replaceAll('""', '"').trim() : text;
}

function editableTerm(term: string) {
  return term.includes(",") ? `"${term.replaceAll('"', '""')}"` : term;
}

function words(text: string) {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

function insertItems(items: DraftItem[], next: DraftItem[], editing: number | null) {
  if (!next.length) return items;
  const position = items.findIndex((item) => item.key === editing);
  const updated = position === -1 ? [...items, ...next] :
    [...items.slice(0, position), ...next, ...items.slice(position + 1)];
  const seen = new Set<string>();
  return updated.filter(({ feature }) => {
    if (!feature) return true;
    if (seen.has(feature.id)) return false;
    seen.add(feature.id);
    return true;
  });
}

function FeatureLabel({ feature }: { feature: IntensityFeature }) {
  const context = [
    intensityCompartment(feature),
    feature.signal === "None" ? null : measurementSignalLabel(feature.signal),
    measurementViewLabel(feature.family),
  ].filter(Boolean).join(" · ");
  return (
    <span className="measurement-pin-label">
      <strong>{feature.label}</strong>
      <span>{context}</span>
      <code>{feature.id}</code>
    </span>
  );
}

export default function MeasurementPins({ buttonRef, catalogue, pins, applyPins }: {
  buttonRef: RefObject<HTMLButtonElement | null>;
  catalogue: readonly IntensityFeature[];
  pins: readonly IntensityFeature[];
  applyPins: (pins: readonly IntensityFeature[]) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const suggestions = useRef<HTMLUListElement>(null);
  const title = useId();
  const list = useId();
  const help = useId();
  const nextKey = useRef(0);
  const [items, setItems] = useState<DraftItem[]>([]);
  const [text, setText] = useState("");
  const [editing, setEditing] = useState<number | null>(null);
  const [highlight, setHighlight] = useState(-1);
  const [problem, setProblem] = useState<string | null>(null);
  const index = useMemo(() => ({
    exact: new Map(catalogue.map((feature) => [feature.id.toLowerCase(), feature])),
    readable: catalogue.map((feature) => ({
      feature,
      names: [feature.label, ...(feature.aliases ?? [])].flatMap((name) => [
        words(name).join(" "),
        words(`${intensityCompartment(feature)} ${name}`).join(" "),
      ]),
      text: words(measurementFeatureText(feature)).join(" "),
    })),
  }), [catalogue]);

  function matches(term: string) {
    const exact = index.exact.get(term.toLowerCase());
    if (exact) return [exact];
    const query = words(term);
    if (!query.length) return [];
    const name = query.join(" ");
    const named = index.readable.filter(({ names }) => names.includes(name));
    if (named.length) return named.map(({ feature }) => feature);
    return index.readable.filter(({ text }) => query.every((word) => text.includes(word))).map(({ feature }) => feature);
  }

  const term = readTerm(text);
  const results = matches(term);
  const shown = results.slice(0, 12);
  useEffect(() => {
    if (highlight >= 0) suggestions.current?.children[highlight]?.scrollIntoView({ block: "nearest" });
  }, [highlight]);

  function makeItem(term: string, feature: IntensityFeature | null): DraftItem {
    return { key: nextKey.current++, term, feature };
  }

  function stage(terms: string[]) {
    const additions = terms.map(readTerm).filter(Boolean).map((term) => {
      const matching = matches(term);
      return makeItem(term, matching.length === 1 ? matching[0] : null);
    });
    return insertItems(items, additions, editing);
  }

  function resetInput() {
    setText("");
    setEditing(null);
    setHighlight(-1);
    setProblem(null);
  }

  function updateText(value: string) {
    const { terms, remainder } = splitInput(value);
    if (terms.length) {
      setItems(stage(terms));
      setEditing(null);
    }
    setText(remainder);
    setHighlight(-1);
    setProblem(null);
  }

  function edit(item: DraftItem) {
    if (editing !== item.key) setItems(stage([text]));
    setEditing(item.key);
    setText(editableTerm(item.term));
    setHighlight(-1);
    setProblem(null);
    input.current?.focus();
  }

  function choose(feature: IntensityFeature) {
    setItems(insertItems(items, [makeItem(feature.id, feature)], editing));
    resetInput();
    input.current?.focus();
  }

  function remove(item: DraftItem) {
    setItems(items.filter(({ key }) => item.key !== key));
    if (editing === item.key) resetInput();
    setProblem(null);
    input.current?.focus();
  }

  function apply() {
    const next = stage([text]);
    setItems(next);
    const unresolved = next.find((item) => !item.feature);
    if (unresolved) {
      setText(editableTerm(unresolved.term));
      setEditing(unresolved.key);
      setHighlight(-1);
      setProblem(unresolved.term);
      input.current?.focus();
      return;
    }
    applyPins(next.flatMap(({ feature }) => feature ? [feature] : []));
    dialog.current?.close();
  }

  return (
    <>
      <button type="button" className="secondary measurement-pin-open" ref={buttonRef} aria-haspopup="dialog"
        onClick={() => {
          setItems(pins.map((feature) => makeItem(feature.id, feature)));
          resetInput();
          dialog.current?.showModal();
          input.current?.focus();
        }}>
        Manage pins
      </button>
      <dialog className="measurement-pins-dialog" ref={dialog} aria-labelledby={title}
        onClose={() => buttonRef.current?.focus({ preventScroll: true })}
        onKeyDown={(event) => {
          if (event.key === "Escape") event.stopPropagation();
        }}>
        <h4 id={title}>Manage pins</h4>
        <label className="measurement-pin-input">
          Names or export IDs
          <input ref={input} type="text" role="combobox" aria-autocomplete="list"
            aria-expanded={shown.length > 0} aria-controls={list} aria-describedby={help}
            aria-activedescendant={shown[highlight] ? `${list}-${highlight}` : undefined} value={text}
            onChange={(event) => updateText(event.target.value)}
            onKeyDown={(event) => {
              if ((event.key === "ArrowDown" || event.key === "ArrowUp") && shown.length) {
                event.preventDefault();
                const direction = event.key === "ArrowDown" ? 1 : -1;
                setHighlight((current) => current === -1 && direction < 0 ? shown.length - 1 :
                  (current + direction + shown.length) % shown.length);
              }
              if (event.key !== "Enter") return;
              event.preventDefault();
              event.stopPropagation();
              if (shown[highlight]) choose(shown[highlight]);
              else if (term) {
                setItems(stage([text]));
                resetInput();
              } else apply();
            }} />
        </label>
        <p id={help}>Separate names with commas, or choose a matching feature.</p>
        <ul className="measurement-pin-suggestions" role="listbox" aria-label="Matching features"
          ref={suggestions} id={list} hidden={!shown.length}>
          {shown.map((feature, index) => (
            <li key={feature.id} id={`${list}-${index}`} role="option" aria-selected={index === highlight}
              onMouseDown={(event) => event.preventDefault()} onClick={() => choose(feature)}>
              <FeatureLabel feature={feature} />
            </li>
          ))}
        </ul>
        {results.length > shown.length && <p>{results.length} matches. Refine your search to see more.</p>}
        {term && !results.length && <p>No matching features.</p>}
        {problem && <p role="alert">Resolve or remove “{problem}” before applying.</p>}
        {items.length > 0 && (
          <ul className="measurement-pin-draft" aria-label="Draft pins">
            {items.map((item) => (
              <li key={item.key}>
                {item.feature ? <FeatureLabel feature={item.feature} /> : (
                  <span className="measurement-pin-label">
                    <strong>{item.term}</strong>
                    <span>Unresolved</span>
                  </span>
                )}
                <div className="measurement-pin-item-actions">
                  {!item.feature && (
                    <button type="button" className="secondary" aria-label={`Edit unresolved ${item.term}`}
                      onClick={() => edit(item)}>Edit</button>
                  )}
                  <button type="button" className="secondary"
                    aria-label={item.feature ? `Remove pin ${item.feature.id}` : `Remove unresolved ${item.term}`}
                    onClick={() => remove(item)}>Remove</button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <div className="intensity-filter-actions">
          <button type="button" className="secondary" onClick={() => {
            setItems([]);
            resetInput();
            input.current?.focus();
          }}>Clear pins</button>
          <button type="button" onClick={apply}>Apply pins</button>
          <button type="button" className="secondary" onClick={() => dialog.current?.close()}>Cancel</button>
        </div>
      </dialog>
    </>
  );
}
