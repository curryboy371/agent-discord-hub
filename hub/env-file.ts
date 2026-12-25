// hub/env-file.ts
// Reads KEY=value pairs from ./.env into the environment; a variable that is already set wins.

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;
const DOUBLE_QUOTE_ESCAPES: Record<string, string> = { n: "\n", '"': '"', "\\": "\\" };

/** The value part of a line: quotes removed, `\n` `\"` `\\` decoded in double quotes, ` #` comments dropped. */
function parseValue(raw: string): string {
  const quote = raw[0];
  if ((quote === '"' || quote === "'") && raw.length >= 2 && raw.endsWith(quote)) {
    const inner = raw.slice(1, -1);
    return quote === "'" ? inner : inner.replace(/\\([n"\\])/g, (_, c: string) => DOUBLE_QUOTE_ESCAPES[c]);
  }
  const comment = raw.search(/\s#/);
  return (comment === -1 ? raw : raw.slice(0, comment)).trim();
}

/** Parses .env text. Blank lines, `#` lines and lines that are not KEY=value are skipped. */
export function parseEnvText(source: string): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    const match = LINE.exec(line);
    if (match) pairs.set(match[1], parseValue(match[2]));
  }
  return pairs;
}

/** Loads ./.env when it exists. Empty values and variables already in the environment are left alone. */
export async function loadEnvFile(path = `${Deno.cwd()}/.env`): Promise<void> {
  let source: string;
  try {
    source = await Deno.readTextFile(path);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) console.warn(`Could not read ${path}:`, err instanceof Error ? err.message : err);
    return;
  }
  for (const [key, value] of parseEnvText(source)) {
    if (value !== "" && !Deno.env.get(key)) Deno.env.set(key, value);
  }
  console.log(`✓ Settings read from ${path}`);
}
