# Discord bot setup

Korean: [setup-discord.KR.md](setup-discord.KR.md)

## 1. Create the application

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and choose
   **New Application**.
2. On **General Information**, copy the **Application ID**. It is `APPLICATION_ID` in `.env`.

## 2. Create the bot user

1. Open **Bot** in the sidebar.
2. Under **Token**, choose **Reset Token** and copy it. It is `DISCORD_TOKEN` in `.env`. Keep it secret.
3. Under **Privileged Gateway Intents**, turn on **Message Content Intent**. The bot reads the text of
   the messages that mention it; without this intent it sees empty messages and does nothing.

The bot uses the Guilds, Guild Messages and Message Content intents.

## 3. Invite the bot

In **OAuth2 > URL Generator** select the scopes `bot` and `applications.commands`, then these bot
permissions:

| Permission | Used for |
|---|---|
| View Channels | Seeing the channels it works in |
| Send Messages | Answers, progress, prompts |
| Embed Links | Output is sent as embeds |
| Attach Files | Long output is attached as a file |
| Read Message History | Replying to the message that gave the task |
| Use Application Commands | The slash commands |
| Pin Messages (Manage Messages on older servers) | Pinning the todo board of a channel. Optional: without it the board is posted but not pinned |

Open the generated URL, choose your server and authorize.

## 4. Collect the IDs

Turn on **Developer Mode** in Discord (User Settings > Advanced), then right-click to copy:

- your server's ID: `DISCORD_GUILD_ID`
- your own user ID, and those of anyone else who may give tasks: `ALLOWED_USER_IDS`
- the user IDs of other bots that may give tasks (optional): `AGENT_BOT_IDS`

## Next

Fill in `.env` and start the bot: [configuration.md](configuration.md).
