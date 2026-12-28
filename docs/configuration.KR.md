# 설정

`.env` 파일의 값과, 백엔드·과금 방지 규칙을 설명합니다. 사용법은 [사용법](usage.KR.md)을 보세요.

## 시작

1. `.env.example`을 `.env`로 복사하고 값을 채웁니다.
2. Discord 개발자 포털에서 봇의 **Message Content Intent**를 켭니다. ([Discord 봇 만들기](setup-discord.KR.md))
3. `deno task start`

서비스(systemd 등)로 돌릴 때는 `WorkingDirectory`를 저장소 폴더로 지정하세요. `.env`와 기본 레지스트리 경로가 현재 작업 폴더 기준 상대 경로입니다. 유닛 예시는 [`deploy/agent-discord-hub.service`](../deploy/agent-discord-hub.service)에 있습니다.

## 환경 변수

필수:

| 변수 | 뜻 |
|---|---|
| `DISCORD_TOKEN` | 봇 토큰 |
| `APPLICATION_ID` | Discord 애플리케이션 ID |
| `DISCORD_GUILD_ID` | 봇이 일하는 서버 ID |
| `ALLOWED_USER_IDS` | 봇에게 시킬 수 있는 사람의 사용자 ID (쉼표로 구분, 하나 이상) |
| `BASE_PROJECT_DIR` | 프로젝트 폴더들이 있어야 하는 상위 폴더 (절대 경로, 안쪽의 심볼릭 링크는 허용) |

선택:

| 변수 | 기본값 | 뜻 |
|---|---|---|
| `AGENT_BOT_IDS` | 없음 | 봇에게 시킬 수 있는 다른 에이전트 봇의 사용자 ID (쉼표로 구분) |
| `BACKENDS` | `claude` | 켤 백엔드 (쉼표로 구분). 지원: `claude`, `codex` |
| `DEFAULT_BACKEND` | `BACKENDS`의 첫 항목 | 백엔드를 지정하지 않은 채널이 쓰는 백엔드 |
| `CLAUDE_MODEL` · `CLAUDE_EFFORT` | Claude 기본값 | 모델·effort를 정하지 않은 채널의 Claude 기본값 |
| `CODEX_PATH` | `codex` | Codex CLI 실행 파일 |
| `CODEX_MODEL` · `CODEX_EFFORT` | Codex 기본값 | 모델·effort를 정하지 않은 채널의 Codex 기본값 |
| `QUERY_TIMEOUT_MINUTES` | `10` | 작업 하나의 시간 제한(분). `0`이면 제한 없음 |
| `REGISTRY_DB_PATH` | `.bot-data/registry.db` | 채널 레지스트리(SQLite) 위치 |
| `SESSION_ASK_TOKENS` · `SESSION_ASK_SNOOZE_HOURS` · `SESSION_TOPIC_CHECK` | 아래 참고 | [세션 정리 질문 설정](#세션-정리-질문-설정) |
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` · `CLAUDE_CODE_MCP_STARTUP_WAIT_MS` | 아래 참고 | [Claude 토큰 절약 설정](#claude-토큰-절약-설정) |

백엔드마다 자기 변수만 읽습니다. 꺼진 백엔드의 변수는 읽지도 검사하지도 않습니다.

## 백엔드

작업을 실행하는 엔진을 백엔드라고 합니다. `claude`(Claude Code)와 `codex`(OpenAI Codex CLI)가 있습니다.

- `.env`의 `BACKENDS`에 켤 백엔드를 쉼표로 적습니다 (기본 `claude`). `DEFAULT_BACKEND`는 백엔드를 지정하지 않은 채널이 쓰는 값입니다 (기본은 `BACKENDS`의 첫 항목).
- 채널마다 `/backend`로 바꿉니다. 세션은 만든 백엔드만 이어 가므로, 백엔드가 바뀌면 새 대화로 시작합니다.
- 시작할 때 켜진 백엔드마다 로그인과 과금 설정을 점검하고, 문제가 있으면 봇이 시작하지 않습니다.

## Codex 백엔드

ChatGPT 구독으로 GPT 모델을 쓰는 백엔드입니다. Claude Code 설치나 로그인 없이도 `BACKENDS=codex`만으로 봇을 띄울 수 있습니다.

- 준비: 봇 호스트에 Codex CLI(0.180.0에서 검증)를 설치하고 `codex login`으로 **ChatGPT 계정**에 로그인합니다. `codex login status`가 `Logged in using ChatGPT`를 보여야 합니다.
- 설정: `BACKENDS`에 `codex`를 넣습니다. `CODEX_PATH`(기본 `codex`)는 실행 파일 경로, `CODEX_MODEL`·`CODEX_EFFORT`는 모델·effort를 정하지 않은 채널의 기본값입니다 (비우면 Codex 기본값).
- 시작할 때 Codex의 모델 목록을 읽어 `/model`·`/effort` 값을 검사합니다. 목록을 못 읽으면 소문자·숫자·`.`·`-`·`_`로 된 모델 이름은 받아 두고, 잘못된 이름은 실행할 때 Codex가 거절합니다.
- 작업마다 `codex app-server` 프로세스를 하나 띄우고 작업이 끝나면 닫습니다. 대화(스레드)는 다음 메시지에서 이어집니다.
- 지침 파일: Codex는 프로젝트 폴더의 `AGENTS.md`를 읽고, `AGENTS.md`가 없으면 `CLAUDE.md`를 대신 읽습니다.
- 권한: 명령은 Codex 샌드박스 안에서 돕니다. 프로젝트 폴더와 `/tmp`에만 쓸 수 있고 네트워크는 막혀 있습니다. 그 밖이 필요할 때만 승인 요청이 오므로, 자동 승인이 꺼진 채널에서도 샌드박스 안의 명령은 묻지 않고 실행합니다 (Claude와 다른 점).
- 비밀 값을 묻는 질문(`isSecret`)은 디스코드에 띄우지 않고 빈 답으로 넘깁니다.
- 매니저 채널: Codex에서도 같은 매니저 도구를 씁니다. 봇이 `127.0.0.1`의 임의 포트에 로컬 MCP 서버를 띄우고 작업마다 토큰을 따로 발급합니다. 이 도구들은 승인을 묻지 않습니다.
- 아직 실제 OpenAI 계정으로 검증하지 않았습니다. 계정이 있는 설치에서 [Codex 검증 체크리스트](codex-verification.KR.md)를 먼저 돌려 주세요.

## 세션 정리 질문 설정

동작은 [사용법의 세션 정리 질문](usage.KR.md#세션-정리-질문)에 있습니다.

| 변수 | 기본값 | 뜻 |
|---|---|---|
| `SESSION_ASK_TOKENS` | `100000` | 크기 질문을 띄우는 세션 크기(토큰). `0`이면 끔. 아주 낮은 값(1~9999, 새 세션 자체 크기보다 작음)이면 메시지마다 묻습니다 (시작할 때 경고 로그) |
| `SESSION_ASK_SNOOZE_HOURS` | `2` | `이어서 진행` 뒤 크기 질문을 쉬는 시간 (0~8760). `0`이면 쉬지 않고 다음 메시지에서 다시 묻습니다 |
| `SESSION_TOPIC_CHECK` | `on` | `off`면 주제 확인을 끔 |

기본값은 사용량 한도가 작은 요금제(예: Claude Pro)를 기준으로 잡았습니다. 프롬프트 캐시가 식은 뒤에는 메시지마다 세션 전체를 다시 읽기 때문에, 세션이 클수록 한도가 빨리 줄어듭니다. 새 세션은 아무 일도 하기 전에 이미 2만 5천~6만 5천 토큰쯤입니다(지침 파일, 플러그인, 도구 설명). `/clear` 직후 `/status`에 보이는 크기보다 `SESSION_ASK_TOKENS`를 충분히 크게 두세요. 한도가 넉넉한 요금제라면 값을 올려도 됩니다.

기능을 끄려면 `SESSION_ASK_TOKENS=0`과 `SESSION_TOPIC_CHECK=off`를 함께 설정합니다. 그러면 판단 작업도 질문도 없고, 메시지는 예전과 똑같이 실행됩니다. 이때도 `/clear mode:요약하고 비우기`는 쓸 수 있습니다. `/status`의 `세션 크기` 줄은 백엔드가 크기를 알려 준 뒤부터 표시됩니다 (그 전에는 `알 수 없음`). 판단과 요약도 채널의 백엔드로 실행하므로 과금 방지 점검이 똑같이 적용됩니다.

## Claude 토큰 절약 설정

봇은 자기 환경 변수를 Claude Code에 그대로 넘기고, `.env`에 없으면 Claude Code 변수 두 개를 직접 설정합니다. 봇이 실행하는 작업에만 적용되고, 터미널이나 편집기에서 쓰는 Claude Code에는 적용되지 않습니다.

| 변수 | 기본값 | 뜻 |
|---|---|---|
| `CLAUDE_CODE_AUTO_COMPACT_WINDOW` | `200000` | Claude Code가 세션을 스스로 요약하는 크기(토큰). 최소 `100000`. 없으면 세션이 모델의 전체 창(최대 100만 토큰)까지 커지고, 요청마다 세션 전체를 다시 읽습니다 |
| `CLAUDE_CODE_MCP_STARTUP_WAIT_MS` | `10000` | 작업이 첫 턴 전에 MCP 서버를 기다리는 최대 시간(밀리초). 메시지마다 새 프로세스가 뜨는데, 첫 턴 뒤에 연결된 서버는 메시지마다 도구 목록과 안내문을 세션에 다시 넣습니다(서버 9개인 설치에서 약 9,000 토큰). 그 설치에서 기다리는 시간은 메시지당 약 1초였습니다. `0`이면 기다리지 않습니다 |

둘 다 Claude Code 2.1.353으로 실제로 확인했습니다. 기다리게 하면 같은 세션의 두 번째, 세 번째 메시지에 도구 목록이 다시 들어가지 않았고, 창을 `100000`으로 두면 17만 토큰 세션이 다음 메시지에서 요약됐으며 세션 ID는 그대로였습니다.

## 과금 방지

모든 백엔드는 구독 로그인으로만 실행하고, 사용량 단위 과금은 하지 않습니다. 과금 상태를 확인할 수 없으면 작업을 멈춥니다. 이 점검을 끄는 설정은 없습니다.

### Claude

- `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`/`VERTEX`/`FOUNDRY`가 설정돼 있으면 봇이 시작하지 않습니다. Claude 실행 환경에서도 이 값들을 지웁니다.
- 실행 시작 시 인증이 구독 로그인(`apiKeySource: none`)이 아니면 (예: 프로젝트 설정의 `apiKeyHelper`) 바로 중단합니다.
- 구독 한도에 도달하거나(`rate_limit_event` status `rejected`) 추가 사용량(overage)이 쓰이기 시작하면 중단하고 채널에 `🛑 과금 방지`로 알립니다. 이때 Haiku 재시도는 하지 않습니다.
- 추가 사용량은 응답을 받은 뒤에야 알 수 있어서, 코드만으로는 그 첫 요청을 막을 수 없습니다. claude.ai 설정에서 추가 사용량을 꺼 두세요.

### Codex

ChatGPT 구독 로그인으로만 실행합니다. API 키 모드는 없습니다.

- `OPENAI_API_KEY`나 `CODEX_API_KEY`가 설정돼 있거나, `codex login status`가 ChatGPT 로그인이 아니면 봇이 시작하지 않습니다. Codex 프로세스 환경에서는 `DISCORD_TOKEN`과 이름이 `OPENAI_`, `AZURE_OPENAI_`, `ANTHROPIC_`, `CODEX_`로 시작하는 변수를 모두 지웁니다 (`CODEX_HOME`만 남김).
- **모델 제공자 점검**: `CODEX_HOME`의 `config.toml`이 `model_provider`로 사용량 과금 API 제공자를 고를 수 있어서, 봇은 스레드를 열 때 늘 `modelProvider: "openai"`를 보내고, 응답의 `modelProvider`가 `openai`가 아니면 턴을 시작하지 않고 `🛑 과금 방지`로 중단합니다. `account/read`의 `requiresOpenaiAuth`가 `true`가 아니어도(ChatGPT 로그인을 쓰지 않는 제공자) 그 자리에서 중단합니다.
- **기본 URL 점검**: 스레드를 열기 전에 작업 폴더 기준으로 Codex 설정(`config/read`)을 읽어, `openai_base_url`이 지정돼 있거나 설정을 읽을 수 없으면 요청이 OpenAI가 아닌 곳으로 갈 수 있으므로 `🛑 과금 방지`로 중단합니다.
- 작업마다 스레드를 열기 전에 계정과 사용량을 확인합니다. 로그인이 없으면 바로 실패하고, API 키 로그인, 사용량 과금 요금제, 사용량을 읽을 수 없을 때, 사용 한도나 지출 한도에 도달했을 때는 `🛑 과금 방지`로 중단합니다.
- **요금제 분류**: 계정의 요금제와 사용량 응답에 적힌 요금제를 둘 다 보고, 둘이 다르면 더 엄격한 쪽을 따릅니다.
  - 과금 요금제 — 늘 중단: `unknown`, 그리고 이름에 `usage_based`, `consumption`, `cbp`가 들어간 요금제 (현재 `self_serve_business_usage_based`, `enterprise_cbp_usage_based`, `enterprise_cbp_automation`, `hc_consumption`).
  - 개인 요금제: `free`, `go`, `plus`, `pro`, `prolite`, `promax`. `credits`, `spendControlReached`, `ordinaryUsageAllowed`가 null(알 수 없음)이어도 실행합니다.
  - 워크스페이스 요금제: 그 밖의 모든 요금제(`team`, `business`, `enterprise`, `edu` 등). 사용량 응답이 `credits`에 `hasCredits: false`·`unlimited: false`, `spendControlReached: false`, `ordinaryUsageAllowed: true`를 모두 줄 때만 실행합니다. 하나라도 null이면 "크레딧·지출 한도 상태를 확인할 수 없어" 중단합니다.
  - 모든 요금제 공통: `ordinaryUsageAllowed`가 false이면 중단합니다. 값이 빠졌거나 형식이 다르면 중단합니다.
- **크레딧이 있는 계정에서는 실행하지 않습니다** (`hasCredits`가 false여도 `balance`가 0보다 크면 크레딧이 있는 것으로 봅니다). Plus·Pro 계정은 사용 한도를 다 쓰면 사 둔 크레딧을 자동으로 쓰고, 이를 끄는 설정을 찾지 못했습니다. 크레딧이 없으면 한도를 넘는 요청은 OpenAI가 거절하므로 과금되지 않습니다.
- 실행 중에도 사용량 알림이 한도 도달, 크레딧, 과금 인증이나 다른 요금제로의 전환을 알리면 턴을 중단하고 `🛑 과금 방지`로 알립니다. 사용량을 읽기 전에 온 알림도 버리지 않고 반영합니다. 턴이 사용 한도·지출 한도 오류로 실패해도 `🛑 과금 방지`로 알립니다.
