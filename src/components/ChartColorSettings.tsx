import { useState } from "react";
import {
  changePalette,
  pickEntityColor,
  resetPickedColors,
  setColorMode,
  shareColorsOut,
  useEntityColorStore,
} from "../lib/state/entityColors";
import { useApp } from "../lib/state/app";
import {
  BUILT_IN_COLORS,
  COLOR_MODES,
  ENTITY_KINDS,
  nextColorId,
  type ChartColor,
  type ColorMode,
  type EntityRef,
} from "../lib/viz/entityColors";
import { useVizMode } from "../lib/viz/useVizPalette";
import { ColorEditor } from "./ColorEditor";
import { Button, Card, CardHeader, Segmented } from "./ui";

/** Everything about chart colours that is not a matter of one legend entry. */
export function ChartColorSettings() {
  return (
    <>
      <ModeCard />
      <PaletteCard />
      <EntitiesCard />
    </>
  );
}

function ModeCard() {
  const mode = useEntityColorStore((s) => s.mode);
  return (
    <Card>
      <CardHeader title="How colours are chosen" subtitle="For every chart. Also in a chart's Customise panel" />
      <Segmented<ColorMode> ariaLabel="How colours are chosen" value={mode} onChange={setColorMode} options={[...COLOR_MODES]} />
      <p className="mt-2 max-w-[72ch] text-[12px] text-ink-secondary">
        {COLOR_MODES.find((m) => m.value === mode)!.title} A colour you chose for something is always kept.
      </p>
    </Card>
  );
}

/** Runs one change at a time, and says so when one fails. */
function useChange() {
  const db = useApp((s) => s.db);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (work: (d: NonNullable<typeof db>) => Promise<void>) => {
    if (!db || busy) return;
    setBusy(true);
    setError(null);
    work(db)
      .catch((err: unknown) => setError(`Could not save that: ${(err as Error)?.message ?? String(err)}`))
      .finally(() => setBusy(false));
  };
  return { run, busy, error };
}

function PaletteCard() {
  const palette = useEntityColorStore((s) => s.palette);
  const { run, busy, error } = useChange();
  /** The colour being edited, or "new". */
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [restoring, setRestoring] = useState(false);
  const at = palette.findIndex((c) => c.id === editing);
  const color = at === -1 ? null : palette[at];

  const move = (by: -1 | 1) => {
    const next = [...palette];
    [next[at], next[at + by]] = [next[at + by], next[at]];
    run((db) => changePalette(db, next));
  };

  return (
    <Card>
      <CardHeader
        title="Palette"
        subtitle={`${palette.length} colours, each with a version for the light and the dark theme. The first ones go to the largest when colours are by order`}
        actions={
          restoring ? (
            <>
              <span className="self-center text-[12px] text-ink-secondary">Discard your changes?</span>
              <Button
                variant="danger"
                onClick={() => {
                  run((db) => changePalette(db, null));
                  setRestoring(false);
                  setEditing(null);
                }}
              >
                Restore
              </Button>
              <Button variant="ghost" onClick={() => setRestoring(false)}>Keep</Button>
            </>
          ) : (
            <>
              {palette === BUILT_IN_COLORS ? null : (
                <Button variant="ghost" disabled={busy} onClick={() => setRestoring(true)}>Restore built-in colours…</Button>
              )}
              <Button variant="primary" disabled={busy} onClick={() => setEditing("new")}>Add a colour</Button>
            </>
          )
        }
      />
      <ul className="grid gap-1.5" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))" }}>
        {palette.map((c) => (
          <li key={c.id}>
            <button
              type="button"
              aria-pressed={c.id === editing}
              onClick={() => setEditing(c.id === editing ? null : c.id)}
              className={
                "flex w-full items-center gap-2 rounded-md border px-2 py-1.5 text-left text-[12px] text-ink hover:bg-wash focus-visible:outline-2 focus-visible:outline-accent " +
                (c.id === editing ? "border-accent bg-wash" : "border-hairline")
              }
            >
              <Swatch color={c} />
              <span className="truncate">{c.name}</span>
            </button>
          </li>
        ))}
      </ul>
      {editing === "new" || color ? (
        <div className="mt-3 flex flex-wrap items-start gap-6 border-t border-hairline pt-3">
          <div className="w-[260px]">
            <ColorEditor
              key={editing}
              color={color}
              others={palette.filter((c) => c.id !== editing)}
              onCancel={() => setEditing(null)}
              onSave={(draft) => {
                run((db) =>
                  changePalette(
                    db,
                    color
                      ? palette.map((c) => (c.id === color.id ? { ...c, ...draft } : c))
                      : [...palette, { id: nextColorId(palette), ...draft }],
                  ),
                );
                setEditing(null);
              }}
            />
          </div>
          {color ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button disabled={busy || at === 0} onClick={() => move(-1)}>Move earlier</Button>
              <Button disabled={busy || at === palette.length - 1} onClick={() => move(1)}>Move later</Button>
              <Button
                variant="danger"
                disabled={busy || palette.length === 1}
                title="Whatever wears it is given another colour"
                onClick={() => {
                  run((db) => changePalette(db, palette.filter((c) => c.id !== color.id)));
                  setEditing(null);
                }}
              >
                Remove
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {error ? <p role="alert" className="mt-2 text-[12px] text-critical">{error}</p> : null}
    </Card>
  );
}

/** Both versions of a colour, the light theme's first. */
function Swatch({ color }: { color: ChartColor }) {
  return (
    <span aria-hidden="true" className="flex h-5 w-8 shrink-0 overflow-hidden rounded">
      <span className="flex-1" style={{ background: color.light }} />
      <span className="flex-1" style={{ background: color.dark }} />
    </span>
  );
}

function EntitiesCard() {
  const entities = useEntityColorStore((s) => s.entities);
  const palette = useEntityColorStore((s) => s.palette);
  const repos = useApp((s) => s.repos);
  const mode = useVizMode();
  const { run, busy, error } = useChange();

  const nameOf = (ref: EntityRef) =>
    ref.kind === "repo" ? repos.find((r) => String(r.id) === ref.key)?.name ?? `Repository ${ref.key}` : ref.key;
  const chosen = ENTITY_KINDS.flatMap((kind) =>
    [...entities[kind]].flatMap(([key, c]) => {
      const color = c.picked == null ? undefined : palette.find((p) => p.id === c.picked);
      return color ? [{ ref: { kind, key }, name: nameOf({ kind, key }), color }] : [];
    }),
  );

  return (
    <Card>
      <CardHeader
        title="Repositories and people"
        subtitle="Choose a colour for one by clicking its swatch in any chart's legend"
        actions={
          <>
            {chosen.length > 0 ? (
              <Button variant="ghost" disabled={busy} onClick={() => run(resetPickedColors)}>Reset all</Button>
            ) : null}
            <Button
              disabled={busy}
              onClick={() => run(shareColorsOut)}
              title="Gives everything a colour afresh, busiest over the last year first. Useful after adding colours. The ones you chose stay"
            >
              Share colours out again
            </Button>
          </>
        }
      />
      {chosen.length === 0 ? (
        <p className="text-[12px] text-ink-secondary">You have not chosen any yet, so all of them have the colour they were given.</p>
      ) : (
        <ul className="flex flex-wrap gap-1.5">
          {chosen.map(({ ref, name, color }) => (
            <li
              key={`${ref.kind}:${ref.key}`}
              className="inline-flex items-center gap-1.5 rounded-md border border-hairline-strong px-2 py-0.5 text-[12px] text-ink"
            >
              <span aria-hidden="true" className="size-2.5 rounded-sm" style={{ background: color[mode] }} />
              {name}
              <button
                type="button"
                disabled={busy}
                aria-label={`Reset the colour of ${name}`}
                title="Go back to its automatic colour"
                onClick={() => run((db) => pickEntityColor(db, ref, null))}
                className="text-ink-muted hover:text-ink"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      {error ? <p role="alert" className="mt-2 text-[12px] text-critical">{error}</p> : null}
    </Card>
  );
}
