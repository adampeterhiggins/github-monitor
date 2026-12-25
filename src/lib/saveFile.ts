import { invoke } from "@tauri-apps/api/core";

export interface SaveFileOptions {
  /** Suggested file name, without a directory. */
  name: string;
  contents: string;
  /** Label and extensions for the dialog's file type filter, e.g. `JSON`, `["json"]`. */
  filter: { name: string; extensions: readonly string[] };
  mime: string;
}

/**
 * Save through the system save dialog. Resolves to the saved path, or null when
 * the dialog was cancelled. Outside the desktop app (tests, a plain browser) it
 * falls back to a browser download and resolves to the suggested name.
 */
export async function saveTextFile(options: SaveFileOptions): Promise<string | null> {
  if (native()) {
    return invoke<string | null>("save_text_file", {
      defaultName: options.name,
      contents: options.contents,
      filterName: options.filter.name,
      extensions: options.filter.extensions,
    });
  }
  return download(options.name, new Blob([options.contents], { type: options.mime }));
}

/** The same for a picture, given as base64. */
export async function savePng(name: string, png: string): Promise<string | null> {
  if (native()) return invoke<string | null>("save_png_file", { defaultName: name, png });
  return download(name, new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: "image/png" }));
}

const native = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function download(name: string, contents: Blob): string {
  const url = URL.createObjectURL(contents);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return name;
}

export const JSON_FILE = { filter: { name: "JSON", extensions: ["json"] }, mime: "application/json" } as const;
export const CSV_FILE = { filter: { name: "CSV", extensions: ["csv"] }, mime: "text/csv;charset=utf-8" } as const;
