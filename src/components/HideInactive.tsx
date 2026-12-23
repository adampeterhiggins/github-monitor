import { useCallback, useState } from "react";
import { Checkbox, full } from "./ui";

const KEY = "github-monitor.hideInactive";

/**
 * Whether lists and charts leave out people and repositories with nothing in the
 * selected period. One remembered choice for every page that offers it. On by
 * default: they are blank cards and flat lines, and "who was quiet?" is the rarer
 * question.
 */
export function useHideInactive(): [boolean, (hide: boolean) => void] {
  const [hide, setHide] = useState(() => localStorage.getItem(KEY) !== "false");
  const choose = useCallback((next: boolean) => {
    localStorage.setItem(KEY, String(next));
    setHide(next);
  }, []);
  return [hide, choose];
}

/** `count` is how many there are to hide, shown or not. */
export function HideInactiveToggle({
  value,
  onChange,
  count = 0,
}: {
  value: boolean;
  onChange: (hide: boolean) => void;
  count?: number;
}) {
  return (
    <Checkbox
      checked={value}
      onChange={onChange}
      label={
        <span className="text-ink-secondary" title="Leave out people and repositories with nothing in the selected period">
          Hide inactive{count > 0 ? ` (${full(count)})` : ""}
        </span>
      }
    />
  );
}
