# Codex 백엔드 검증 체크리스트

Codex 백엔드는 OpenAI 계정이 없는 곳에서 만들었습니다. 계정 없이 할 수 있는 확인(자동 테스트, Codex CLI 0.180.0 실제 실행)은 끝났지만, 실제 모델 턴은 한 번도 돌려 보지 않았습니다. 이 체크리스트를 처음 한 번 돌려 보기 전까지 Codex 백엔드는 **실제 계정으로 검증되지 않은 상태**입니다.

각 단계에서 기대와 다르면, 그 작업의 `[codex]` 로그 줄을 보내 주세요. systemd로 돌린다면:

    journalctl -u agent-discord-hub --since "10 minutes ago" --no-pager | grep '\[codex\]'

그중 가장 중요한 것은 작업마다 남는 `billing state` 줄입니다. 사용량을 읽은 뒤 한 줄, 스레드가 열린 뒤 `modelProvider`를 붙여 한 줄 더 남고, `🛑 과금 방지`로 멈춘 작업도 멈추기 전에 이 줄을 남깁니다. 모양은 이렇습니다:

    [codex] <채널 ID> billing state: account=chatgpt requiresOpenaiAuth=true planType=plus planClass=personal ordinaryUsageAllowed=true credits=object hasCredits=false unlimited=false balance=0 spendControlReached=false rateLimitReachedType=null snapshotPlanType=plus primary=10 secondary=20 limitIds=[codex]
    [codex] <채널 ID> billing state: ... limitIds=[codex] modelProvider=openai

`credits=null`이면 `hasCredits`·`unlimited`·`balance`는 빠지고, 값이 응답에 없으면 `absent`, 아직 읽지 않았으면 `limits=unread`로 나옵니다. 이 줄에는 이메일, 사용자·계정 ID, 워크스페이스 이름, 토큰이 들어가지 않습니다. 그래도 다른 줄에 토큰이나 개인 정보가 보이면 지우고 보내 주세요.

## 준비

1. 봇 호스트에 Codex CLI 0.180.0을 설치합니다. 다른 버전이면 봇 로그에 경고가 한 줄 남습니다 (실패는 아님).
2. 봇을 돌리는 계정으로 `codex login`을 실행해 **ChatGPT 계정**으로 로그인합니다. API 키로 로그인하지 마세요.
   - 외부에서 토큰을 넣어 주는 로그인(`chatgptAuthTokens`)은 일부러 거절합니다. 봇은 그런 로그인을 시작하지 않고, 토큰 갱신 요청(`account/chatgptAuthTokens/refresh`)에는 오류로 답하며, 작업 중에 인증 방식이 `chatgptAuthTokens`로 바뀌면 `🛑 과금 방지`로 멈춥니다.
3. `codex login status`가 `Logged in using ChatGPT`를 보여 주는지 확인합니다. 다르게 나오면 그 출력을 그대로 보내 주세요.
4. ChatGPT 설정에서 계정에 **크레딧이 없는지** 확인합니다. 크레딧이 있으면(잔액이 0보다 크면) 봇은 Codex 작업을 `🛑 과금 방지`로 멈춥니다 (의도한 동작).
5. `CODEX_HOME`(기본 `~/.codex`)의 `config.toml`에서 아래 두 설정을 지워 둡니다.
   - `model_provider`: 봇은 스레드마다 `openai` 제공자를 지정하고, 다른 제공자가 쓰이려 하면 작업을 멈춥니다.
   - `openai_base_url`: 있으면 요청(과 로그인 토큰)이 OpenAI가 아닌 서버로 가므로, 봇은 값이 무엇이든 스레드를 열기 전에 작업을 멈춥니다 (`Codex 설정에 openai_base_url이 지정되어 있어 중단했어요`). 프로젝트 폴더의 `.codex/config.toml`에 넣은 `openai_base_url`은 Codex 0.180.0이 무시합니다 (계정 없이 확인).
6. `.env`에 `BACKENDS=claude,codex`(또는 `codex`만)를 넣고, 필요하면 `CODEX_PATH`를 지정한 뒤 봇을 재시작합니다.
   - 기대: 봇이 정상 시작합니다. `Refusing to start:`와 `codex: ...` 줄이 나오면 그 줄을 보내 주세요.
7. 테스트용 프로젝트 채널 하나에서 `/backend codex`를 실행합니다. `/auto-approve`는 꺼 둡니다.

## 확인 항목

| # | 할 일 | 기대 | 다르면 보낼 것 |
|---|---|---|---|
| 1 | `@봇 이 폴더에 어떤 파일이 있는지 한 줄로 알려줘` | 상태 메시지("⏳ ...")가 뜨고, 최종 답 하나가 새 메시지로 올라옵니다. 로그에 `billing state` 두 줄이 남고 둘째 줄이 `modelProvider=openai`로 끝납니다 | 채널에 올라온 메시지, `[codex]` 로그 줄 |
| 2 | `@봇 codex-test.txt 파일을 만들고 "codex test" 한 줄을 써줘` (프로젝트 폴더 안 파일 쓰기) | 승인 버튼 없이 파일이 생깁니다 (샌드박스 안 쓰기). 확인 뒤 파일은 지워도 됩니다 | 버튼이 떴다면 그 내용, `[codex]` 로그 줄 |
| 3 | `@봇 curl로 https://example.com 을 받아서 제목만 알려줘` (네트워크 필요) | "Codex wants to ..." 권한 요청과 Allow/Deny 버튼이 뜹니다. Allow를 누르면 작업이 계속됩니다 | 버튼이 안 떴거나 문구가 다르면 그 화면, `[codex]` 로그 줄 |
| 4 | 3과 같은 요청을 다시 하고 Deny를 누릅니다 | Codex가 다른 방법을 찾거나 할 수 없다고 답하고, 작업이 오류 없이 끝납니다 | 채널 메시지, `[codex]` 로그 줄 |
| 5 | `@봇 sleep 120 을 실행해줘`를 보낸 뒤 실행 중에 `/stop` | "작업을 중단했어요."가 뜨고 상태 메시지가 사라집니다. 몇 초 안에 끝나야 합니다 | 걸린 시간, `[codex]` 로그 줄 |
| 6 | 1번 뒤에 `@봇 방금 뭐라고 했지?` | 앞 대화를 기억하고 답합니다 (스레드 이어 가기). "새 세션으로 시작해요"가 뜨면 안 됩니다 | 채널 메시지, `[codex]` 로그 줄 |
| 7 | 매니저 채널을 `/backend codex`로 바꾸고 `@봇 채널 목록 보여줘` | 등록된 채널 목록이 답으로 옵니다. 매니저 도구에 대한 승인 버튼은 뜨지 않아야 합니다 | 버튼이 떴다면 그 내용, `[codex]` 로그 줄 |
| 8 | 테스트 채널에서 `/status` | `백엔드: Codex`와 세션 "이어 쓰는 중"이 보입니다 | `/status` 출력 |

## 마지막: 과금이 없었는지 확인

체크리스트를 마친 뒤 OpenAI 계정의 사용량·결제 화면을 엽니다 (ChatGPT 설정의 결제·크레딧 화면, 같은 계정으로 OpenAI API 플랫폼을 쓴다면 그 Usage·Billing 화면도). **크레딧이나 유료 사용량이 하나도 쓰이지 않았는지** 확인해 주세요. 봇의 점검은 과금을 막도록 만든 것이지만, 실제로 아무것도 과금되지 않았다는 증거는 이 화면뿐입니다. 무엇이든 쓰였다면 그 화면과 그 시간대의 `[codex]` 로그 줄을 보내 주세요.

모든 항목이 기대대로이고 과금도 없었다면 "Codex 체크리스트 통과"라고 알려 주세요. 그 뒤에 문서에서 "검증되지 않은 상태" 문구를 지웁니다.

## 계정 없이 확인하지 못한 것

아래는 코드가 추측으로 다루는 부분입니다. 위 항목을 돌리는 동안 이런 일이 보이면 `[codex]` 로그 줄(특히 `billing state` 줄)과 함께 알려 주세요.

- **`openai_base_url` 항목이 응답에 없는 경우**: 봇은 Codex 설정 조회 응답에 `openai_base_url` 항목이 들어 있을 때만(값은 비어 있어야 함) 작업을 실행합니다. Codex 0.180.0은 이 항목을 늘 보냅니다. Codex를 올린 뒤 모든 작업이 설정을 확인할 수 없다는 `🛑 과금 방지` 문구(`openai_base_url`)로 멈추면, 새 버전이 이 항목을 빼고 보내는 것이니 알려 주세요.
- **요금제별로 실행에 필요한 값** ([요금제 분류](configuration.KR.md#과금-방지) 참고): 아래와 다르게 와서 작업이 거절되면, 채널에 뜬 `🛑 과금 방지` 문구 전체와 그 작업의 `billing state` 줄, 그리고 ChatGPT 설정에 보이는 요금제 이름을 보내 주세요.
  - **개인 요금제**(`free`, `go`, `plus`, `pro`, `prolite`, `promax`): `account/read`에서 `requiresOpenaiAuth: true`, 계정 `type: chatgpt`. 사용량 응답의 `credits`, `spendControlReached`, `ordinaryUsageAllowed`는 null이어도 실행합니다 (null은 "알 수 없음"이지만, 로그인·제공자·요금제·크레딧을 확인한 개인 요금제에는 과금 경로가 없다고 보고 허용). `credits`가 객체로 오면 `hasCredits`, `unlimited`가 모두 false이고 `balance`가 null이거나 0이어야 하고 (0보다 크거나 숫자로 읽을 수 없으면 멈춤), `spendControlReached`가 true이거나 `ordinaryUsageAllowed`가 false이면 멈춥니다. 실제 계정에서 이 값들이 null로 오는지, 그때 과금 위험이 없는지는 확인하지 못했습니다.
  - **워크스페이스 요금제**(`team`, `business`, `enterprise`, `edu` 등 그 밖의 요금제): `credits`가 `{hasCredits: false, unlimited: false}`, `spendControlReached: false`, `ordinaryUsageAllowed: true`로 와야만 실행합니다. 하나라도 null이면 `워크스페이스 요금제(...)의 크레딧·지출 한도 상태를 확인할 수 없어 중단했어요 (...)`가 뜹니다. 실제 워크스페이스 계정이 이 값들을 늘 null로 보낸다면 그 계정에서는 Codex를 쓸 수 없으니, 이 메시지가 나오면 알려 주세요. 규칙을 바꿀지는 소유자가 정합니다.
- **사용량 버킷(`rateLimitsByLimitId`)**: 사용량 응답의 버킷마다 같은 점검을 합니다. 이 키가 응답에 없으면 멈추고, null이면 버킷 없이 실행합니다. 실행 중 사용량 알림은 `limitId`가 같은 버킷에 반영하고, `limitId`가 기본 스냅숏의 것이거나 null이거나 어느 버킷과도 맞지 않으면 기본 스냅숏에 반영합니다. 실제 계정이 어떤 버킷을 보내는지는 `billing state` 줄의 `limitIds=[...]`로 알려 주세요.
- **`ordinaryUsageAllowed`**: 포함된 사용량으로 실행해도 되는지에 대한 서버 값입니다. false이면 멈춥니다. 실제 계정에서 언제 false가 되는지는 확인하지 못했습니다.
- **모델 제공자 지정**: 스레드를 열 때 보내는 `modelProvider: "openai"`가 `config.toml`의 `model_provider`를 덮어쓰는 것은 계정 없이 0.180.0에서 확인했습니다 (`thread/start` 응답의 `modelProvider`가 `openai`). 로그인한 상태에서도 같은지는 확인하지 못했습니다. `CODEX_HOME`의 `openai_base_url`이 `config/read`에 보이는 것도 계정 없이 확인했습니다.
- **사용량 창(primary/secondary)**: 둘 중 하나는 있어야 실행합니다. 한도 근처(사용률 90~100%)에서 오는 실제 값과 `resetsAt`, `rateLimitReachedType`은 확인하지 못했습니다.
- **승인 요청의 실제 모양과 순서**: `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/permissions/requestApproval`가 언제, 어떤 순서로 오는지(3·4번 항목).
- **질문(`item/tool/requestUserInput`)**: Codex가 실제로 질문을 보내는지, 선택지 없는 질문과 비밀 질문이 어떻게 오는지.
- **MCP 도구 승인**: 매니저 도구 서버에 `default_tools_approval_mode = "approve"`를 넣었습니다. 0.180.0이 받는 값은 `auto`, `prompt`, `writes`, `approve`이고, 이름상 "묻지 않고 승인"인 `approve`를 골랐습니다. 7번에서 승인 요청(`mcpServer/elicitation/request`)이 뜨면 이 값이 틀린 것입니다.
- **MCP elicitation 승인 응답**: Allow일 때 `{action: "accept", content: {}}`로 답합니다. Codex가 이 응답을 받아들이는지 확인하지 못했습니다.
- **세션 이어 가기 실패 문구**: 없는 스레드를 이어 가려 하면 0.180.0은 `no rollout found for thread id <id>` 오류를 줍니다 (계정 없이 확인). 실제로 저장된 대화를 잃었을 때도 같은지는 확인하지 못했습니다. 봇은 문구와 상관없이 `thread/resume` 오류면 새 세션으로 다시 시작합니다.
- **ChatGPT 로그인 시 `codex login status` 출력**: 로그아웃 상태 출력(`Not logged in`, 종료 코드 1)은 확인했습니다. 로그인 상태 문구 `Logged in using ChatGPT`는 실행 파일 안의 문자열에서 찾은 것이고 실제 출력은 보지 못했습니다 (준비 3번).
- **`--forced-login-method chatgpt`**: 봇은 app-server를 이 옵션으로 띄웁니다. 로그아웃 상태에서는 차이가 없었고, 로그인 상태에서의 효과는 확인하지 못했습니다.
