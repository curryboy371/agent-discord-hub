// tests/codex-process.test.ts
import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import { childEnv, spawnAppServer } from "../backends/codex/process.ts";

Deno.test("the child environment never holds a per-use billing key", () => {
  assertEquals(
    childEnv({ HOME: "/home/u", OPENAI_API_KEY: "sk-x", CODEX_API_KEY: "c-x" }, { BOT_MANAGER_MCP_TOKEN: "t" }),
    { HOME: "/home/u", BOT_MANAGER_MCP_TOKEN: "t" },
  );
  assertEquals(childEnv({}, { OPENAI_API_KEY: "sk-x" }), {});
});

Deno.test("the child environment drops the bot token and every OpenAI, Azure OpenAI, Anthropic and Codex variable but CODEX_HOME", () => {
  const env = childEnv({
    PATH: "/usr/bin",
    HOME: "/home/u",
    SSH_AUTH_SOCK: "/tmp/ssh",
    GIT_AUTHOR_NAME: "u",
    DISCORD_TOKEN: "d",
    OPENAI_BASE_URL: "https://x",
    OPENAI_API_KEY: "sk",
    OPENAI_ORG_ID: "o",
    AZURE_OPENAI_API_KEY: "az",
    ANTHROPIC_API_KEY: "an",
    CODEX_API_KEY: "c",
    CODEX_PATH: "/usr/bin/codex",
    CODEX_HOME: "/home/u/.codex",
  }, { BOT_MANAGER_MCP_TOKEN: "t", OPENAI_API_KEY: "again" });
  assertEquals(env, {
    PATH: "/usr/bin",
    HOME: "/home/u",
    SSH_AUTH_SOCK: "/tmp/ssh",
    GIT_AUTHOR_NAME: "u",
    CODEX_HOME: "/home/u/.codex",
    BOT_MANAGER_MCP_TOKEN: "t",
  });
});

Deno.test("a missing executable is reported with CODEX_PATH", () => {
  assertThrows(
    () => spawnAppServer({ codexPath: "/nonexistent/codex", baseEnv: {} }),
    Error,
    "Codex CLI not found: /nonexistent/codex (set CODEX_PATH)",
  );
});

Deno.test("stop() sends SIGTERM to a process that does not end when stdin closes, and keeps the stderr tail", async () => {
  const dir = await Deno.makeTempDir({ prefix: "codex-process-" });
  const script = `${dir}/fake-codex`;
  // ignores its arguments and stdin, like a hung app-server
  await Deno.writeTextFile(script, "#!/bin/sh\nprintf '\\033[31mERROR\\033[0m stuck\\n' >&2\nexec sleep 30\n");
  await Deno.chmod(script, 0o755);
  try {
    const proc = spawnAppServer({ codexPath: script, baseEnv: { PATH: Deno.env.get("PATH") ?? "" } });
    await proc.stdin.close();
    const startedAt = Date.now();
    await proc.stop(100);
    assertEquals(await proc.exited, { code: 143, signal: "SIGTERM" });
    assertEquals(Date.now() - startedAt < 5000, true);
    assertEquals(proc.stderrTail(), "ERROR stuck");
    await proc.stdout.cancel();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("stop() sends SIGKILL to a process that ignores SIGTERM", async () => {
  const dir = await Deno.makeTempDir({ prefix: "codex-process-" });
  const script = `${dir}/fake-codex`;
  // an ignored signal stays ignored across exec
  await Deno.writeTextFile(script, "#!/bin/sh\ntrap '' TERM\nexec sleep 30\n");
  await Deno.chmod(script, 0o755);
  try {
    const proc = spawnAppServer({ codexPath: script, baseEnv: { PATH: Deno.env.get("PATH") ?? "" } });
    await proc.stdin.close();
    const startedAt = Date.now();
    await proc.stop(100);
    assertEquals(await proc.exited, { code: 137, signal: "SIGKILL" });
    const took = Date.now() - startedAt;
    assertEquals(took >= 3000 && took < 6000, true, `took ${took} ms`);
    await proc.stdout.cancel();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("stop() does not wait for a background child that holds stderr open", async () => {
  const dir = await Deno.makeTempDir({ prefix: "codex-process-" });
  const script = `${dir}/fake-codex`;
  // leaves a grandchild with the stderr pipe (stdout goes to /dev/null) and exits
  await Deno.writeTextFile(script, `#!/bin/sh\necho starting >&2\nsleep 30 >/dev/null </dev/null &\necho $! > ${dir}/pid\nexit 0\n`);
  await Deno.chmod(script, 0o755);
  try {
    const proc = spawnAppServer({ codexPath: script, baseEnv: { PATH: Deno.env.get("PATH") ?? "" } });
    await proc.stdin.close();
    await proc.exited;
    const startedAt = Date.now();
    await proc.stop(100);
    const took = Date.now() - startedAt;
    assertEquals(took < 2000, true, `took ${took} ms`);
    assertEquals(proc.stderrTail(), "starting");
    await proc.stdout.cancel();
  } finally {
    const pid = Number((await Deno.readTextFile(`${dir}/pid`).catch(() => "")).trim());
    if (pid > 0) {
      try {
        Deno.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    await Deno.remove(dir, { recursive: true });
  }
});
