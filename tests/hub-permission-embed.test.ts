// tests/hub-permission-embed.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { buildPermissionEmbed, toolActionLine } from "../hub/permission-embed.ts";

Deno.test("the action line names what the common tools are about to do", () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["Bash", { command: "rm -rf build" }, "명령 실행 `rm -rf build`"],
    ["bash", { cmd: "ls" }, "명령 실행 `ls`"],
    ["Write", { file_path: "/srv/a.ts", content: "x" }, "파일 쓰기 `/srv/a.ts`"],
    ["Edit", { file_path: "/srv/b.ts" }, "파일 수정 `/srv/b.ts`"],
    ["MultiEdit", { path: "/srv/c.ts" }, "파일 수정 `/srv/c.ts`"],
    ["Write", {}, "파일 쓰기 `(경로 없음)`"],
    ["mcp__bot-manager__dispatch_task", { channel: "app-a" }, "도구 사용 **mcp__bot-manager__dispatch_task**"],
    ["WebFetch", {}, "도구 사용 **WebFetch**"],
  ];
  for (const [name, input, expected] of cases) assertEquals(toolActionLine(name, input), expected, name);
  assertEquals(toolActionLine("Bash", { command: "x".repeat(500) }), `명령 실행 \`${"x".repeat(200)}\``);
});

Deno.test("the prompt names the backend that asks and shows the input", () => {
  const data = buildPermissionEmbed("Bash", { command: "curl https://example.com" }, "Codex");
  assertEquals(data.title, "🔐 권한 요청 · Bash");
  assertEquals(data.description, "Codex: 명령 실행 `curl https://example.com`\n\n허용하려면 **Allow**, 막으려면 **Deny**를 눌러 주세요.");
  assertEquals(data.fields, [
    { name: "도구", value: "`Bash`", inline: true },
    { name: "입력", value: '```json\n{\n  "command": "curl https://example.com"\n}\n```', inline: false },
  ]);
  assertEquals(data.footer.text, "Codex이(가) 답을 기다리는 중이에요");
});

Deno.test("a long input is cut in the preview", () => {
  const data = buildPermissionEmbed("mcp__bot-manager__dispatch_task", { channel: "app-a", prompt: "y".repeat(2000) }, "Agent");
  const value = data.fields[1].value;
  assertEquals(value.endsWith("\n…(생략)\n```"), true);
  assertEquals(value.length, "```json\n".length + 800 + "\n…(생략)".length + "\n```".length);
});
