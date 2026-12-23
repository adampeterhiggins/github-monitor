import { useCallback, useState } from "react";
import { Segmented } from "./ui";

/** Which side of the same commits a card describes. */
export type By = "people" | "repos";

const OPTIONS: Array<{ value: By; label: string }> = [
  { value: "people", label: "People" },
  { value: "repos", label: "Repositories" },
];

/**
 * The remembered side for one place in the app. Kept per place rather than once
 * for the whole app: wanting repository cards on Contributors says nothing about
 * how the Commits ranking should read.
 */
export function useBy(place: string, fallback: By): [By, (by: By) => void] {
  const key = `github-monitor.by.${place}`;
  const [by, setBy] = useState<By>(() => {
    const stored = localStorage.getItem(key);
    return stored === "people" || stored === "repos" ? stored : fallback;
  });
  const choose = useCallback(
    (next: By) => {
      localStorage.setItem(key, next);
      setBy(next);
    },
    [key],
  );
  return [by, choose];
}

/** The same switch wherever a view can be read per person or per repository. */
export function BySwitch({ value, onChange, label }: { value: By; onChange: (by: By) => void; label: string }) {
  return <Segmented ariaLabel={label} value={value} onChange={onChange} options={OPTIONS} />;
}

/** Stands where a person's avatar would, so repository and people rows line up. */
export function RepoMark({ size }: { size: number }) {
  return (
    <span
      aria-hidden
      className="flex shrink-0 items-center justify-center rounded-md text-ink-secondary"
      style={{ width: size, height: size, background: "var(--wash-strong)" }}
    >
      <svg width={size * 0.5} height={size * 0.5} viewBox="0 0 16 16" fill="currentColor">
        <path d="M2 2.5A2.5 2.5 0 0 1 4.5 0h8.75a.75.75 0 0 1 .75.75v12.5a.75.75 0 0 1-.75.75h-2.5a.75.75 0 0 1 0-1.5h1.75v-2h-8a1 1 0 0 0-.714 1.7.75.75 0 1 1-1.072 1.05A2.495 2.495 0 0 1 2 11.5Zm10.5-1h-8a1 1 0 0 0-1 1v6.708A2.486 2.486 0 0 1 4.5 9h8ZM5 12.25a.25.25 0 0 1 .25-.25h3.5a.25.25 0 0 1 .25.25v3.25a.25.25 0 0 1-.4.2l-1.45-1.087a.25.25 0 0 0-.3 0L5.4 15.7a.25.25 0 0 1-.4-.2Z" />
      </svg>
    </span>
  );
}
