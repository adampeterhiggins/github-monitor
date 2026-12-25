import tools from "./tools.json";

interface Property {
  /** Several for a value whose type depends on another argument. */
  type: string | string[];
  enum?: string[];
  minimum?: number;
  maximum?: number;
}

/**
 * Check arguments against the tool's schema. Clients are supposed to, but not all
 * do, and a misspelt filter that was ignored would answer the wrong question.
 */
export function checkArguments(name: string, params: unknown): Record<string, unknown> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`Unknown request: ${name}. The app and the command may be different versions.`);
  const args = params ?? {};
  if (typeof args !== "object" || Array.isArray(args)) throw new Error("Arguments must be an object");
  const properties = tool.input.properties as unknown as Record<string, Property>;
  // Some clients send every optional argument, as null.
  const given = Object.fromEntries(Object.entries(args).filter(([, value]) => value != null));
  for (const [key, value] of Object.entries(given)) {
    if (!Object.keys(properties).includes(key)) {
      throw new Error(`${name} has no argument "${key}". It takes ${Object.keys(properties).join(", ") || "none"}.`);
    }
    const property = properties[key];
    const ok =
      Array.isArray(property.type) ? ["string", "number", "boolean"].includes(typeof value) || (Array.isArray(value) && value.every((v) => typeof v === "string"))
      : property.type === "integer" ? Number.isInteger(value)
      : property.type === "array" ? Array.isArray(value) && value.every((v) => typeof v === "string")
      : typeof value === property.type;
    if (!ok) throw new Error(`${key} should be ${property.type === "array" ? "a list of strings" : `of type ${String(property.type)}`}`);
    if (property.enum && !property.enum.includes(value as string)) {
      throw new Error(`${key} cannot be "${String(value)}". Use one of ${property.enum.join(", ")}.`);
    }
    if (typeof value === "number" && (value < (property.minimum ?? -Infinity) || value > (property.maximum ?? Infinity))) {
      throw new Error(`${key} should be between ${property.minimum} and ${property.maximum}`);
    }
  }
  const missing = ("required" in tool.input ? (tool.input.required as string[]) : []).find((key) => !(key in given));
  if (missing) throw new Error(`${name} needs ${missing}`);
  return given;
}
