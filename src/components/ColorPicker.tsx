import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { changePalette, pickEntityColor, useEntityColorStore } from "../lib/state/entityColors";
import { useApp } from "../lib/state/app";
import { hueOf } from "../lib/viz/colorMath";
import { entityId, entityKey, nextColorId, type EntityRef } from "../lib/viz/entityColors";
import { useVizMode } from "../lib/viz/useVizPalette";
import { ColorEditor } from "./ColorEditor";

const COLUMNS = 8;
const WIDTH = 236;
const GAP = 6;

interface LegendEntry {
  label: string;
  color: string;
  entity?: EntityRef;
}

/**
 * A legend swatch that opens the palette, to give its repository or person a
 * different colour everywhere, or a new one the palette does not have yet.
 *
 * The panel is drawn on the page's root rather than beside the swatch: an expanded
 * chart's body scrolls, and would clip it.
 */
export function ColorSwatchButton({
  entity,
  label,
  color,
  shape,
  others,
}: {
  entity: EntityRef;
  label: string;
  color: string;
  shape: "line" | "rect";
  /** What else is in the same legend, to mark the colours already in use there. */
  others: readonly LegendEntry[];
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);

  return (
    <>
      <button
        ref={button}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Change the colour of ${label}`}
        title={`Change the colour of ${label}`}
        className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded hover:bg-wash-strong focus-visible:outline-2 focus-visible:outline-accent"
      >
        <span
          aria-hidden="true"
          style={{
            background: color,
            width: shape === "line" ? 12 : 9,
            height: shape === "line" ? 2 : 9,
            borderRadius: shape === "line" ? 1 : 2,
          }}
        />
      </button>
      {open ? (
        <Panel anchor={button} entity={entity} label={label} color={color} others={others} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}

function Panel({
  anchor,
  entity,
  label,
  color,
  others,
  onClose,
}: {
  anchor: React.RefObject<HTMLButtonElement | null>;
  entity: EntityRef;
  label: string;
  color: string;
  others: readonly LegendEntry[];
  onClose: () => void;
}) {
  const db = useApp((s) => s.db);
  const mode = useVizMode();
  const palette = useEntityColorStore((s) => s.palette);
  const picked = useEntityColorStore((s) => s.entities[entity.kind].get(entityKey(entity))?.picked ?? null);
  const panel = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  const [adding, setAdding] = useState(false);
  // Around the colour wheel, which is how to look for one.
  const wheel = useMemo(() => [...palette].sort((a, b) => hueOf(a[mode]) - hueOf(b[mode])), [palette, mode]);
  // By what is on screen: under two of the colour modes that need not be their own.
  const current = picked ?? palette.find((c) => c[mode] === color)?.id;

  const usedBy = new Map<string, string[]>();
  for (const o of others) {
    if (o.entity && entityId(o.entity) === entityId(entity)) continue;
    usedBy.set(o.color, [...(usedBy.get(o.color) ?? []), o.label]);
  }

  const save = (work: Promise<void>) => void work.catch((err) => console.error("Could not save the colour", err));
  const pick = (id: number | null) => {
    if (db) save(pickEntityColor(db, entity, id));
    onClose();
  };

  // Below the swatch, or above it when there is no room, and inside the window.
  useLayoutEffect(() => {
    const at = anchor.current?.getBoundingClientRect();
    const height = panel.current?.offsetHeight ?? 0;
    if (!at) return;
    const below = at.bottom + GAP;
    setPlace({
      left: Math.max(GAP, Math.min(at.left - GAP, window.innerWidth - WIDTH - GAP)),
      top: below + height + GAP <= window.innerHeight ? below : Math.max(GAP, at.top - GAP - height),
    });
  }, [anchor, adding]);

  const placed = place != null;
  useEffect(() => {
    if (placed) panel.current?.querySelector<HTMLButtonElement>("[aria-pressed=true]")?.focus({ preventScroll: true });
  }, [placed]);

  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!panel.current?.contains(target) && !anchor.current?.contains(target)) close.current();
    };
    // Taken on the way down, so Escape closes this and not the expanded chart behind it.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close.current();
      anchor.current?.focus({ preventScroll: true });
    };
    // It is placed once, so it would be left behind by a scroll.
    const onMove = (e: Event) => {
      // Text scrolling inside its own fields is not the page moving.
      if (!(e.target instanceof Node && panel.current?.contains(e.target))) close.current();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [anchor]);

  return createPortal(
    <div
      ref={panel}
      role="dialog"
      aria-label={`Colour of ${label}`}
      className="fixed z-[110] rounded-lg border border-hairline-strong bg-surface p-2.5 shadow-lg"
      style={{ width: WIDTH, left: place?.left ?? 0, top: place?.top ?? 0, visibility: placed ? "visible" : "hidden" }}
    >
      <p className="mb-2 truncate text-[12px] font-medium text-ink">{label}</p>
      {adding ? (
        <ColorEditor
          color={null}
          others={palette}
          onCancel={() => setAdding(false)}
          onSave={(draft) => {
            if (db) {
              const id = nextColorId(palette);
              save(changePalette(db, [...palette, { id, ...draft }]).then(() => pickEntityColor(db, entity, id)));
            }
            onClose();
          }}
        />
      ) : (
        <>
          <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${COLUMNS}, 1fr)` }}>
            {wheel.map((c) => {
              const users = usedBy.get(c[mode]);
              const text = users ? `${c.name}, used here by ${users.join(", ")}` : c.name;
              return (
                <button
                  key={c.id}
                  type="button"
                  title={text}
                  aria-label={text}
                  aria-pressed={c.id === current}
                  onClick={() => pick(c.id)}
                  className="flex aspect-square items-center justify-center rounded focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
                  style={{
                    background: c[mode],
                    boxShadow: c.id === current ? "0 0 0 2px var(--surface-1), 0 0 0 4px var(--text-primary)" : undefined,
                  }}
                >
                  {users ? (
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ background: "#fff", boxShadow: "0 0 0 1px rgba(0,0,0,0.45)" }}
                    />
                  ) : null}
                </button>
              );
            })}
            <button
              type="button"
              title="Add a colour to the palette"
              aria-label="Add a colour to the palette"
              onClick={() => setAdding(true)}
              className="flex aspect-square items-center justify-center rounded border border-dashed border-hairline-strong text-[14px] leading-none text-ink-secondary hover:bg-wash hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
            >
              +
            </button>
          </div>
          <p className="mt-2 text-[11px] leading-snug text-ink-muted">
            Used in every chart. A dot marks a colour already in this one.
          </p>
          {picked != null ? (
            <button
              type="button"
              onClick={() => pick(null)}
              className="mt-1.5 rounded text-[11px] font-medium text-accent hover:underline focus-visible:outline-2 focus-visible:outline-accent"
            >
              Go back to the automatic colour
            </button>
          ) : null}
        </>
      )}
    </div>,
    document.body,
  );
}
