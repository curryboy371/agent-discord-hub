// tests/hub-env-file.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { loadEnvFile, parseEnvText } from "../hub/env-file.ts";

Deno.test(".env parsing: quotes, escapes, comments and skipped lines", () => {
  const parsed = parseEnvText([
    "# a comment",
    "",
    "PLAIN=abc",
    "SPACED = value with spaces   ",
    "TRAILING=abc # note",
    "HASH_INSIDE=a#b",
    'DOUBLE="line1\\nline2 \\"q\\" \\\\"',
    "SINGLE='raw \\n # kept'",
    "export EXPORTED=1",
    "CRLF=yes\r",
    "EMPTY=",
    "not a pair",
    "1BAD=x",
  ].join("\n"));
  assertEquals(Object.fromEntries(parsed), {
    PLAIN: "abc",
    SPACED: "value with spaces",
    TRAILING: "abc",
    HASH_INSIDE: "a#b",
    DOUBLE: 'line1\nline2 "q" \\',
    SINGLE: "raw \\n # kept",
    EXPORTED: "1",
    CRLF: "yes",
    EMPTY: "",
  });
});

Deno.test("loading keeps variables that are already set and skips empty values", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${dir}/.env`, "ENVFILE_TEST_NEW=from-file\nENVFILE_TEST_SET=from-file\nENVFILE_TEST_EMPTY=\n");
    Deno.env.set("ENVFILE_TEST_SET", "from-env");
    await loadEnvFile(`${dir}/.env`);
    assertEquals(
      [Deno.env.get("ENVFILE_TEST_NEW"), Deno.env.get("ENVFILE_TEST_SET"), Deno.env.get("ENVFILE_TEST_EMPTY")],
      ["from-file", "from-env", undefined],
    );
    // a missing file is not an error
    await loadEnvFile(`${dir}/missing.env`);
  } finally {
    for (const k of ["ENVFILE_TEST_NEW", "ENVFILE_TEST_SET"]) Deno.env.delete(k);
    await Deno.remove(dir, { recursive: true });
  }
});
