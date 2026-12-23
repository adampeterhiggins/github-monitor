import { setColorMode, useEntityColorStore } from "../lib/state/entityColors";
import { COLOR_MODES, type ColorMode } from "../lib/viz/entityColors";
import { LabeledControl, Segmented } from "./ui";

/**
 * How charts give repositories and people their colours, for a chart's Customise
 * panel. One choice for every chart: they are compared with each other, which only
 * works if they colour things the same way.
 */
export function ColorModeControl({ disabled }: { disabled?: boolean }) {
  const mode = useEntityColorStore((s) => s.mode);
  return (
    <LabeledControl label="Colours">
      <Segmented<ColorMode>
        ariaLabel="How colours are chosen"
        variant="bare"
        stretch
        disabled={disabled}
        value={mode}
        onChange={setColorMode}
        options={[...COLOR_MODES]}
      />
    </LabeledControl>
  );
}
