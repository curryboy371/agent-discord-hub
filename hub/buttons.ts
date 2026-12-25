// hub/buttons.ts
// Handles the "expand" buttons that discord/channel-post.ts attaches to cut output.
import { AttachmentBuilder, type ButtonInteraction } from "discord.js";
import { Buffer } from "node:buffer";
import { fullTexts } from "../discord/agent-posts.ts";

const INLINE_LIMIT = 1900;

export async function handleExpandButton(i: ButtonInteraction, allowedUserIds: ReadonlySet<string>): Promise<boolean> {
  if (!i.customId.startsWith("expand:")) return false;
  if (!allowedUserIds.has(i.user.id)) {
    await i.reply({ content: "허용된 사용자만 볼 수 있어요.", ephemeral: true });
    return true;
  }
  const full = fullTexts.get(i.customId.slice("expand:".length));
  if (!full) {
    await i.reply({ content: "전체 내용이 더 이상 남아 있지 않아요.", ephemeral: true });
  } else if (full.length <= INLINE_LIMIT) {
    await i.reply({ content: "```\n" + full + "\n```", ephemeral: true });
  } else {
    const file = new AttachmentBuilder(Buffer.from(full, "utf8"), { name: "full-output.txt" });
    await i.reply({ content: "전체 내용을 파일로 첨부했어요.", files: [file], ephemeral: true });
  }
  return true;
}
