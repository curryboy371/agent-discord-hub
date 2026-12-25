# 아키텍처

English: [architecture.md](architecture.md)

## 레이아웃

```
main.ts            진입점: 설정을 읽고, 활성화된 백엔드를 만들고, Discord에 연결
hub/               메시지 하나가 거치는 처리: 게이트, 작업 러너, 세션, 예약 작업, 명령
backends/          모든 백엔드가 따르는 계약, 백엔드 목록, 백엔드마다 폴더 하나
  types.ts         AgentBackend, BackendDefinition, RunRequest, AgentMessage, 권한 요청·질문 콜백
  catalog.ts       이 버전이 만들 수 있는 백엔드
  registry.ts      활성화된 백엔드와 채널이 쓰는 백엔드
  switch.ts        채널의 백엔드를 바꾸는 규칙
  errors.ts        BillingGuardError, ConfigError
  claude/          Agent SDK를 통한 Claude Code
  codex/           `codex app-server`를 통한 OpenAI Codex
discord/           에이전트 메시지를 임베드로 변환, 전송, 멘션 게이트, 연결 복구
manager/           매니저 채널의 동작, 그 도구 정의, 로컬 HTTP MCP 호스트
registry/          채널 레지스트리(SQLite): 채널, 세션, 예약 작업, 실행 중인 작업
tests/
deploy/            systemd 유닛 예시
```

의존성은 한 방향으로만 향합니다. `main.ts`는 카탈로그에서 백엔드를 만들어 `hub/`에 연결하고, `hub/`는 `backends/types.ts`의 계약과 `manager/`, `registry/`, `discord/`를 사용합니다. 백엔드의 폴더를 import하는 것은 `backends/catalog.ts`뿐이고, 한 백엔드가 다른 백엔드를 import하는 일은 없습니다. `tests/neutral-names.test.ts`가 두 규칙을 모두 검사하고, 공용 코드가 백엔드를 이름으로 언급하지 않는지도 검사합니다.

## 메시지의 경로

1. `hub/message-handler.ts`가 Discord 메시지를 받습니다. `discord/mention-gate.ts`가 그 메시지가 명령인지 판단합니다. 봇이 멘션되어야 하고, 보낸 쪽이 허용된 사용자이거나 목록에 있는 에이전트 봇이어야 합니다.
2. 첨부 파일을 채널의 프로젝트 폴더에 저장합니다.
3. `hub/session-gate.ts`가 먼저 세션 정리 질문(크기 또는 주제)을 할 수 있고, 선택을 기다립니다.
4. `hub/runner.ts`가 작업을 대기열에 넣고(채널마다 실행 중 하나, 대기 하나), 채널의 백엔드, 모델, effort를 결정한 다음 `backend.run(request)`를 호출합니다.
5. 백엔드가 에이전트를 실행합니다. 세션 ID, 메시지, 컨텍스트 크기는 요청의 콜백으로 알리고, 권한과 답변은 `onPermissionRequest`와 `onQuestion`로 요청합니다. `hub/interactive.ts`가 이를 버튼으로 보여 줍니다.
6. `hub/progress.ts`가 상태 메시지 하나를 최신으로 유지하고, 마지막 텍스트를 답변으로 게시합니다.
7. 레지스트리가 세션 ID를 저장하므로 다음 메시지는 대화를 이어 갑니다.

예약 작업(`hub/schedule.ts`)과 매니저의 `dispatch_task`는 4단계로 들어옵니다.

## 백엔드

백엔드는 `AgentBackend`입니다. ID, 라벨, 모델과 effort 규칙, 백엔드를 쓸 수 없게 만드는 원인(로그인 없음, 과금되는 자격 증명)을 알리는 `preflight`, 그리고 `run`으로 이루어집니다.

허브는 `BackendDefinition`을 통해 백엔드를 알게 됩니다.

```ts
export interface BackendDefinition<S = unknown> {
  readonly id: string;                 // written in BACKENDS, stored in the registry
  readonly needsManagerHost: boolean;  // true: it reaches the manager tools over local HTTP
  readSettings(env): S;                // reads and validates its own env variables
  create(settings: S, deps): AgentBackend;
}
```

시작할 때 `hub/config.ts`가 `BACKENDS`를 카탈로그와 대조해 검증하고, 활성화된 백엔드마다 `readSettings`를 호출합니다. `main.ts`는 `create`로 백엔드를 만들고 모든 `preflight`를 실행하며, 하나라도 문제를 알리면 시작을 거부합니다.

### 백엔드 추가하기

1. `backends/<id>/`를 만듭니다. `AgentBackend`를 구현합니다(CLI 자체 프로토콜 위에 만든 예는 `backends/codex/backend.ts`, SDK 위에 만든 예는 `backends/claude/backend.ts`를 참고하세요).
2. 과금 규칙을 백엔드 안에서 강제합니다. 구독 로그인만 허용하고, `preflight`에서 검사한 뒤 실행 중에 다시 검사하며, 확인하지 못하면 차단합니다(fail closed). 작업을 멈추려면 `BillingGuardError`를 던집니다.
3. `backends/<id>/definition.ts`를 작성합니다. 환경 변수 이름에는 백엔드의 접두사를 붙이고(`<ID>_MODEL`, `<ID>_EFFORT`), 잘못된 값에는 `ConfigError`를 던집니다.
4. 정의를 `backends/catalog.ts`의 `BACKEND_DEFINITIONS`에 추가합니다.
5. 매니저 도구: 에이전트 런타임이 허용하면 `managerToolDefs()`를 인프로세스 서버로 감쌉니다(`backends/claude/manager-tools.ts`). 그렇지 않으면 `needsManagerHost: true`로 설정하고 에이전트를 `deps.managerHost`에 연결합니다(`backends/codex/turn.ts`).
6. 그 백엔드의 변수와 과금 검사를 `docs/configuration.md`와 `.env.example`에 문서화합니다.

`main.ts`, `hub/`, `manager/`, `registry/`에서는 아무것도 바뀌지 않습니다.

## 저장된 데이터

`registry/store.ts`가 `.bot-data/registry.db`를 관리합니다. 채널 행에는 폴더, 역할, 백엔드, 모델, effort, 자동 승인 플래그, 세션 ID, 그 세션을 만든 백엔드가 들어 있고, 여기에 세션 정리 질문에 필요한 값(컨텍스트 크기, 마지막 작업 시각, 최근 요청, 넘겨받은 요약)이 더해집니다. 새 컬럼은 데이터베이스를 열 때마다 실행되는 마이그레이션으로 추가되므로 오래된 데이터베이스도 계속 동작합니다.
