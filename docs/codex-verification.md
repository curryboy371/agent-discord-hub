# Codex backend verification checklist

The Codex backend was built in a place without an OpenAI account. The checks that can be done without an account (automated tests, real runs of Codex CLI 0.180.0) are finished, but a real model turn has never been run. Until this checklist has been run once, the Codex backend is **not verified with a real account**.

If a step differs from what is expected, send the `[codex]` log lines of that task. If you run the bot with systemd:

    journalctl -u agent-discord-hub --since "10 minutes ago" --no-pager | grep '\[codex\]'

The most important of these is the `billing state` line written for every task. One line is written after the usage is read and one more, with `modelProvider` added, after the thread opens. A task stopped with `🛑 과금 방지` ("billing protection") also writes this line before it stops. It looks like this (`<채널 ID>` is the channel ID):

    [codex] <채널 ID> billing state: account=chatgpt requiresOpenaiAuth=true planType=plus planClass=personal ordinaryUsageAllowed=true credits=object hasCredits=false unlimited=false balance=0 spendControlReached=false rateLimitReachedType=null snapshotPlanType=plus primary=10 secondary=20 limitIds=[codex]
    [codex] <채널 ID> billing state: ... limitIds=[codex] modelProvider=openai

When `credits=null`, `hasCredits`, `unlimited` and `balance` are left out. A value that is not in the response appears as `absent`, and usage that has not been read yet appears as `limits=unread`. This line does not contain an email address, user or account IDs, the workspace name, or tokens. If you still see a token or personal information in another line, remove it before sending.

## Preparation

1. Install Codex CLI 0.180.0 on the bot host. With a different version, the bot log gets one warning line (it is not a failure).
2. Run `codex login` as the account that runs the bot and log in with a **ChatGPT account**. Do not log in with an API key.
   - A login where tokens are supplied from outside (`chatgptAuthTokens`) is refused on purpose. The bot does not start such a login, answers a token refresh request (`account/chatgptAuthTokens/refresh`) with an error, and stops with `🛑 과금 방지` if the authentication method changes to `chatgptAuthTokens` during a task.
3. Check that `codex login status` shows `Logged in using ChatGPT`. If it shows something else, send that output as it is.
4. In the ChatGPT settings, check that the account has **no credits**. If it has credits (a balance greater than 0), the bot stops Codex tasks with `🛑 과금 방지` (this is intended).
5. Remove the two settings below from `config.toml` in `CODEX_HOME` (default `~/.codex`).
   - `model_provider`: the bot sets the `openai` provider for every thread and stops the task if another provider is about to be used.
   - `openai_base_url`: if it is present, requests (and the login token) go to a server other than OpenAI, so the bot stops the task before opening a thread, whatever the value is (`Codex 설정에 openai_base_url이 지정되어 있어 중단했어요` ("Stopped because openai_base_url is set in the Codex configuration")). Codex 0.180.0 ignores an `openai_base_url` placed in `.codex/config.toml` in the project folder (checked without an account).
6. Put `BACKENDS=claude,codex` (or only `codex`) in `.env`, set `CODEX_PATH` if needed, and restart the bot.
   - Expected: the bot starts normally. If `Refusing to start:` and `codex: ...` lines appear, send those lines.
7. In one test project channel, run `/backend codex`. Leave `/auto-approve` off.

## Checks

| # | What to do | Expected | What to send if it differs |
|---|---|---|---|
| 1 | `@봇 이 폴더에 어떤 파일이 있는지 한 줄로 알려줘` ("@bot tell me in one line what files are in this folder") | A status message ("⏳ ...") appears, and one final answer is posted as a new message. The log has two `billing state` lines, and the second ends with `modelProvider=openai` | The messages posted in the channel, the `[codex]` log lines |
| 2 | `@봇 codex-test.txt 파일을 만들고 "codex test" 한 줄을 써줘` ("@bot create the file codex-test.txt and write the single line 'codex test'") (writing a file inside the project folder) | The file is created without an approval button (a write inside the sandbox). You can delete the file after checking | If a button appeared, its content, the `[codex]` log lines |
| 3 | `@봇 curl로 https://example.com 을 받아서 제목만 알려줘` ("@bot fetch https://example.com with curl and tell me only the title") (needs the network) | A "Codex wants to ..." permission request and Allow/Deny buttons appear. When you press Allow, the task continues | If no button appeared or the wording differs, that screen, the `[codex]` log lines |
| 4 | Make the same request as in 3 again and press Deny | Codex finds another way or answers that it cannot do it, and the task ends without an error | The channel messages, the `[codex]` log lines |
| 5 | Send `@봇 sleep 120 을 실행해줘` ("@bot run sleep 120"), then use `/stop` while it is running | "작업을 중단했어요." ("The task was stopped.") appears and the status message disappears. It must finish within a few seconds | The time it took, the `[codex]` log lines |
| 6 | After check 1, `@봇 방금 뭐라고 했지?` ("@bot what did you just say?") | It remembers the earlier conversation and answers (thread continuation). "새 세션으로 시작해요" ("Starting a new session") must not appear | The channel messages, the `[codex]` log lines |
| 7 | Change the manager channel with `/backend codex` and send `@봇 채널 목록 보여줘` ("@bot show the channel list") | The list of registered channels comes as the answer. No approval button for the manager tools should appear | If a button appeared, its content, the `[codex]` log lines |
| 8 | `/status` in the test channel | `백엔드: Codex` ("Backend: Codex") and the session state "이어 쓰는 중" ("continuing") are shown | The `/status` output |

## Last: confirm that nothing was billed

After finishing the checklist, open the usage and billing screens of the OpenAI account (the billing and credits screen in the ChatGPT settings, and if you use the OpenAI API platform with the same account, its Usage and Billing screens too). Confirm that **no credits or paid usage were used at all**. The bot's checks are built to prevent billing, but this screen is the only evidence that nothing was actually billed. If anything was used, send that screen and the `[codex]` log lines from that time.

If every item was as expected and nothing was billed, report "Codex checklist passed". After that, the "not verified" wording is removed from the documents.

## What could not be checked without an account

The items below are parts that the code handles by guessing. If you see any of these while running the checks above, report it together with the `[codex]` log lines (especially the `billing state` lines).

- **The `openai_base_url` entry is missing from the response**: the bot runs a task only when the Codex configuration read response contains the `openai_base_url` entry (its value must be empty). Codex 0.180.0 always sends this entry. If, after you upgrade Codex, every task stops with the `🛑 과금 방지` message saying that the configuration could not be confirmed (`openai_base_url`), the new version is leaving this entry out, so report it.
- **Values each plan needs in order to run** (see [Plan classification](configuration.md#billing-protection)): if they arrive differently from below and a task is refused, send the full `🛑 과금 방지` text shown in the channel, the `billing state` line of that task, and the plan name shown in the ChatGPT settings.
  - **Personal plans** (`free`, `go`, `plus`, `pro`, `prolite`, `promax`): `requiresOpenaiAuth: true` and account `type: chatgpt` from `account/read`. The task runs even when `credits`, `spendControlReached` and `ordinaryUsageAllowed` in the usage response are null (null means "unknown", but a personal plan whose login, provider, plan and credits have been checked is considered to have no billing path, so it is allowed). When `credits` arrives as an object, `hasCredits` and `unlimited` must both be false and `balance` must be null or 0 (the bot stops if it is greater than 0 or cannot be read as a number), and the bot stops if `spendControlReached` is true or `ordinaryUsageAllowed` is false. Whether these values arrive as null on a real account, and whether there is no billing risk in that case, has not been checked.
  - **Workspace plans** (`team`, `business`, `enterprise`, `edu` and the other remaining plans): the task runs only when `credits` arrives as `{hasCredits: false, unlimited: false}` together with `spendControlReached: false` and `ordinaryUsageAllowed: true`. If any of them is null, `워크스페이스 요금제(...)의 크레딧·지출 한도 상태를 확인할 수 없어 중단했어요 (...)` ("Stopped because the credit and spend limit state of the workspace plan (...) cannot be confirmed (...)") appears. If a real workspace account always sends these values as null, Codex cannot be used on that account, so report it when this message appears. The owner decides whether to change the rule.
- **Usage buckets (`rateLimitsByLimitId`)**: the same checks are applied to every bucket in the usage response. If this key is missing from the response, the bot stops. If it is null, the bot runs without buckets. A usage notification during a run is applied to the bucket with the same `limitId`, and it is applied to the default snapshot when its `limitId` is that of the default snapshot, is null, or matches no bucket. Report which buckets a real account sends, using `limitIds=[...]` in the `billing state` line.
- **`ordinaryUsageAllowed`**: the server value for whether the task may run on included usage. The bot stops when it is false. When it becomes false on a real account has not been checked.
- **Model provider setting**: it was checked on 0.180.0 without an account that `modelProvider: "openai"`, sent when a thread is opened, overrides `model_provider` in `config.toml` (`modelProvider` in the `thread/start` response is `openai`). Whether the same holds while logged in has not been checked. It was also checked without an account that `openai_base_url` in `CODEX_HOME` is visible in `config/read`.
- **Usage windows (primary/secondary)**: at least one of the two must be present for a task to run. The real values near the limit (90 to 100% used), `resetsAt` and `rateLimitReachedType` have not been checked.
- **Real shape and order of approval requests**: when and in what order `item/commandExecution/requestApproval`, `item/fileChange/requestApproval` and `item/permissions/requestApproval` arrive (checks 3 and 4).
- **Questions (`item/tool/requestUserInput`)**: whether Codex really sends questions, and how questions without options and secret questions arrive.
- **MCP tool approval**: `default_tools_approval_mode = "approve"` is set on the manager tool server. The values that 0.180.0 accepts are `auto`, `prompt`, `writes` and `approve`, and `approve` was chosen because its name suggests "approve without asking". If an approval request (`mcpServer/elicitation/request`) appears in check 7, this value is wrong.
- **MCP elicitation approval response**: for Allow, the bot answers with `{action: "accept", content: {}}`. Whether Codex accepts this response has not been checked.
- **Wording when session continuation fails**: when the bot tries to continue a thread that does not exist, 0.180.0 returns the error `no rollout found for thread id <id>` (checked without an account). Whether the error is the same when a stored conversation has really been lost has not been checked. Whatever the wording, the bot starts again in a new session on a `thread/resume` error.
- **`codex login status` output with a ChatGPT login**: the logged-out output (`Not logged in`, exit code 1) was checked. The logged-in text `Logged in using ChatGPT` was found among the strings inside the executable, and the real output has not been seen (Preparation step 3).
- **`--forced-login-method chatgpt`**: the bot starts the app-server with this option. It made no difference in the logged-out state, and its effect in the logged-in state has not been checked.
