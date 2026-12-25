// tests/neutral-names.test.ts
// Shared code must not be tied to one AI: a backend's name belongs in its own folder and in the catalog.
import { assertEquals } from "jsr:@std/assert@1";
import * as path from "https://deno.land/std@0.208.0/path/mod.ts";

const ROOT = path.dirname(path.dirname(path.fromFileUrl(import.meta.url)));
const SHARED_FOLDERS = ["hub", "discord", "manager", "registry"];
/** `backends/*.ts` is shared too, except the list that names the backends. */
const CATALOG = "backends/catalog.ts";
const BACKEND_NAMES = /claude|anthropic|codex|openai/i;

/**
 * Lines that must name a backend ID. Each entry is `[file, text the line contains]`.
 * Only for stored data that older versions wrote; reword or move anything else.
 */
const ALLOWED: readonly (readonly [string, string])[] = [
  // sessions saved before the registry recorded a backend belong to the only backend of that time
  ["registry/store.ts", "when the only backend was `claude`"],
  ["registry/store.ts", "SET session_backend = 'claude' WHERE session_id IS NOT NULL AND session_backend IS NULL"],
];

async function sourceFiles(folder: string, recursive: boolean): Promise<string[]> {
  const files: string[] = [];
  for await (const entry of Deno.readDir(path.join(ROOT, folder))) {
    const relative = `${folder}/${entry.name}`;
    if (entry.isDirectory && recursive) files.push(...await sourceFiles(relative, true));
    else if (entry.isFile && entry.name.endsWith(".ts")) files.push(relative);
  }
  return files.sort();
}

async function sharedFiles(): Promise<string[]> {
  const files = ["main.ts", ...(await sourceFiles("backends", false)).filter((file) => file !== CATALOG)];
  for (const folder of SHARED_FOLDERS) files.push(...await sourceFiles(folder, true));
  return files;
}

Deno.test("shared code names no backend", async () => {
  const found: string[] = [];
  for (const file of await sharedFiles()) {
    const lines = (await Deno.readTextFile(path.join(ROOT, file))).split("\n");
    lines.forEach((line, index) => {
      if (!BACKEND_NAMES.test(line)) return;
      if (ALLOWED.some(([allowedFile, text]) => allowedFile === file && line.includes(text))) return;
      found.push(`${file}:${index + 1}: ${line.trim()}`);
    });
  }
  assertEquals(found, []);
});

Deno.test("every allowed line still exists", async () => {
  const stale: string[] = [];
  for (const [file, text] of ALLOWED) {
    if (!(await Deno.readTextFile(path.join(ROOT, file))).includes(text)) stale.push(`${file}: ${text}`);
  }
  assertEquals(stale, []);
});

Deno.test("a backend's folder is imported only by the catalog", async () => {
  const found: string[] = [];
  const backendFolders: string[] = [];
  for await (const entry of Deno.readDir(path.join(ROOT, "backends"))) {
    if (entry.isDirectory) backendFolders.push(entry.name);
  }
  const importOf = (folder: string) => new RegExp(`from\\s+["'][^"']*backends/${folder}/|from\\s+["']\\./${folder}/`);
  for (const file of await sharedFiles()) {
    const text = await Deno.readTextFile(path.join(ROOT, file));
    for (const folder of backendFolders) {
      if (importOf(folder).test(text)) found.push(`${file} imports backends/${folder}/`);
    }
  }
  // one backend must not reach into another
  for (const folder of backendFolders) {
    for (const file of await sourceFiles(`backends/${folder}`, true)) {
      const text = await Deno.readTextFile(path.join(ROOT, file));
      for (const other of backendFolders) {
        if (other !== folder && new RegExp(`from\\s+["']\\.\\./${other}/`).test(text)) found.push(`${file} imports backends/${other}/`);
      }
    }
  }
  assertEquals(found, []);
});
