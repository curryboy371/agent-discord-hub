// hub/permission-embed.ts
// What the permission prompt shows: who asks, what the tool is about to do, and its input.

/** The input JSON shown in the prompt is cut to this many characters. */
const PREVIEW_CHARS = 800;
const CUT_MARK = "\n…(생략)";

export interface PermissionEmbedData {
  color: number;
  title: string;
  description: string;
  fields: Array<{ name: string; value: string; inline: boolean }>;
  footer: { text: string };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** One line on what the tool will do, for the tools people see most; other tools by name. */
export function toolActionLine(toolName: string, input: Record<string, unknown>): string {
  const target = text(input.file_path) ?? text(input.path) ?? "(경로 없음)";
  switch (toolName.toLowerCase()) {
    case "bash": {
      const command = [...(text(input.command) ?? text(input.cmd) ?? "")].slice(0, 200).join("");
      return `명령 실행 \`${command}\``;
    }
    case "write":
    case "createfile":
      return `파일 쓰기 \`${target}\``;
    case "edit":
    case "multiedit":
      return `파일 수정 \`${target}\``;
    default:
      return `도구 사용 **${toolName}**`;
  }
}

function inputPreview(input: Record<string, unknown>): string {
  const json = JSON.stringify(input, null, 2);
  return json.length > PREVIEW_CHARS ? json.slice(0, PREVIEW_CHARS) + CUT_MARK : json;
}

/** `label` is the backend's name, shown as the one asking. */
export function buildPermissionEmbed(toolName: string, input: Record<string, unknown>, label: string): PermissionEmbedData {
  return {
    color: 0xe67e22,
    title: `🔐 권한 요청 · ${toolName}`,
    description: `${label}: ${toolActionLine(toolName, input)}\n\n허용하려면 **Allow**, 막으려면 **Deny**를 눌러 주세요.`,
    fields: [
      { name: "도구", value: `\`${toolName}\``, inline: true },
      { name: "입력", value: "```json\n" + inputPreview(input) + "\n```", inline: false },
    ],
    footer: { text: `${label}이(가) 답을 기다리는 중이에요` },
  };
}
