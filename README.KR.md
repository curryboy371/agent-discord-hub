# agent-discord-hub

Discord에서 코딩 에이전트를 실행합니다. 봇 프로세스 하나가 여러 채널을 맡습니다. 채널마다 프로젝트 폴더와 에이전트 백엔드가 연결되고, 봇이 신뢰하는 사람이 봇을 @멘션하면 작업을 실행합니다.

English: [README.md](README.md)

## 하는 일

- **채널 하나에 프로젝트 하나.** 채널은 폴더 하나에 등록됩니다. 대화는 비우기 전까지 메시지에서 메시지로 이어집니다.
- **여러 AI.** 채널은 백엔드 위에서 동작합니다. 이 버전에는 `claude`(Claude Code)와 `codex`(OpenAI Codex CLI)가 들어 있습니다. 백엔드, 모델, effort는 채널마다 고릅니다.
- **매니저 채널.** 매니저 역할을 가진 채널에서는 다른 채널을 평소 쓰는 말로 관리합니다. 채널 목록 보기, 설정 변경, 다른 채널에 작업 보내기, 작업 중단, 반복 작업 예약을 할 수 있습니다.
- **Discord에서 받는 권한 요청과 질문.** 승인이 필요한 도구는 Allow / Deny 버튼을 보여 주고, 에이전트의 질문은 선택지를 버튼으로 보여 줍니다. 허용된 사용자만 버튼을 누를 수 있습니다.
- **할 일과 대기 작업.** `/todo add`로 프로젝트별 할 일을 쌓아 두고(`at:`으로 시각을 정하면 그때 자동 실행), 고정된 보드에서 나중에 실행하거나 지웁니다. 대기로 들어간 메시지는 버튼으로 취소하거나 할 일로 옮길 수 있습니다.
- **세션 정리 질문.** 사람이 시킨 작업을 실행하기 전에, 세션이 커졌거나 다른 주제로 넘어간 것으로 보이면 봇이 이어서 진행, 요약하고 비우기, 그냥 비우기 중에서 고르게 합니다.
- **사용량 단위 과금은 절대 없습니다.** 모든 백엔드는 구독 로그인으로만 실행됩니다. 환경에 API 키가 있으면 봇은 시작을 거부하고, 사용량 단위 과금 가능성을 배제할 수 없으면 작업을 멈춥니다. 이 동작을 끄는 설정은 없습니다.
- **다른 봇도 작업을 시킬 수 있습니다.** 목록에 올린 에이전트 봇도 이 봇을 @태그할 수 있습니다.

## 요구 사항

- [Deno](https://deno.com/) 2.x
- Discord 애플리케이션과 봇 ([docs/setup-discord.KR.md](docs/setup-discord.KR.md))
- `claude` 백엔드: 호스트의 Claude 구독 로그인 (`claude login`)
- `codex` 백엔드: Codex CLI(0.180.0에서 검증)와 ChatGPT 로그인 (`codex login`)

## 빠른 시작

```bash
cp .env.example .env      # fill in the Discord values, your user ID and the projects folder
deno task start
```

그런 다음 Discord 채널에서 다음을 실행합니다.

1. `/register path:<project folder>`로 채널을 `BASE_PROJECT_DIR` 아래의 폴더에 연결합니다.
2. `@YourBot run the tests and fix what fails`

서비스로 실행하려면 [deploy/agent-discord-hub.service](deploy/agent-discord-hub.service)를 참고하세요.

## 문서

| 문서 | 내용 |
|---|---|
| [docs/usage.KR.md](docs/usage.KR.md) | 명령, 채널 역할, 매니저 채널, 예약 작업, 세션 정리 질문 |
| [docs/configuration.KR.md](docs/configuration.KR.md) | 환경 변수, 백엔드, 과금 방지 |
| [docs/setup-discord.KR.md](docs/setup-discord.KR.md) | Discord 애플리케이션 만들기와 봇 초대 |
| [docs/architecture.KR.md](docs/architecture.KR.md) | 코드 레이아웃과 백엔드 추가 방법 |
| [docs/codex-verification.KR.md](docs/codex-verification.KR.md) | 실제 계정으로 Codex 백엔드를 처음 실행할 때의 체크리스트 |
| [AGENTS.KR.md](AGENTS.KR.md) | 이 저장소에서 작업하는 코딩 에이전트를 위한 지침 |

문서마다 이름에 `KR`이 붙은 한국어본이 있습니다.

## 개발

```bash
deno task check   # type-check
deno task test    # all tests
deno task lint
```

봇이 실행 중일 때 같은 토큰으로 봇을 하나 더 실행하지 마세요. 둘 다 응답합니다.

## 라이선스

MIT 라이선스이며, [LICENSE](LICENSE)를 참고하세요.
