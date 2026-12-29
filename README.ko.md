# strictguild

**Discord 공식 API 명세와 문서를 그대로 따르고, Discord가 거절하는 요청은 똑같이 거절하며, Discord가 바뀌면 알려 주는 봇 시험용 가짜 Discord 서버(길드)입니다.**

[![CI](https://github.com/0chanu/strictguild/actions/workflows/ci.yml/badge.svg)](https://github.com/0chanu/strictguild/actions/workflows/ci.yml)
[![Discord drift check](https://github.com/0chanu/strictguild/actions/workflows/drift.yml/badge.svg)](https://github.com/0chanu/strictguild/actions/workflows/drift.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[English](README.md) · 한국어

Discord 보안 봇 올비전(Olvision)을 개발·운영하는 [시야소프트.Lab](https://siya-soft.com)이 만들었습니다.

## 왜 공개하나요

AI를 활용한 디스코드 봇 개발을 장려해야 합니다. 이는 경쟁을 촉진하며, 독점 구조를 유지해서는 안 됩니다. 그래서 저희는 AI를 활용한 디스코드 봇 구축에 필요한 공식 사양을 엄격히 준수하고, 변경 사항을 자동으로 감지하는 기술을 개발했습니다. 이제 이 기술을 오픈 소스로 공개합니다.

AI 코딩 에이전트는 봇을 몇 분 만에 짭니다. 어려운 것은 그 봇이 실제 Discord에서 제대로 도는지 아는 일입니다. Discord는 봇보다 역할이 높은 사람을 추방하지 못하게 하고, 봇이 볼 수 없는 채널을 가려서 보내며, 3초 안에 답하지 않은 명령에는 "상호작용 실패"를 띄웁니다. 모든 요청을 받아 주는 가짜 서버로 시험하면 시험은 통과하는데 봇은 고장 나 있습니다. 실제 Discord로 시험하려면 계정·서버·토큰이 있어야 하고, 에이전트가 하루에 천 번씩 돌릴 수 있는 방법도 아닙니다.

strictguild는 개발자와 에이전트에게 사실대로 답하는 서버를 줍니다.

- **공식 명세를 따릅니다.** 봇이 보내는 모든 요청을 [Discord 공식 OpenAPI 명세](https://github.com/discord/discord-api-spec)와 맞춰 봅니다. Discord가 거절할 요청은 똑같이 `400 Invalid Form Body`(코드 `50035`)로 거절합니다. 가짜 서버가 돌려주는 응답도 같은 명세와 맞춰 보므로, 가짜 서버가 모르는 사이에 실제 Discord와 달라지지도 않습니다.
- **Discord가 거절하는 것을 거절합니다.** 역할 순서, 채널 권한 덮어쓰기, 가려진 채널, 3초 응답 기한, 타임아웃, 감사 로그 사유 등은 [Discord 개발자 문서](https://github.com/discord/discord-api-docs)를 따릅니다. 금지된 행동에는 Discord와 같은 상태 코드와 오류 코드를 돌려줍니다(`403 Missing Permissions` / `50013`, `403 Missing Access` / `50001`, `404 Unknown Member` / `10007` 등).
- **Discord가 바뀌면 알아챕니다.** 명세, 규칙마다의 근거 문서 절, 변경 기록, discord.js 버전을 고정해 둡니다. `npm run drift`가 이것을 Discord의 최신본과 비교하고, GitHub Actions가 매주 확인해 달라진 것이 있으면 이슈를 엽니다.

여러분의 실제 discord.js `Client`를 그대로 돌립니다. 토큰도, 네트워크도, Discord 계정도 필요 없습니다.

## 지금까지 잡은 것

strictguild는 운영 중인 Discord 보안 봇의 시험 코드 안에서 만들어졌습니다. 아래는 모두 그 봇의 커밋 기록에 있는 사실입니다. 전체 사고 가운데 몇 건을 막았는지는 잰 적이 없어서, 비율은 말하지 않습니다.

- **Discord 변경을 적용 전에 대비했습니다.** Discord는 2026년 11월 16일부터 모든 봇에게 봇이 볼 수 없는 채널을 가려서 보냈습니다. 가짜 서버가 문서대로 이것을 흉내 냈고, 봇의 수정은 사흘 앞선 11월 13일에 운영에 나갔습니다. 가려진 정보로 채널을 복구하거나 가짜 이름으로 채널을 찾지 않게 한 수정입니다.
- **이상적인 시험 서버에서는 보이지 않던 결함 셋**(2026년 11월 13일). 채널 권한 덮어쓰기에 봇이 갖지 못한 권한이 하나라도 있으면 채널 복구가 통째로 실패했습니다. Discord가 요청 전체를 거절하기 때문입니다. 대부분의 명령과 버튼이 첫 응답 전에 API를 불러 3초 기한을 넘길 위험이 있었습니다. 봇에게 가려진 채널의 정보를 진짜처럼 다뤘습니다.
- **Discord가 등록을 거절했을 명령.** 새 관리자 명령에서 필수 옵션이 선택 옵션 뒤에 있었습니다. discord.js는 받아 주지만 Discord는 이런 명령의 등록을 거절합니다. 커밋 10분 뒤, 배포 전에 검사가 잡았습니다.
- **변경 감지가 잡은 문서 변경.** 2026년 11월 19일 변경 감지가 가려진 채널 규칙의 근거 문서 절이 바뀌었다고 알렸습니다. 채널 삭제 이벤트도 가려진 채로 온다는 내용입니다. 그래서 수정이 하나 더 나왔습니다. 봇의 서버 로그가 가려진 채널의 가짜 값을 진짜처럼 찍지 않게 했습니다.

시작은 놓친 사고였습니다. 실제 서버 시험에서, 관리자 역할이 봇 역할보다 높은 계정을 봇이 "격리했다"고 알렸지만 Discord는 봇이 그 역할을 빼지 못하게 했습니다. 예전 시험 서버는 늘 봇 역할을 맨 위에 두어서 그 코드가 한 번도 실행되지 않았습니다. strictguild는 이 사고를 재현하고, 그래서 시험 서버를 실제 서버처럼 만들라고 권합니다.

## 빠른 시작

discord.js, TypeScript 실행기와 함께 설치합니다.

```sh
npm install --save-dev strictguild discord.js tsx
```

시험을 씁니다. 아래 시험은 `/kick` 명령이 봇보다 높은 관리자를 추방하려 하지 않고 정중히 거절하는지 봅니다. 실제 Discord에서 반드시 그래야 하는 동작입니다.

```ts
// kick.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PermissionFlagsBits as P } from 'discord.js';
import { FakeDiscordGuild } from 'strictguild';

import { createBot } from './bot'; // 로그인하지 않은 discord.js Client를 돌려주는 함수

test('/kick은 봇보다 높은 관리자를 추방하지 않는다', async () => {
    const server = new FakeDiscordGuild({ name: '예제 서버', preferredLocale: 'ko' });
    const general = server.addChannel({ name: '일반' });
    server.installBot([P.ViewChannel, P.SendMessages, P.KickMembers]); // 봇 자신의 역할
    const moderator = server.addRole({ name: '관리자' }); // 나중에 만든 역할이 더 높다
    const mod = server.addHuman('mod', [moderator.id]);

    const client = createBot();
    server.attach(client); // 이제 REST와 게이트웨이가 가짜 서버와 통신한다

    server.actAs(server.ownerId).slash('kick', general.id, [
        { type: 6, name: 'user', value: mod.id },
    ]);
    await server.settle(); // 봇이 반응을 마칠 때까지 기다린다

    assert.equal(server.members.has(mod.id), true);
    assert.deepEqual(server.refusedCalls(), []); // 거절당할 요청을 아예 보내지 않았다

    await client.destroy();
    server.detach(client);
    server.assertOfficialContract(); // 명세 위반, 상호작용 실패, 가짜 서버에 없는 경로
});
```

실행합니다.

```sh
node --import tsx --test kick.test.ts
```

봇 하나와 그 시험 전체는 [`examples/moderation-bot`](examples/moderation-bot)에 있습니다. 한국어 서버 이름·채널 이름·언어(`preferredLocale: 'ko'`)로 도는 시험도 들어 있습니다.

## 시험이 대신 확인해 주는 것

`server.assertOfficialContract()`는 시험 끝에 다음 가운데 하나라도 있었으면 실패합니다.

| 찾은 것 | 뜻 | 고칠 곳 |
| --- | --- | --- |
| 공식 명세가 받지 않는 요청 | 실제 Discord라면 `400 Invalid Form Body`로 거절했을 요청 | 봇 |
| 3초 안에 답하지 않은 상호작용, 15분 뒤 만료된 토큰으로 보낸 답 | 사용자에게 "상호작용 실패"가 보였음 | 봇 |
| 가짜 서버가 구현하지 않은 경로 | strictguild가 그 호출을 보증하지 못함 | strictguild(이슈를 열어 주세요) |
| 명세에 어긋난 가짜 서버의 응답 | 가짜 서버가 Discord와 달라졌음 | strictguild(이슈를 열어 주세요) |

시험 중에 볼 수 있는 것:

- `server.refusedCalls()`: 401·403·429로 끝난 요청. Discord는 이런 요청이 10분에 10,000번을 넘으면 그 IP를 한동안 막으므로, 잘 만든 봇은 권한을 먼저 확인합니다.
- `server.requestsBeforeResponse()`: 첫 응답 전에 다른 API를 부른 상호작용. 실제 Discord에서는 요청마다 시간이 걸려 3초를 넘길 수 있습니다.
- `server.messages`, `server.messagesIn(channelId)`, `server.directMessagesTo(userId)`, `server.viewOf(interaction)`: 봇이 보낸 글과 지금 사용자에게 보이는 화면.
- `server.auditLog`, `server.members`, `server.roles`, `server.channels`, `server.bans`: 봇이 행동한 뒤의 서버 상태.

## 시험 서버는 실제 서버처럼 만드세요

봇 사고는 대부분 이상적이지 않은 서버에서 납니다. 봇 역할이 관리자보다 아래에 있고, 일부 채널은 봇에게 보이지 않고, 권한이 하나 빠져 있습니다. 시험 서버마다 봇을 맨 위에 두고 모든 권한을 주면 그런 코드는 한 번도 실행되지 않습니다. strictguild에서는 불편한 상황을 쉽게 만들 수 있습니다.

```ts
const server = new FakeDiscordGuild({ name: '실제 같은 서버', preferredLocale: 'ko' });
const muted = server.addRole({ name: '채팅 금지' });
server.installBot([P.ViewChannel, P.SendMessages, P.ManageRoles]); // 관리자 권한 없음
const admins = server.addRole({ name: '운영진', permissions: [P.Administrator] }); // 봇보다 위
const staff = server.addChannel({
    name: '운영진-전용',
    overwrites: [{ id: server.guildId, type: 0, allow: '0', deny: String(P.ViewChannel) }],
}); // 봇이 볼 수 없는 채널: Discord처럼 가려진 채로 봇에게 간다
```

역할은 만든 순서대로 높아집니다. 사람의 행동은 `server.actAs(userId)`로 합니다: `slash`, `click`, `submitModal`, `kick`, `ban`, `createChannel`, `deleteChannel`, `createRole`, `deleteRole`, `setRolePermissions`, `addMemberRole`, `createWebhook`, `addBot`. 이 행동은 Discord에서처럼 감사 로그를 남기고 게이트웨이 이벤트로 봇에게 갑니다.

`server.advanceTime(ms)`로 서버 시각만 앞당길 수 있어, 15분 상호작용 토큰 만료나 감사 로그 병합을 기다리지 않고 시험합니다.

## AI 코딩 에이전트와 함께 쓰기

strictguild는 에이전트의 확인 고리로 쓰려고 만들었습니다. 봇 프로젝트의 `AGENTS.md`나 `CLAUDE.md`에 이런 내용을 넣으세요.

```md
## Discord 동작 시험
- 동작을 바꾸면 strictguild의 FakeDiscordGuild 위에서 봇을 돌리는 시험을 함께 쓴다.
- 시험 서버는 실제 서버처럼 만든다: 봇 역할은 관리자 아래, 봇이 볼 수 없는 채널, 빠진 권한.
- 모든 시험은 `server.assertOfficialContract()`로 끝낸다. 시험을 통과시키려고 이것을 약하게 하거나 빼지 않는다.
- 가짜 서버가 요청을 거절하면(403 / 50013, 400 / 50035 등) 시험이 아니라 봇을 고친다. 실제 Discord도 거절한다.
- 봇이 등록하는 모든 슬래시 명령에 strictguild의 `findCommandProblems()`를 돌린다.
```

거절에는 Discord와 같은 상태 코드와 오류 코드가 실리고, 마지막 보고서는 어느 공식 경로에 무엇이 틀렸는지 적어 주므로, 에이전트가 실패를 읽고 짐작 대신 원인을 고칠 수 있습니다.

## 규칙

요청·응답의 모양은 고정한 OpenAPI 명세가 정합니다. 행동은 [`rules/catalog.json`](rules/catalog.json)이 정합니다. 규칙마다 저희 말로 적고, 근거가 되는 공식 문서의 절(경로, 제목, SHA-256 지문)을 가리킵니다. 문서 본문은 옮겨 적지 않습니다.

| 규칙 | 줄여서 |
| --- | --- |
| `permissions.role-hierarchy` | 봇은 자기 가장 높은 역할보다 아래에 있는 역할과 구성원만 관리·추방·차단·별명 변경·타임아웃할 수 있다. |
| `roles.managed` | 연동이 관리하는 역할(봇 역할, 부스트 역할)은 주거나 빼거나 지울 수 없다. |
| `permissions.overwrites` | 채널 권한은 서버 권한에서 시작해 @everyone, 역할, 구성원 덮어쓰기 순서로 계산한다. |
| `permissions.implicit` | 채널 보기 권한이 없으면 그 채널의 다른 권한도 없다. |
| `permissions.timed-out-members` | 타임아웃된 구성원에게는 채널 보기와 메시지 기록 보기만 남는다. |
| `members.timeout-limits` | 타임아웃은 지금부터 28일 뒤까지만 걸 수 있다. |
| `channels.overwrite-reach` | 봇은 덮어쓰기에 자기가 가진 권한만 허용하거나 거부할 수 있다. |
| `channels.obfuscation` | 봇이 볼 수 없는 채널은 게이트웨이로 가려진 채 오고, `GET /guilds/{id}/channels`에서 빠진다. |
| `interactions.response-deadline` | 첫 응답은 3초 안에 해야 하고, 토큰은 15분 동안 유효하다. |
| `components.v2-limits` | 새 방식 부품에는 `IS_COMPONENTS_V2` 표시가 필요하고, 이 표시는 뺄 수 없다. 메시지 하나에 부품은 40개까지, 표시가 없으면 액션 줄 5개까지다. |
| `components.placement` | 선택 메뉴는 액션 줄에 혼자 있어야 한다. 더보기 메뉴의 항목은 모든 묶음을 합쳐 8개까지다. |
| `components.action-fields` | 버튼과 메뉴 항목의 스타일이 `custom_id`, `url`, `sku_id` 중 꼭 있어야 할 것과 있으면 안 되는 것을 정한다. |
| `interactions.component-values` | 누르기와 모달의 답은 부품마다 정해진 모양으로 온다(예: 색은 정수). |
| `audit-log.entry-merging` | 같은 사람이 빠르게 반복한 일부 행동은 첫 감사 로그 항목에 합쳐진다. |
| `audit-log.events` | 감사 로그 행동 종류(채널·역할 순서 변경 포함). |
| `audit-log.reason` | `X-Audit-Log-Reason`은 1~512자다(바이트가 아니라 글자 수. 한국어도 한 글자가 1자). |
| `rate-limits.invalid-requests` | 401·403·429 응답이 너무 많으면 IP가 한동안 막힌다. |
| `uploads.size-limit` | 상호작용에 업로드 한도가 실려 온다. 기본값은 파일 하나에 20 MiB. |
| `gateway.request-guild-members` | 전체 구성원 목록은 게이트웨이로 나눠 받고, 그 요청은 제한에 걸릴 수 있다. |
| `application-commands.required-options-first` | 필수 옵션은 선택 옵션보다 앞에 있어야 하고, 아니면 Discord가 등록을 거절한다. discord.js는 14.29부터 빌더에서만 검사한다. |

규칙마다 [`tests/conformance.test.ts`](tests/conformance.test.ts)나 [`tests/commandChecks.test.ts`](tests/commandChecks.test.ts)에 시험이 있습니다.

## Discord의 변경 따라가기

지금 고정한 것([`official/source.json`](official/source.json)):

- OpenAPI 명세: `discord/discord-api-spec` 2026-12-22 기준
- 개발자 문서: `discord/discord-api-docs` 2026-12-23 기준
- 변경 기록: 2026년 12월 23일 항목까지 확인
- discord.js 14.29.0, discord-api-types 0.38.65

```sh
npm run drift                  # Discord 최신본과 비교. 달라진 것이 있으면 종료 코드 1
npm run drift -- --simulate    # 최신 명세로 시험까지 돌려 본다
npm run drift -- --update      # 최신본으로 다시 고정한 뒤, 시험이 보여 주는 곳을 고친다
```

보고서에는 추가·삭제·변경된 API 경로(가짜 서버가 응답하는 경로는 표시), 근거 문서 절이 바뀐 규칙과 바뀐 줄, 새 변경 기록, 라이브러리 버전 변화가 나옵니다(보고서는 영어입니다). [변경 감지 워크플로](.github/workflows/drift.yml)가 매주 이것을 돌려, 달라진 것이 있으면 `discord-drift` 라벨을 단 이슈를 엽니다.

## 범위와 한계

strictguild는 흉내 내는 것에는 엄격하고, 흉내 내지 않는 것은 숨기지 않습니다.

- `FakeDiscordGuild` 하나가 서버 하나와 봇 하나입니다. 봇이 보낸 DM은 기록됩니다.
- REST 경로 42개를 구현했습니다: 서버, 채널, 역할, 구성원, 차단, 권한 덮어쓰기, 메시지, 웹훅, 감사 로그, 상호작용 응답. 그 밖의 경로를 부르면 조용히 받아 주지 않고 보고합니다.
- 흉내 내지 않는 것: 음성, 스레드, OAuth2 흐름, Discord에 명령 등록(대신 명령 정의에 `findCommandProblems()`를 쓰세요), 경로별 속도 제한 묶음, 샤딩. 규칙마다 빠진 세부는 목록의 `notModeled`에 있습니다.
- discord.js 내부(REST 요청 함수, 게이트웨이 패킷 처리기)에 연결하므로 discord.js v14에서만 됩니다. 고정한 14.29.0과 14.26.5에서 시험했습니다.

## 필요한 것

- Node.js 22 이상
- discord.js v14의 14.26.5 이상(peer dependency)
- TypeScript 시험을 돌릴 방법(예: [tsx](https://github.com/privatenumber/tsx)). JavaScript로 써도 됩니다.

## 참여하기

이슈와 풀 리퀘스트는 영어로도 한국어로도 환영합니다. strictguild가 흉내 내지 않는 Discord 동작을 봇에서 만났다면, 근거가 되는 공식 문서 절과 함께 이슈를 열어 주시는 것이 가장 도움이 됩니다. 규칙을 더하는 방법과 Discord 변경을 처리하는 순서는 [CONTRIBUTING.md](CONTRIBUTING.md)(영어)에 있습니다.

## 라이선스

[MIT](LICENSE). 함께 들어 있는 OpenAPI 명세는 © Discord이며 MIT 라이선스입니다([`official/LICENSE-discord-api-spec`](official/LICENSE-discord-api-spec)). [NOTICE.md](NOTICE.md)를 보세요.

strictguild는 Discord Inc.와 관계가 없고, Discord Inc.의 보증이나 후원을 받지 않습니다. "Discord"는 Discord Inc.의 상표이며, 이 프로젝트가 무엇과 함께 쓰이는지 설명하려고만 씁니다.
