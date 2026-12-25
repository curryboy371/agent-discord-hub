# agent-discord-hub: 코딩 에이전트를 위한 지침

English: [AGENTS.md](AGENTS.md). 이 문서는 사람이 읽는 한국어본입니다. `CLAUDE.md`는 영어 파일 `AGENTS.md`만 불러옵니다.

## 이 프로젝트는

Discord 채널에서 코딩 에이전트를 실행하는 Discord 봇(Deno, TypeScript)입니다. 프로세스 하나가 여러 채널을 맡고, 채널마다 프로젝트 폴더와 백엔드(`claude`, `codex`)가 있습니다. 레이아웃은 [docs/architecture.KR.md](docs/architecture.KR.md)를, 동작은 [docs/usage.KR.md](docs/usage.KR.md)를 참고하세요.

## 명령

```bash
deno task check   # deno check main.ts
deno task test    # deno test --allow-all tests/
deno task lint
```

변경이 끝났다고 말하기 전에 세 가지를 모두 실행합니다.

## 규칙

1. **변경을 시험하려고 봇을 시작하지 않습니다** (`deno task start`, `deno task dev`). 소유자가 요청한 경우만 예외입니다. 같은 봇 토큰으로 두 번째 프로세스가 뜨면 모든 메시지에 한 번 더 응답합니다. 서비스를 재시작하기 전에는 먼저 물어봅니다.
2. **과금은 항상 방지합니다.** 백엔드는 구독 로그인으로만 실행하고, 확인하지 못하면 차단합니다(fail closed). 즉 과금 상태를 읽을 수 없으면 작업을 멈춥니다. 사용량 단위 과금을 허용하거나 검사를 끄는 설정을 추가하지 않습니다. 어떤 백엔드가 과금되는 방식으로만 실행될 수 있다면, 설계하기 전에 그 사실을 먼저 알립니다.
3. **공용 코드는 어떤 백엔드도 이름으로 가리키지 않습니다.** `hub/`, `discord/`, `manager/`, `registry/`, `main.ts`, `backends/*.ts`(`catalog.ts` 제외)는 특정 백엔드를 언급하거나 import해서는 안 됩니다. `tests/neutral-names.test.ts`가 이를 강제합니다. 백엔드 전용 코드는 `backends/<id>/`에 둡니다.
4. **백엔드는 정의를 통해 추가합니다.** `backends/<id>/`를 만들고 `BackendDefinition`을 export하는 `definition.ts`를 넣은 다음, `backends/catalog.ts`에 등록합니다. `main.ts`나 `hub/config.ts`에 그 백엔드를 위한 분기를 추가하지 않습니다.
5. **저장된 데이터는 계속 읽을 수 있어야 합니다.** 운영 중인 설치본의 레지스트리(`.bot-data/registry.db`)는 새 코드에서도 열려야 합니다. 컬럼은 `registry/store.ts`의 마이그레이션으로 추가하고, 이름을 바꾸거나 삭제하지 않습니다.
6. **Discord에 보이는 글은 한국어로, 코드·주석·로그·도구 결과는 영어로 씁니다.**
7. **문서는 쌍으로 관리합니다.** 영어 파일(`README.md`)과 한국어본(`README.KR.md`)을 함께 수정합니다.
8. **테스트.** 실제 엣지 케이스가 있는 로직(설정, 게이트, 과금 검사, 프로토콜 처리)의 테스트를 유지합니다. 경계를 mock으로 대체한 테스트는 그 경계가 실제로 동작한다는 것을 증명하지 못합니다. 무엇을 실제로 실행했고 무엇을 실행하지 않았는지 밝힙니다.

## 스타일

- TypeScript strict 모드를 씁니다. import는 파일 맨 위에 둡니다. 유니언에 대한 `switch`는 `never` 검사로 끝냅니다.
- 파일은 자신의 경로와 한 가지 목적을 적은 주석으로 시작합니다.
- 책임이 하나인 작은 파일을 선호합니다. 아무도 쓰지 않는 옵션은 추가하지 않습니다.
