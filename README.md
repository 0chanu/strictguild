# strictguild

**A fake Discord guild for bot tests that follows Discord's official API spec to the letter, rejects what Discord rejects, and tells you when Discord changes.**

[![CI](https://github.com/0chanu/strictguild/actions/workflows/ci.yml/badge.svg)](https://github.com/0chanu/strictguild/actions/workflows/ci.yml)
[![Discord drift check](https://github.com/0chanu/strictguild/actions/workflows/drift.yml/badge.svg)](https://github.com/0chanu/strictguild/actions/workflows/drift.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

English · [한국어](README.ko.md)

Made by [Siyasoft.Lab (시야소프트.Lab)](https://siya-soft.com), which builds and runs Olvision (올비전), a Discord security bot.

## Why we are releasing this

AI-assisted Discord bot development should be encouraged. It fuels competition, and the field should not stay locked in a monopoly. So we built technology that strictly follows the official specifications you need to build Discord bots with AI, and that automatically detects when those specifications change. Today we are releasing it as open source.

An AI coding agent can write a bot in minutes. Knowing whether that bot works on real Discord is the hard part. Discord refuses to kick a member whose role ranks above the bot's. It hides channels the bot cannot see. It shows "This interaction failed" when a command is not answered within 3 seconds. A mock that accepts every request gives you a green test and a broken bot. Testing against real Discord means accounts, servers and tokens, and it is not something you can safely run in a loop, a thousand times a day, from an agent.

strictguild gives you, and your agent, a server that tells the truth:

- **It follows the official spec.** Every request your bot sends is checked against [Discord's official OpenAPI spec](https://github.com/discord/discord-api-spec). A request Discord would reject is rejected the same way, with `400 Invalid Form Body` (code `50035`). Every answer the fake server gives is checked against the same spec, so the fake cannot quietly drift away from Discord either.
- **It rejects what Discord rejects.** Role hierarchy, permission overwrites, hidden channels, the 3-second interaction deadline, timeouts, audit log reasons and more follow [Discord's developer docs](https://github.com/discord/discord-api-docs). A forbidden action gets the same status and error code Discord sends (`403 Missing Permissions` / `50013`, `403 Missing Access` / `50001`, `404 Unknown Member` / `10007`, ...).
- **It notices when Discord changes.** The spec, the doc sections behind each rule, the change log and the discord.js version are pinned. `npm run drift` compares them with Discord's latest, and a weekly GitHub Action opens an issue when something moved.

It runs your real discord.js `Client`. No token, no network, no Discord account.

## What it has caught so far

strictguild was built inside the test suite of a production Discord security bot. Everything below comes from that bot's commit history. We have no measurement of how many incidents it prevented overall, so we do not claim a percentage.

- **A Discord change, handled before it went live.** Discord started obfuscating channels a bot cannot see, for every bot, on November 16, 2026. The fake server modeled this from the docs, and the bot's fix shipped on November 13, three days early: it no longer restores channels from obfuscated data or matches them by their placeholder names.
- **Three bugs an ideal test server never showed** (November 13, 2026). Channel recovery failed whenever a channel's overwrites held a permission the bot lacked, because Discord refuses the whole request. Most commands and buttons called the API before their first response, which risks the 3-second deadline. Channels hidden from the bot were handled as if their obfuscated data were real.
- **A command Discord would have refused.** A new admin command listed a required option after an optional one. discord.js accepted it; Discord refuses to register such a command. The check caught it ten minutes after the commit, before the release.
- **A docs change, caught by the drift check.** On November 19, 2026 the drift check reported that the doc section behind the obfuscation rule had changed: channel deletes now arrive obfuscated too. That led to one more fix: the bot's server logs stop printing a hidden channel's placeholder values as if they were real.

It started with a miss. In a live test, the bot announced a quarantine as complete for an account whose admin role ranked above the bot's role, although Discord had not let the bot remove that role. The old test server always put the bot's role on top, so that code path never ran. strictguild reproduces it, and that is why it asks you to build test servers like real ones.

## Quick start

Install it next to discord.js and a TypeScript runner:

```sh
npm install --save-dev strictguild discord.js tsx
```

Write a test. This one checks that a `/kick` command declines a moderator ranked above the bot, the way it must on real Discord:

```ts
// kick.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PermissionFlagsBits as P } from 'discord.js';
import { FakeDiscordGuild } from 'strictguild';

import { createBot } from './bot'; // returns your discord.js Client, not logged in

test('/kick declines a moderator ranked above the bot', async () => {
    const server = new FakeDiscordGuild({ name: 'Example Server' });
    const general = server.addChannel({ name: 'general' });
    server.installBot([P.ViewChannel, P.SendMessages, P.KickMembers]); // the bot's own role
    const moderator = server.addRole({ name: 'Moderator' }); // created later, so ranked higher
    const mod = server.addHuman('mod', [moderator.id]);

    const client = createBot();
    server.attach(client); // REST and gateway now talk to the fake guild

    server.actAs(server.ownerId).slash('kick', general.id, [
        { type: 6, name: 'user', value: mod.id },
    ]);
    await server.settle(); // wait until the bot is done reacting

    assert.equal(server.members.has(mod.id), true);
    assert.deepEqual(server.refusedCalls(), []); // the bot did not even try a refused request

    await client.destroy();
    server.detach(client);
    server.assertOfficialContract(); // spec violations, failed interactions, unknown routes
});
```

Run it:

```sh
node --import tsx --test kick.test.ts
```

A complete bot and its tests are in [`examples/moderation-bot`](examples/moderation-bot).

## What a test checks for you

`server.assertOfficialContract()` throws at the end of a test if any of these happened:

| Finding | What it means | What to fix |
| --- | --- | --- |
| A request the official spec does not accept | Real Discord would have answered `400 Invalid Form Body` | Your bot |
| An interaction with no answer in 3 seconds, or a reply after the 15-minute token expired | Users saw "This interaction failed" | Your bot |
| A route the fake server does not implement | strictguild cannot vouch for that call | strictguild (please open an issue) |
| An answer from the fake server that breaks the spec | The fake has drifted from Discord | strictguild (please open an issue) |

Other things you can inspect during a test:

- `server.refusedCalls()`: requests that ended in 401, 403 or 429. Discord bans IPs that send more than 10,000 of these in 10 minutes, so a well-behaved bot checks permissions first.
- `server.requestsBeforeResponse()`: interactions where the bot called the API before its first response. Each call takes time on real Discord and can push you past the 3-second deadline.
- `server.messages`, `server.messagesIn(channelId)`, `server.directMessagesTo(userId)`, `server.viewOf(interaction)`: what the bot posted and what users see now.
- `server.auditLog`, `server.members`, `server.roles`, `server.channels`, `server.bans`: the guild state after the bot acted.

## Build the server like a real one

Most bot incidents happen on servers that are not ideal: the bot's role sits below the moderators, some channels are hidden from it, a permission is missing. If every test server puts the bot on top with every permission, those code paths never run. strictguild makes the uncomfortable cases cheap:

```ts
const server = new FakeDiscordGuild({ name: 'Real-world server', preferredLocale: 'en-US' });
const muted = server.addRole({ name: 'Muted' });
server.installBot([P.ViewChannel, P.SendMessages, P.ManageRoles]); // no Administrator
const admins = server.addRole({ name: 'Admins', permissions: [P.Administrator] }); // above the bot
const staff = server.addChannel({
    name: 'staff',
    overwrites: [{ id: server.guildId, type: 0, allow: '0', deny: String(P.ViewChannel) }],
}); // the bot cannot see this one: it arrives obfuscated, the way Discord sends it
```

Roles are ranked in the order you create them. People act through `server.actAs(userId)`: `slash`, `click`, `submitModal`, `kick`, `ban`, `createChannel`, `deleteChannel`, `createRole`, `deleteRole`, `setRolePermissions`, `addMemberRole`, `createWebhook`, `addBot`. Their actions write audit log entries and reach the bot as gateway events, just like on Discord.

`server.advanceTime(ms)` moves the server clock forward, so you can test the 15-minute interaction token expiry or audit log merging without waiting.

## Using it with an AI coding agent

strictguild is built to be the feedback loop for an agent. Add something like this to your bot project's `AGENTS.md` or `CLAUDE.md`:

```md
## Testing against Discord
- Every behavior change gets a test that runs the bot on strictguild's FakeDiscordGuild.
- Build test servers like real ones: the bot's role below the moderators, some channels hidden from it,
  some permissions missing.
- End every test with `server.assertOfficialContract()`. Never weaken or skip it to make a test pass.
- When the fake server refuses a request (403 / 50013, 400 / 50035, ...), fix the bot, not the test:
  real Discord refuses it too.
- Run `findCommandProblems()` from strictguild over every slash command the bot registers.
```

Refusals carry the same status and error code Discord sends, and the final report names the official route and what was wrong with the request, so an agent can read the failure and fix the cause instead of guessing.

## The rules

Request and response shapes come from the pinned OpenAPI spec. Behavior comes from [`rules/catalog.json`](rules/catalog.json): each rule is written in our own words and points to the section of the official docs it is based on (path, heading and a SHA-256 fingerprint). The doc text itself is not copied.

| Rule | In short |
| --- | --- |
| `permissions.role-hierarchy` | A bot can only manage roles, and kick, ban, rename or time out members, ranked below its highest role. |
| `roles.managed` | Integration-managed roles (bot roles, the booster role) cannot be given, removed or deleted. |
| `permissions.overwrites` | Channel permissions are computed from guild permissions, then @everyone, role and member overwrites, in Discord's order. |
| `permissions.implicit` | Without View Channel, every other permission in that channel is denied. |
| `permissions.timed-out-members` | A timed-out member keeps only View Channel and Read Message History. |
| `members.timeout-limits` | A timeout can end at most 28 days from now. |
| `channels.overwrite-reach` | A bot can only allow or deny, in overwrites, the permissions it has itself. |
| `channels.obfuscation` | Channels the bot cannot see arrive obfuscated over the gateway and are left out of `GET /guilds/{id}/channels`. |
| `interactions.response-deadline` | The first response must come within 3 seconds; the token lasts 15 minutes. |
| `components.v2-limits` | Newer components need the `IS_COMPONENTS_V2` flag, which cannot be removed; a message holds 40 components, or 5 action rows without the flag. |
| `components.placement` | A select menu sits alone in its action row; an overflow menu holds at most 8 items across its groups. |
| `components.action-fields` | The style of a button or menu item decides which of `custom_id`, `url` and `sku_id` it must and must not have. |
| `interactions.component-values` | Clicks and modal answers arrive in the shape each component sends, such as a color as an integer. |
| `audit-log.entry-merging` | Quick repeats of some actions by the same user merge into the first audit log entry. |
| `audit-log.events` | Audit log action types, including channel and role reorders. |
| `audit-log.reason` | `X-Audit-Log-Reason` takes 1 to 512 characters (characters, not bytes). |
| `rate-limits.invalid-requests` | Too many 401/403/429 responses get an IP banned for a while. |
| `uploads.size-limit` | Interactions carry the upload limit; the default is 20 MiB per file. |
| `gateway.request-guild-members` | The full member list comes over the gateway in chunks, and the request can be rate limited. |
| `application-commands.required-options-first` | Required options must come before optional ones; Discord refuses the command. discord.js only checks this in builders from 14.29 on. |

Each rule has a test in [`tests/conformance.test.ts`](tests/conformance.test.ts) or [`tests/commandChecks.test.ts`](tests/commandChecks.test.ts).

## Staying in sync with Discord

Pinned today (see [`official/source.json`](official/source.json)):

- OpenAPI spec: `discord/discord-api-spec` as of 2026-12-22
- Developer docs: `discord/discord-api-docs` as of 2026-12-23
- Change log reviewed through December 23, 2026
- discord.js 14.29.0, discord-api-types 0.38.65

```sh
npm run drift                  # compare with Discord's latest; exit code 1 if anything changed
npm run drift -- --simulate    # also run the tests against the latest spec
npm run drift -- --update      # re-pin to the latest, then fix whatever the tests show
```

The report lists added, removed and changed API routes (marking the ones the fake server answers), the rules whose doc sections changed with the changed lines, new change log entries, and library version changes. The [drift workflow](.github/workflows/drift.yml) runs this every week and opens an issue labeled `discord-drift` with the report.

## Scope and limits

strictguild aims to be strict about what it models and honest about what it does not.

- One guild per `FakeDiscordGuild`, with one bot. DMs from the bot are recorded.
- 42 REST routes are implemented: guilds, channels, roles, members, bans, permission overwrites, messages, webhooks, audit logs and interaction responses. A call to any other route is reported, not silently accepted.
- Not modeled: voice, threads, OAuth2 flows, registering commands with Discord (use `findCommandProblems()` on your command definitions instead), per-route rate limit buckets, sharding. Each rule's `notModeled` field in the catalog lists the details it leaves out.
- It hooks into discord.js internals (the REST request function and the gateway packet handlers), so it works with discord.js v14 only. Tested with the pinned 14.29.0 and with 14.26.5.

## Requirements

- Node.js 22 or newer
- discord.js 14.26.5 or newer within v14 (peer dependency)
- A way to run TypeScript tests, such as [tsx](https://github.com/privatenumber/tsx). Plain JavaScript works too.

## Contributing

Issues and pull requests are welcome, in English or Korean. If your bot hits a Discord behavior strictguild does not model, an issue with the official doc section is the most useful report. See [CONTRIBUTING.md](CONTRIBUTING.md) for how rules are added and how drift is handled.

## License

[MIT](LICENSE). The bundled OpenAPI spec is © Discord, under the MIT license ([`official/LICENSE-discord-api-spec`](official/LICENSE-discord-api-spec)). See [NOTICE.md](NOTICE.md).

strictguild is not affiliated with, endorsed by, or sponsored by Discord Inc. "Discord" is a trademark of Discord Inc., used here only to describe what this project works with.
