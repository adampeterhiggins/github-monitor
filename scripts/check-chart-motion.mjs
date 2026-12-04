// Every chart animates through src/components/chartMotion.tsx, which draws marks
// once and lets the browser run the motion. A chart that takes Area, Bar, Line,
// Pie, Scatter or ResponsiveContainer straight from Recharts would fall back to
// Recharts' per-frame JavaScript animation, so this fails if any file outside
// chartMotion.tsx does.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("../src/", import.meta.url).pathname;
const ALLOWED = "components/chartMotion.tsx";
const WRAPPED = new Set(["Area", "Bar", "Line", "Pie", "Scatter", "ResponsiveContainer"]);

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* files(path);
    else if (/\.(tsx?|jsx?)$/.test(name)) yield path;
  }
}

const problems = [];
for (const path of files(ROOT)) {
  const rel = relative(ROOT, path);
  if (rel === ALLOWED) continue;
  const src = readFileSync(path, "utf8");
  for (const m of src.matchAll(/import\s*(type\s*)?\{([^}]*)\}\s*from\s*["']recharts["']/g)) {
    if (m[1]) continue;
    for (const spec of m[2].split(",")) {
      const [name] = spec.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
      if (!spec.trim().startsWith("type ") && WRAPPED.has(name)) {
        problems.push(`src/${rel}: imports ${name} from "recharts"; import it from "./chartMotion" instead.`);
      }
    }
  }
  if (/import\s+\*\s+as\s+\w+\s+from\s*["']recharts["']/.test(src)) {
    problems.push(`src/${rel}: imports all of "recharts"; import named pieces, with marks from "./chartMotion".`);
  }
}

if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("chart motion: every chart draws through chartMotion.tsx");
