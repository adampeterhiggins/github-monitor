import { useApp } from "../lib/state/app";
import { Checkbox } from "./ui";

/**
 * The "PR commits only" filter, shared by every page that can honour it. One
 * setting for all of them, like the period and contributor filters, so moving
 * between pages never quietly changes what is being counted.
 */
export function PrOnlyToggle() {
  const prOnly = useApp((s) => s.prOnly);
  const setPrOnly = useApp((s) => s.setPrOnly);
  return <Checkbox checked={prOnly} onChange={setPrOnly} label="PR commits only" />;
}

/** What the filter changes, shown under the filter row while it is on. */
export function PrOnlyNote({ extra, className }: { extra?: string; className?: string }) {
  const prOnly = useApp((s) => s.prOnly);
  if (!prOnly) return null;
  return (
    <p className={`text-[12px] text-ink-secondary${className ? ` ${className}` : ""}`}>
      Only commits introduced through a merged PR are counted, along with their lines. Backfill existing
      history to include older commits.{extra ? ` ${extra}` : ""}
    </p>
  );
}
