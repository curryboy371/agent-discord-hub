# Discord 봇 설정

English: [setup-discord.md](setup-discord.md)

## 1. 애플리케이션 만들기

1. [Discord Developer Portal](https://discord.com/developers/applications)을 열고 **New Application**을 선택합니다.
2. **General Information**에서 **Application ID**를 복사합니다. `.env`의 `APPLICATION_ID`에 넣는 값입니다.

## 2. 봇 사용자 만들기

1. 사이드바에서 **Bot**을 엽니다.
2. **Token** 아래에서 **Reset Token**을 선택하고 토큰을 복사합니다. `.env`의 `DISCORD_TOKEN`에 넣는 값입니다. 다른 사람에게 노출되지 않게 보관합니다.
3. **Privileged Gateway Intents** 아래에서 **Message Content Intent**를 켭니다. 봇은 자신을 멘션한 메시지의 본문을 읽습니다. 이 인텐트가 없으면 메시지가 빈 내용으로 보여서 아무 일도 하지 않습니다.

봇은 Guilds, Guild Messages, Message Content 인텐트를 사용합니다.

## 3. 봇 초대하기

**OAuth2 > URL Generator**에서 스코프 `bot`과 `applications.commands`를 선택한 다음, 아래 봇 권한을 선택합니다.

| 권한 | 용도 |
|---|---|
| View Channels | 작업하는 채널 보기 |
| Send Messages | 답변, 진행 상황, 권한 요청과 질문 |
| Embed Links | 출력을 임베드로 전송 |
| Attach Files | 긴 출력을 파일로 첨부 |
| Read Message History | 작업을 시킨 메시지에 답장 |
| Use Application Commands | 슬래시 명령 |
| Pin Messages (예전 서버는 Manage Messages) | 채널의 할 일 보드 고정. 선택 사항: 없으면 보드는 올라오지만 고정되지 않음 |

생성된 URL을 열고 서버를 선택한 뒤 승인합니다.

## 4. ID 모으기

Discord에서 **개발자 모드**(사용자 설정 > 고급)를 켠 다음, 우클릭해서 다음을 복사합니다.

- 서버의 ID: `DISCORD_GUILD_ID`
- 본인의 사용자 ID와, 작업을 시킬 수 있는 다른 사람들의 사용자 ID: `ALLOWED_USER_IDS`
- 작업을 시킬 수 있는 다른 봇들의 사용자 ID(선택 사항): `AGENT_BOT_IDS`

## 다음 단계

`.env`를 채우고 봇을 시작합니다. [configuration.KR.md](configuration.KR.md)를 참고하세요.
