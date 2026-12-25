// tests/claude-query-abort.test.ts
// /stop must kill the CLI process even when it is silent (e.g. a shell command that never returns).
import { assert, assertEquals } from "jsr:@std/assert@1";
import { runClaude } from "../backends/claude/query.ts";

async function waitFor(check: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

Deno.test({
  name: "abort kills a silent CLI process and ends the query",
  // the SDK keeps its own process listeners and kill timers
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const dir = await Deno.makeTempDir();
    const pidFile = `${dir}/pid`;
    // Stand-in for the CLI that never prints anything.
    await Deno.writeTextFile(`${dir}/claude`, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`);
    await Deno.chmod(`${dir}/claude`, 0o755);

    const readPid = () => {
      try {
        return Number(Deno.readTextFileSync(pidFile).trim());
      } catch {
        return 0;
      }
    };
    const alive = (pid: number) => {
      try {
        return !/^State:\s+Z/m.test(Deno.readTextFileSync(`/proc/${pid}/status`));
      } catch {
        return false;
      }
    };

    const controller = new AbortController();
    let settled = false;
    const run = runClaude({
      workDir: dir,
      prompt: "hi",
      controller,
      timeoutMs: null,
      executable: `${dir}/claude`,
      onSdkMessage: () => {},
    }).finally(() => settled = true);
    run.catch(() => {});

    try {
      assert(await waitFor(() => readPid() > 0), "stand-in CLI did not start");
      controller.abort();
      assert(await waitFor(() => settled), "query is still running after abort");
      assertEquals((await run).cancelled, true);
      assert(await waitFor(() => !alive(readPid())), "CLI process survived abort");
    } finally {
      const pid = readPid();
      if (pid && alive(pid)) Deno.kill(pid, "SIGKILL");
      await Deno.remove(dir, { recursive: true });
    }
  },
});
