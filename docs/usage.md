# Usage

This document explains how to give the bot a task. For installation and configuration, see the [README](../README.md) and [Configuration](configuration.md).

One bot process serves many channels. Each channel has its own project folder, backend and model, and the bot runs only messages that @mention it as commands.

## Basics

- @mention the bot and write the task. Example: `@봇 테스트 돌리고 실패한 거 고쳐줘` ("@bot run the tests and fix what failed")
- The bot works in the project folder registered for each channel, and the conversation also continues per channel.
- When you attach files, the bot saves them to `.agent-uploads/` inside the project folder and uses them for the task. If you do not want them in the repository, add that folder to each project's `.gitignore`.
- A task is stopped when it runs longer than `QUERY_TIMEOUT_MINUTES` (default 10 minutes).
- A `🛑 과금 방지` ("billing protection") message means the bot stopped the task because it could cause billing. If the subscription usage limit was reached, give the task again after the reset time shown in the message. ([Billing protection](configuration.md#billing-protection))

## Command rules

- Only the form `@봇 할 일` ("@bot task") is a command. The bot does not run a message that has no mention, has only a reply notification, or uses `@everyone`.
- Only the people in `ALLOWED_USER_IDS` and the bots in `AGENT_BOT_IDS` can give commands.
- The conversation continues per channel. To start over, use `/clear`. When the conversation has grown too large, or the date has changed and the message looks like a different topic, the bot asks first ([Session questions](#session-questions)).
- If you mention the bot again while a task is running, it queues up to one message. The reply to a queued message has buttons that cancel it ([The waiting task](#the-waiting-task)).

## Channel roles

- `project`: the channel's backend (Claude or Codex) works in the registered folder.
- `manager`: uses tools that manage other channels. Tell it in plain language, for example "set the app-a channel's model to sonnet", "tell the app-a channel to run the tests", or "show me the channels that are running now".

Only one channel can be registered per folder. The manager tools change only the backend, model and effort, and can register only `project` channels. Changing auto-approve and creating a manager channel are done only with the slash commands that people use (`/auto-approve`, `/register path role:manager`).

## Slash commands (allowed users only)

| Command | Description |
|---|---|
| `/register path [role]` | Register a folder for this channel |
| `/unregister` | Remove the registration |
| `/backend value` | Backend that runs tasks (`default` means the default backend). If the actual backend changes, the model, effort and session are reset. Refused while a task is running |
| `/model value` | Model (`default` means the default value). The channel's backend validates it |
| `/effort value` | Effort (`default` means the default value) |
| `/auto-approve enabled` | Auto-approve tools |
| `/stop [target]` | Stop the running task and cancel the queued task. If a session question is open or the topic is being judged, close the question and cancel that request too. `target`: `전체` ("all", the default) or `대기만` ("only the waiting task"), which leaves the running task and an open session question alone |
| `/clear [mode]` | Reset the session. `mode`: `그냥 비우기` ("just clear", the default) or `요약하고 비우기` ("summarize and clear"). Refused while a task is running |
| `/session` | How big the channel's session is, compared with `SESSION_ASK_TOKENS`, and whether to clear it |
| `/status` | Settings and state (including the session size) |
| `/todo add text [channel] [at]` | Park work for the project as a todo, optionally run at a time ([Todos](#todos)) |
| `/todo schedule number [at] [channel]` | Set, change or clear the time a todo runs by itself |
| `/todo list [channel]` | Show the todos, with menus that run or drop one. `channel` works only in a manager channel |

## Permissions and questions

- A channel with auto-approve on proceeds without buttons.
- A channel with auto-approve off shows Allow/Deny buttons. If the task came from an agent or the manager, the bot mentions the allowed users. Only allowed users can press the buttons.
- You can answer an agent's question with a button, or by @mentioning the bot and writing the answer. A question without options is posted without buttons, and you answer it with an @mention message.
- The permission request message shows the name of the backend that made the request (for example "Codex wants to ...").

## Manager channel

In a channel with the `manager` role, you manage other channels in plain language.

- `지금 돌고 있는 채널 보여줘` ("show me the channels that are running now")
- `app-a 채널 모델을 sonnet으로 바꿔줘` ("change the app-a channel's model to sonnet")
- `app-a 채널에 테스트 돌리라고 전달해` ("tell the app-a channel to run the tests")
- `app-a 채널에 평일 08:30마다 "어제 커밋 요약해줘"를 예약해줘` ("schedule 'summarize yesterday's commits' for the app-a channel at 08:30 every weekday")

The manager sends project work to the project's channel instead of doing it itself: it matches the request to a channel with `list_channels` and sends a self-contained instruction with `dispatch_task`, then replies in one line which channel got it (a request for several projects goes to each of them). It does the work itself only for managing the bot and its channels, questions about several channels or the bot itself, and requests no channel matches. The same applies to people and agent bots. The manager's prompt starts with a line saying who sent it; when the target is unclear it asks a person, but for an agent bot (which cannot answer) it picks the best matching channel or does the work itself.

Tools the manager uses:

| Tool | What it does |
|---|---|
| `list_channels` | Folder, role, backend, model, effort, auto-approve and run state of the registered channels |
| `set_channel_config` | Change a channel's backend, model or effort (`default` means the default value) |
| `dispatch_task` | Send a task to another channel. It runs with that channel's settings, and the result is also posted in that channel |
| `stop_channel` | Stop a channel's running task and cancel its queued task |
| `register_channel` · `unregister_channel` | Register or unregister a `project` channel (the manager cannot unregister itself) |
| `add_schedule` · `list_schedules` · `remove_schedule` | Add, list and remove schedules |
| `list_todos` · `add_todo` · `run_todo` · `drop_todo` · `schedule_todo` | List the todos of one channel or of all, add one, run or drop one by its number, set or clear a todo's run time |

## The waiting task

A channel runs one task and keeps one more waiting. When a message has to wait, the bot answers `지금 작업이 끝나면 이어서 할게요.` ("I will continue when the current task ends.") with two buttons. Only allowed users can press them.

| Button | What it does |
|---|---|
| `대기 취소` ("cancel the waiting task") | Removes only the waiting task. The running task goes on. Attachments saved for the cancelled task are deleted |
| `할 일로 옮기기` ("move to the todos") | Removes the waiting task and keeps its text as a todo of the channel, to run later |

The buttons disappear when the waiting task starts or when `/stop` or a restart drops it. A press that comes too late answers `이미 시작했거나 취소된 작업이에요.` ("That task already started or was cancelled."). `/stop target:대기만` does the same as `대기 취소` when the reply has scrolled away.

## Todos

A todo is work parked for a project: an instruction you may give the agent later, or drop. Todos are kept per channel, at most 25 per channel and 4000 characters each.

- **Add**: `/todo add text:<what to do>` in the project's channel. No agent runs and no usage is spent.
- **Add with a time**: `/todo add text:<what to do> at:<when>`. `at` is `2026-12-30 09:00` or `09:00` (today, or tomorrow when it has passed), in the bot host's local time. At that time the bot pings the allowed users and runs the todo once in its channel like a task of the bot; it leaves the list. Without `at` the todo only waits.
- **Change the time**: `/todo schedule number:<n> at:<when>` sets or changes it; leave `at` empty to clear it (the todo stays on the list). The board shows `⏰ 12-30 09:00` before a timed todo. A past time is refused, and a manager channel's own todos cannot have a time.
- **Missed times**: if the bot was off, a todo runs when it starts again, up to 2 hours after its time. Later than that it does not run: the time is cleared, the todo stays, and the channel is told. The same happens (with a notice) when a task is running and another already waits, or the bot is restarting.
- **Session**: a timed todo does not ask. Like a task from an agent bot, a large session or a different subject is cleared without a summary and the channel is told; if the check itself fails, the existing session is kept.
- **See**: every channel with todos has a pinned message, the board, that the bot keeps current. It lists the todos by number and has two menus: `▶ 실행할 할 일` ("todo to run") and `🗑 지울 할 일` ("todo to drop"). `/todo list` shows the same list to you alone.
- **Run**: pick the todo in the run menu. The channel gets `▶ **할 일 실행**` ("running a todo") with the text, and the todo runs like a message from you: an idle channel may ask its session question first, and a busy channel keeps the todo waiting behind the running task. Either way it leaves the list. When a task is running and another already waits, the todo stays on the list and the bot says so.
- **Drop**: pick the todo in the drop menu.
- **Reminder**: when a task you started ends and todos remain, the bot adds one line: `📌 남은 할 일 2건` ("2 todos remain").

A project channel sees only its own todos. In a manager channel `/todo list` shows the todos of every channel grouped by project, `/todo list channel:#app-a` shows one project's todos with its menus, and `/todo add channel:#app-a text:…` adds to another project. You can also say it in plain words there, for example "show all todos" or "run todo 2 of app-a".

The board needs the bot's permission to pin messages. Without it the board is still posted and updated, only not pinned, and `/todo add` says so.

## Schedules

You create schedules in plain language in the manager channel. At the set time (local time of the computer the bot runs on, 24-hour `HH:MM`), the bot runs the prompt in that channel and mentions the allowed users when it starts. The days are `weekdays` (default), `daily`, `weekends`, or a list such as `mon,wed,fri`.

### Days a schedule skips

If you put a `holidays.txt` file in the channel's project folder, that channel's schedules do not run on the dates listed in the file (and the bot does not mention anyone).

- One date per line, in `YYYY-MM-DD` format. Anything after `#` is a comment.
- A channel without the file always runs, whatever the date. The bot code contains no list of days off.
- Dates use the local time of the computer the bot runs on.
- If you remove the date from the file within 2 hours after the scheduled time, that day's task runs.

## Session questions

Each channel keeps using one session, so as the conversation grows, the amount read for every message grows, and a question about a different topic the next day still carries all of yesterday's conversation. For this reason, before running a message in which an allowed user mentioned the bot, the bot checks two cases and asks. Tasks dispatched by the manager and messages from agent bots get the same two checks without a question (see [Bot tasks decide by themselves](#bot-tasks-decide-by-themselves)). Scheduled tasks run as they are. A message sent while the channel has a running task (a message that goes into the queue) is not asked about either.

The two questions:

- **Size**: if the session size that the backend reported in the last task is `SESSION_ASK_TOKENS` (default 100,000 tokens) or more, the bot asks right away. This check uses no tokens. Example: `대화가 약 23만 토큰 쌓였어요. 메시지를 보낼 때마다 이만큼을 다시 읽습니다.` ("The conversation has built up about 230,000 tokens. Every message reads this much again.")
- **Topic**: if the date (local time of the bot's computer) has changed since the channel's last task given by a person, and 4 hours or more have passed, the bot shows the last 3 requests and the new message to the backend's cheapest model (`haiku` for Claude, the default model for Codex) and asks whether they are the same topic. It shows the question only when the answer is that they differ. Example: `마지막 대화(12월 24일) 이후 다른 주제로 보여요.` ("This looks like a different topic from the last conversation (December 24).") followed by the beginning of the last request. This judgment runs separately without a session (its working folder is `$XDG_CACHE_HOME/agent-discord-hub/judge`, outside the bot folder, or `~/.cache/agent-discord-hub/judge` when that variable is not set) and denies all permission requests. If there is no answer within 45 seconds or the judgment fails, the bot runs the message as it is without asking.
  - The last task time and the recent requests are recorded for tasks sent by a person, by an agent bot or by the manager. Scheduled tasks do not change the record, so even in a channel where a schedule runs every day, the topic check happens on the person's first message of that day.
  - The recent requests and the judgment use only the text the person wrote. The `[첨부 파일]` ("attached files") list that the bot appends is left out. A message with only attachments is not added to the recent requests and gets no topic judgment, but it is recorded as the channel's last task given by a person (the last task time changes).

The size question comes before the topic question. Only one question is open per channel. Until the check is finished, the bot does not run another message that a person sends in the same channel. It replies `세션을 확인하는 중이에요. 잠시 후 다시 보내 주세요.` ("Checking the session. Please send it again in a moment.") while the topic is being judged, and `위 질문에 먼저 답해 주세요.` ("Please answer the question above first.") while a question is open (answering a running task's question with an @mention still works). These replies apply only to messages from people. Scheduled tasks, tasks dispatched by the manager, and messages from agent bots can start right away even while a question is open, and if you then choose `그냥 비우기`, what that task added to the session is cleared as well.

The three choices (only allowed users can press them):

| Button | Action |
|---|---|
| `이어서 진행` ("continue") | Runs with the current session as it is. If it was a size question, the bot does not ask again for `SESSION_ASK_SNOOZE_HOURS` (default 2 hours). A topic question is asked again only after the date changes the next time |
| `요약하고 비우기` | Gets one summary from the current session (without tools, about 300 words), does not post the summary (only a short notice that the session was cleared), clears the session, and then runs in a new session with the summary placed before the request. If the summary fails, the bot says so and runs with the existing session |
| `그냥 비우기` | Clears the session and runs in a new session |

If no choice is made within 30 minutes, the bot treats it as `이어서 진행`. The bot does not clear a session unless a person chooses to. If you use `/stop` while a question is open or the topic is being judged, the bot closes the question (it changes to `🛑 /stop으로 질문을 닫고 요청을 취소했어요` ("closed the question and cancelled the request with /stop") and the buttons disappear) and does not run the waiting request. The session is left as it is, and no period without asking is set. `/stop` replies `질문을 닫고 요청을 취소했어요.` ("Closed the question and cancelled the request."), and if there was also a running task, it stops that task too. The manager's `stop_channel` cancels in the same way. A channel without a project folder is not asked, and the run step reports that the folder is missing. If the task is not accepted after you choose (the queue is full or the bot is restarting), the bot replies that the chosen cleanup was not applied either. If the bot cannot post the question, it runs with the existing session and tells the channel. If the bot restarts while a question is open, that message is lost like a queued task. Send it again.

`/clear` uses the same two methods:

- `/clear` or `/clear mode:그냥 비우기` (the "just clear" mode): clears the session as before. It also deletes the recorded session size, the recent requests and any summary that was left.
- `/clear mode:요약하고 비우기` (the "summarize and clear" mode): puts a summary-only task in the channel queue. The bot clears the session without posting the summary, and the summary is then placed before the request of the next message. Refused when a task is running or there is no session to continue.

The setting values are in [Configuration](configuration.md#session-question-settings).

### Bot tasks decide by themselves

A message from an agent bot and a task dispatched by the manager to an idle channel go through the same two checks, but nobody is asked (a bot cannot press the buttons):

- **Size** over `SESSION_ASK_TOKENS`: the bot clears the session without a summary, as with `그냥 비우기`.
- **Topic** (new date, 4 hours or more idle): the subject judge runs; if it answers that the topic differs, the bot clears, as with `그냥 비우기`. Otherwise the task continues in the session.
- The channel gets one line about the choice: `🧹 세션이 커서(약 N만 토큰) 비우고 새 대화로 진행해요. (봇 요청)` or `🧹 이전 대화와 주제가 달라 새 대화로 진행해요. (봇 요청)`.
- If the judgment fails or takes longer than 45 seconds, the task runs in the existing session. While a person's question is open in the channel, a bot task decides nothing and runs as it is.

## When another bot (an agent) gives the task

- That bot's user ID must be in `AGENT_BOT_IDS` in `.env`.
- The message content must contain a real mention `<@봇ID>` (the bot's user ID). Writing only `@봇이름` ("@bot name") as text is ignored.
- The result arrives as an embed. The agent must read embeds as well as the message body.
- If the agent mentions this bot again every time it receives a result, the two bots exchange messages without end. Prevent this on the agent side.
- When approval or a question is needed, the bot mentions the people in `ALLOWED_USER_IDS` and shows buttons. In a channel with auto-approve on, it proceeds right away without approval buttons.
