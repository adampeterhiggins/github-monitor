import { useMemo, useState } from "react";
import { contrast, counterpart, parseHex, suggestColor, tooClose } from "../lib/viz/colorMath";
import type { ChartColor } from "../lib/viz/entityColors";
import { paletteFor, type VizMode } from "../lib/viz/palette";
import { useVizMode } from "../lib/viz/useVizPalette";
import { Button } from "./ui";

type Draft = Pick<ChartColor, "name" | "light" | "dark">;

/** Below this a band is hard to see against the chart at all. */
const FAINT = 1.8;

/**
 * Edit one palette colour, or make a new one when `color` is null.
 *
 * A colour has a version for each theme. A new one starts as far from the others as
 * there is room for, and choosing one version works the other out until that has
 * been set by hand too.
 */
export function ColorEditor({
  color,
  others,
  onSave,
  onCancel,
}: {
  color: ChartColor | null;
  /** The rest of the palette. */
  others: readonly ChartColor[];
  onSave: (draft: Draft) => void;
  onCancel: () => void;
}) {
  const shownIn = useVizMode();
  const [turnedDown, setTurnedDown] = useState<Array<{ light: string; dark: string }>>([]);
  const [draft, setDraft] = useState<Draft>(() => color ?? { name: newName(others), ...suggestColor(others) });
  const [byHand, setByHand] = useState<ReadonlySet<VizMode>>(() => new Set(color ? (["light", "dark"] as const) : []));

  const set = (mode: VizMode, hex: string) => {
    const other: VizMode = mode === "light" ? "dark" : "light";
    setDraft((d) => ({ ...d, [mode]: hex, ...(byHand.has(other) ? {} : { [other]: counterpart(hex, other) }) }));
    setByHand((prev) => new Set(prev).add(mode));
  };
  const suggest = () => {
    const seen = [...turnedDown, draft];
    setTurnedDown(seen);
    setDraft((d) => ({ ...d, ...suggestColor([...others, ...seen]) }));
    setByHand(new Set());
  };

  const modes: VizMode[] = shownIn === "light" ? ["light", "dark"] : ["dark", "light"];
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ ...draft, name: draft.name.trim() || newName(others) });
      }}
    >
      <input
        value={draft.name}
        onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
        aria-label="Colour name"
        maxLength={40}
        className="h-7 w-full rounded-md border border-hairline-strong bg-surface px-2 text-[12px] text-ink focus:outline-2 focus:outline-offset-0 focus:outline-accent"
      />
      {modes.map((mode) => (
        <ThemeVersion key={mode} mode={mode} hex={draft[mode]} others={others} onChange={(hex) => set(mode, hex)} />
      ))}
      <div className="flex items-center gap-1.5">
        <Button type="submit" variant="primary">{color ? "Save" : "Add"}</Button>
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
        {color ? null : (
          <Button variant="ghost" className="ml-auto" onClick={suggest} title="Try another colour that stands apart from the rest">
            Suggest
          </Button>
        )}
      </div>
    </form>
  );
}

function newName(others: readonly ChartColor[]): string {
  const taken = new Set(others.map((c) => c.name));
  for (let n = 1; ; n++) if (!taken.has(`Custom ${n}`)) return `Custom ${n}`;
}

function ThemeVersion({
  mode,
  hex,
  others,
  onChange,
}: {
  mode: VizMode;
  hex: string;
  others: readonly ChartColor[];
  onChange: (hex: string) => void;
}) {
  // What is being typed, until it is a colour or the field is left.
  const [text, setText] = useState<string | null>(null);
  const { surface } = paletteFor(mode);
  const warning = useMemo(() => {
    const close = tooClose(hex, others, (c) => c[mode]);
    if (close) {
      return close.onlyCvd
        ? `Close to ${close.item.name} for colour-blind readers.`
        : `Hard to tell from ${close.item.name}.`;
    }
    return contrast(hex, surface) < FAINT ? `Faint on the ${mode} background.` : null;
  }, [hex, others, mode, surface]);
  const label = mode === "light" ? "Light theme" : "Dark theme";

  return (
    <div>
      <div className="flex items-center gap-2">
        <label className="flex min-w-0 flex-1 items-center gap-2 text-[12px] text-ink-secondary">
          <span className="rounded-md border border-hairline-strong p-1" style={{ background: surface }}>
            <input
              type="color"
              value={hex}
              onChange={(e) => {
                setText(null);
                onChange(e.target.value);
              }}
              aria-label={`${label} colour`}
              className="color-well block h-5 w-9 cursor-pointer"
            />
          </span>
          <span className="truncate">{label}</span>
        </label>
        <input
          value={text ?? hex}
          onChange={(e) => {
            setText(e.target.value);
            const parsed = parseHex(e.target.value);
            if (parsed) onChange(parsed);
          }}
          onBlur={() => setText(null)}
          aria-label={`${label} colour code`}
          spellCheck={false}
          className="tabular h-7 w-[76px] rounded-md border border-hairline-strong bg-surface px-1.5 text-[12px] text-ink focus:outline-2 focus:outline-offset-0 focus:outline-accent"
        />
      </div>
      {warning ? <p className="mt-1 text-[11px] leading-snug text-ink-muted">{warning}</p> : null}
    </div>
  );
}
