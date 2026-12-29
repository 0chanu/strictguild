# Contributing to strictguild

Thanks for helping. Issues and pull requests are welcome in English or Korean (한국어로 써도 됩니다).

The one promise this project makes: **the fake server must never be more forgiving than Discord.** A fake that accepts what Discord refuses hides bugs, which is worse than no fake at all. Every change is judged against that.

## Setup

```sh
npm ci
npm test            # all tests (Node's test runner with tsx)
npm run typecheck
npm run build       # compiles src/ to dist/
npm run drift       # compares the pinned Discord sources with the latest
```

Node.js 22 or newer.

## Where things are

| Path | What it is |
| --- | --- |
| `src/fakeDiscordGuild.ts` | The fake guild: REST routes, gateway events, permission math, people's actions |
| `src/fake/` | Rules that are easier to read on their own (audit log merging, channel obfuscation, interaction deadlines, message components and their rules, modal answers) |
| `src/spec/` | The OpenAPI validator and the request/response contract checked on every call |
| `src/commandChecks.ts` | Checks for command definitions Discord refuses but discord.js accepts |
| `src/officialSource.js` | Fingerprints, doc section cutting, change log parsing and drift comparison |
| `official/` | The pinned OpenAPI spec and `source.json` (pinned commits, reviewed change log entry, library versions) |
| `rules/catalog.json` | The behavior rules, each with its doc sources, the code that enforces it and its tests |
| `scripts/drift.js` | `npm run drift` |
| `tests/` | `conformance.test.ts` (does the fake behave like Discord), `officialSource.test.ts` (do the pinned sources agree, is drift detected), `commandChecks.test.ts` |
| `examples/` | A small bot and its tests, also run by `npm test` |

## Adding or changing a rule

1. **Find the official source.** A rule needs a section of the [developer docs](https://github.com/discord/discord-api-docs) (or a field in the OpenAPI spec) behind it. If you confirmed behavior on a live server that the docs do not spell out, say so in the rule's `observed` field, with the date.
2. **Write the test first** in `tests/conformance.test.ts`, under the rule ID. Drive it through a real discord.js `Client`, the way a bot would, and assert both what Discord accepts and what it refuses (status and error code).
3. **Add the rule to `rules/catalog.json`.**
   - `statement`: the rule in your own words. Do not paste doc text; the docs are CC BY-SA 4.0.
   - `sources`: `path` and `heading` of each doc section. Leave `sha256` empty and run `npm run drift -- --update` to fill it in (or compute it with `sectionSha256` in `src/officialSource.js`).
   - `fake`: the file and the symbols that enforce the rule. A test checks they exist.
   - `tests`: the test files. The first one must mention the rule ID.
   - `notModeled`: what the fake leaves out, so nobody relies on it.
4. **Make the fake follow it** until the test passes. Keep responses within the OpenAPI spec; every response is validated.
5. Run `npm test` and `npm run typecheck`.

## When Discord changes

The weekly [drift workflow](.github/workflows/drift.yml) opens an issue labeled `discord-drift`. To resolve it:

1. `npm run drift -- --simulate` runs the tests against the latest spec without changing the pinned copy.
2. Read the changed doc sections and the new change log entries. Update the rule statements in `rules/catalog.json` and the fake's behavior. If a change affects bots, add or adjust a conformance test that shows it.
3. `npm run drift -- --update` re-pins the spec, the doc commit, the fingerprints, the reviewed change log entry and the installed library versions.
4. `npm test`, then open a pull request that links the issue and summarizes what changed at Discord.

Upgrading discord.js or discord-api-types goes through the same steps: `tests/officialSource.test.ts` fails until the new versions are re-pinned.

## Pull requests

- One topic per pull request.
- Tests and the type check pass.
- No secrets, tokens or real user/guild IDs in tests or fixtures. IDs are generated with `snowflakeAt()`.
- Code comments explain why, briefly. Write them in English.
