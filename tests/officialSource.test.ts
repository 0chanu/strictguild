/**
 * Checks that the official Discord sources pinned in this repository agree with each other, and that drift
 * detection (`scripts/drift.js`) actually catches changes. No network access.
 *
 * If this test fails:
 * - A library version differs → discord.js (or another pinned library) was upgraded. Check Discord for
 *   changes with `node scripts/drift.js`, then re-pin with `--update`.
 * - The spec fingerprint differs → `official/openapi.json` was edited by hand. Only change it with the
 *   script's `--update`.
 * - A file or symbol listed in the rule catalog is missing → a change to the fake server removed the code
 *   that enforces a rule.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { findUnsupportedKeywords } from '../src/spec/openApiValidator';
import { DiscordRestContract, loadOfficialSpec } from '../src/spec/restContract';

interface CommitRef {
    sha: string;
    committedAt: string | null;
}

interface Upstream {
    latestCommit(repository: string, branch: string, filePath?: string): Promise<CommitRef>;
    readFile(repository: string, commit: string, filePath: string): Promise<string>;
}

interface RuleSource {
    path: string;
    heading: string;
    sha256: string;
}

interface Rule {
    id: string;
    statement: string;
    sources: RuleSource[];
    fake: { file: string; symbols: string[] };
    tests: string[];
    bot?: string[];
}

interface DriftReport {
    drift: boolean;
    spec: {
        changed: boolean;
        diff: {
            operations: {
                added: string[];
                removed: string[];
                changed: Array<{ key: string; own: boolean; via: string[] }>;
            };
        } | null;
        fakeRoutes: Array<{ method: string; pattern: string; operation: string | null }>;
    };
    docs: { rules: Array<{ id: string; status: string; diff: string[] | null }> };
    changeLog: { markerFound: boolean; newEntries: Array<{ date: string; title: string }> };
    libraries: Array<{ name: string; pinned: string; installed: string | null }>;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const official = require('../src/officialSource.js') as {
    canonicalJsonSha256(text: string): string;
    sha256(text: string): string;
    findSection(markdown: string, heading: string): { text: string | null; matches: number };
    diffLines(before: string, after: string): string[];
    parseChangeLog(
        markdown: string,
    ): Array<{ date: string; tags: string[]; title: string; description: string }>;
    fakeRouteOperations(
        spec: unknown,
        fakeSource: string,
    ): Array<{ method: string; pattern: string; operation: string | null }>;
    checkDrift(pinned: unknown, upstream: Upstream): Promise<DriftReport>;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { localUpstream } = require('../scripts/drift.js') as {
    localUpstream(directory: string): Upstream;
};

const root = process.cwd();
const read = (relative: string) => fs.readFileSync(path.join(root, relative), 'utf8');
const readJson = <T>(relative: string) => JSON.parse(read(relative)) as T;

const SOURCE_PATH = 'official/source.json';
const SPEC_PATH = 'official/openapi.json';
const CATALOG_PATH = 'rules/catalog.json';
const FAKE_PATH = 'src/fakeDiscordGuild.ts';

interface PinnedSource {
    spec: {
        repository: string;
        branch: string;
        path: string;
        commit: string;
        canonicalSha256: string;
    };
    docs: { repository: string; branch: string; commit: string };
    changeLog: { path: string; reviewedThrough: { date: string; title: string } };
    libraries: Record<string, string>;
}

function pinnedFilesAgree(): void {
    const source = readJson<PinnedSource>(SOURCE_PATH);
    assert.equal(
        official.canonicalJsonSha256(read(SPEC_PATH)),
        source.spec.canonicalSha256,
        'The pinned spec file must match the fingerprint in source.json. Only change the spec with `node scripts/drift.js --update`.',
    );
    for (const [name, version] of Object.entries(source.libraries)) {
        const installed = readJson<{ version: string }>(`node_modules/${name}/package.json`);
        assert.equal(
            installed.version,
            version,
            `The installed ${name} version has changed. Check Discord for changes with \`node scripts/drift.js\`, then re-pin with \`--update\`.`,
        );
    }
    assert.deepEqual(
        findUnsupportedKeywords(loadOfficialSpec()),
        [],
        'The spec uses JSON Schema keywords the validator does not support. Implement them in src/spec/openApiValidator.ts.',
    );
}

function catalogIsBackedByCode(): void {
    const catalog = readJson<{ rules: Rule[] }>(CATALOG_PATH);
    assert.ok(catalog.rules.length >= 10, 'The rule catalog must not be empty.');
    const ids = new Set<string>();
    for (const rule of catalog.rules) {
        assert.ok(!ids.has(rule.id), `Duplicate rule ID: ${rule.id}`);
        ids.add(rule.id);
        assert.ok(rule.statement.trim().length > 20, `${rule.id}: write the rule in our own words.`);
        assert.ok(
            rule.sources.length > 0,
            `${rule.id}: the rule must cite at least one section of the official docs.`,
        );
        for (const cited of rule.sources) {
            assert.match(
                cited.sha256,
                /^[0-9a-f]{64}$/u,
                `${rule.id}: ${cited.path} § ${cited.heading} has no fingerprint. Fill it in with \`node scripts/drift.js --update\`.`,
            );
        }
        const fakeSource = read(rule.fake.file);
        for (const symbol of rule.fake.symbols) {
            assert.ok(
                fakeSource.includes(symbol),
                `${rule.id}: \`${symbol}\`, which enforces this rule, is missing from ${rule.fake.file}.`,
            );
        }
        assert.ok(rule.tests.length > 0, `${rule.id}: the rule must have a test that checks it.`);
        for (const test of rule.tests) {
            assert.ok(fs.existsSync(path.join(root, test)), `${rule.id}: ${test} does not exist.`);
        }
        assert.ok(
            read(rule.tests[0]!).includes(rule.id),
            `${rule.id}: ${rule.tests[0]} must reference this rule ID in its checks.`,
        );
        for (const file of rule.bot ?? []) {
            assert.ok(fs.existsSync(path.join(root, file)), `${rule.id}: ${file} does not exist.`);
        }
    }
}

function fakeRoutesExistInTheSpec(): void {
    const routes = official.fakeRouteOperations(loadOfficialSpec(), read(FAKE_PATH));
    assert.ok(
        routes.length >= 30,
        'Could not read the routes of the fake server (check whether the route declarations changed shape).',
    );
    assert.deepEqual(
        routes.filter((route) => route.operation === null),
        [],
        'The fake server answers routes that are not in the official spec.',
    );
    const contract = new DiscordRestContract();
    assert.ok(contract.listOperations().includes('GET /guilds/{guild_id}/channels'));
}

function sectionsAreCutLikeTheDocs(): void {
    const page = [
        '# Title',
        'intro',
        '```py',
        '# not a heading',
        '```',
        '## First',
        'a  ',
        '###### Table',
        'row',
        '## Second',
        'b',
        '',
    ].join('\r\n');
    assert.equal(official.findSection(page, 'First').text, '## First\na\n###### Table\nrow');
    assert.equal(official.findSection(page, 'table').text, '###### Table\nrow');
    assert.equal(official.findSection(page, 'Second').text, '## Second\nb');
    assert.equal(official.findSection(page, 'not a heading').text, null);
    assert.equal(official.findSection(`${page}\n## First\nagain`, 'First').matches, 2);
    assert.deepEqual(official.diffLines('a\nb\nc', 'a\nB\nc\nd'), ['- b', '+ B', '+ d']);
}

function changeLogIsParsed(): void {
    const page = [
        '<Update label="November 3, 2026" tags={["HTTP API", "Gateway"]} rss={{',
        '    title: "A \\"quoted\\" change",',
        '    description: "What changed"',
        '}}>',
        'body',
        '</Update>',
        '<Update label="October 30, 2026" tags={["HTTP API"]} rss={{',
        '    title: "Older",',
        '    description: "Old"',
        '}}>',
        '</Update>',
    ].join('\n');
    assert.deepEqual(official.parseChangeLog(page), [
        {
            date: 'November 3, 2026',
            tags: ['HTTP API', 'Gateway'],
            title: 'A "quoted" change',
            description: 'What changed',
        },
        { date: 'October 30, 2026', tags: ['HTTP API'], title: 'Older', description: 'Old' },
    ]);
}

// ── Drift detection ────────────────────────────────────────────────────────

const SPEC_REPO = 'discord/discord-api-spec';
const DOCS_REPO = 'discord/discord-api-docs';

function miniSpec(overrides: { memberNick?: unknown; extraPath?: boolean } = {}) {
    return {
        openapi: '3.1.0',
        paths: {
            '/guilds/{guild_id}/channels': {
                get: { responses: { '200': { description: 'ok' } } },
            },
            '/guilds/{guild_id}/members/{user_id}': {
                get: {
                    responses: {
                        '200': {
                            content: {
                                'application/json': {
                                    schema: { $ref: '#/components/schemas/Member' },
                                },
                            },
                        },
                    },
                },
            },
            ...(overrides.extraPath
                ? { '/guilds/{guild_id}/new-thing': { get: { responses: {} } } }
                : {}),
        },
        components: {
            schemas: {
                Member: {
                    type: 'object',
                    properties: { user: { $ref: '#/components/schemas/User' } },
                },
                User: {
                    type: 'object',
                    properties: { nick: overrides.memberNick ?? { type: 'string' } },
                },
            },
        },
    };
}

const DOC_PAGE = (rule: string) =>
    `# Permissions\n\n## Permission Hierarchy\n\n${rule}\n\n## Other\n`;
const CHANGE_LOG = (entries: Array<[string, string]>) =>
    entries
        .map(
            ([date, title]) =>
                `<Update label="${date}" tags={["HTTP API"]} rss={{\n title: "${title}",\n description: "d"\n}}>\n</Update>`,
        )
        .join('\n');

function world(options: {
    spec?: unknown;
    specCommit?: string;
    doc?: string;
    docsCommit?: string;
    changeLog?: string;
}): Upstream {
    const files = new Map<string, string>([
        [`${SPEC_REPO}@spec-1:specs/openapi.json`, JSON.stringify(miniSpec())],
        [`${SPEC_REPO}@spec-2:specs/openapi.json`, JSON.stringify(options.spec ?? miniSpec())],
        [`${DOCS_REPO}@docs-1:developers/topics/permissions.mdx`, DOC_PAGE('Bots act below.')],
        [
            `${DOCS_REPO}@docs-2:developers/topics/permissions.mdx`,
            options.doc ?? DOC_PAGE('Bots act below.'),
        ],
        [
            `${DOCS_REPO}@docs-2:developers/change-log.mdx`,
            options.changeLog ?? CHANGE_LOG([['October 30, 2026', 'Reviewed']]),
        ],
    ]);
    return {
        async latestCommit(repository) {
            return repository === SPEC_REPO
                ? { sha: options.specCommit ?? 'spec-1', committedAt: '2026-11-06T00:00:00Z' }
                : { sha: options.docsCommit ?? 'docs-1', committedAt: '2026-11-10T00:00:00Z' };
        },
        async readFile(repository, commit, filePath) {
            const text = files.get(`${repository}@${commit}:${filePath}`);
            if (text === undefined) throw new Error(`no ${repository}@${commit}:${filePath}`);
            return text;
        },
    };
}

function pinnedWorld(installed: Record<string, string> = { 'discord.js': '14.26.5' }) {
    const specText = JSON.stringify(miniSpec());
    return {
        source: {
            spec: {
                repository: SPEC_REPO,
                branch: 'main',
                path: 'specs/openapi.json',
                commit: 'spec-1',
                canonicalSha256: official.canonicalJsonSha256(specText),
            },
            docs: { repository: DOCS_REPO, branch: 'main', commit: 'docs-1' },
            changeLog: {
                path: 'developers/change-log.mdx',
                reviewedThrough: { date: 'October 30, 2026', title: 'Reviewed' },
            },
            libraries: { 'discord.js': '14.26.5' },
        },
        specText,
        catalog: {
            rules: [
                {
                    id: 'permissions.role-hierarchy',
                    sources: [
                        {
                            path: 'developers/topics/permissions.mdx',
                            heading: 'Permission Hierarchy',
                            sha256: official.sha256('## Permission Hierarchy\n\nBots act below.'),
                        },
                    ],
                },
            ],
        },
        fakeSource: "if (method === 'GET' && is('/guilds/:g/channels')) return 1;",
        installed,
    };
}

async function driftIsDetected(): Promise<void> {
    const same = await official.checkDrift(pinnedWorld(), world({}));
    assert.equal(same.drift, false, 'When the pinned and latest copies match, no drift is reported.');

    // A new commit with the same content (one that changed other files) does not count as drift.
    const reformatted = await official.checkDrift(
        pinnedWorld(),
        world({ specCommit: 'spec-2', docsCommit: 'docs-2' }),
    );
    assert.equal(reformatted.drift, false);

    const specChanged = await official.checkDrift(
        pinnedWorld(),
        world({
            specCommit: 'spec-2',
            spec: miniSpec({ memberNick: { type: ['string', 'null'] }, extraPath: true }),
        }),
    );
    assert.equal(specChanged.drift, true);
    assert.deepEqual(specChanged.spec.diff?.operations.added, ['GET /guilds/{guild_id}/new-thing']);
    // Even if the route itself is unchanged, it counts as changed when a component it sends or receives
    // (Member → User) changes.
    assert.deepEqual(specChanged.spec.diff?.operations.changed, [
        { key: 'GET /guilds/{guild_id}/members/{user_id}', own: false, via: ['schemas/User'] },
    ]);

    const ruleChanged = await official.checkDrift(
        pinnedWorld(),
        world({ docsCommit: 'docs-2', doc: DOC_PAGE('Bots act below, except owners.') }),
    );
    assert.equal(ruleChanged.drift, true);
    assert.deepEqual(
        ruleChanged.docs.rules.map((rule) => [rule.id, rule.status, rule.diff]),
        [
            [
                'permissions.role-hierarchy',
                'changed',
                ['- Bots act below.', '+ Bots act below, except owners.'],
            ],
        ],
    );

    const ruleRenamed = await official.checkDrift(
        pinnedWorld(),
        world({ docsCommit: 'docs-2', doc: '# Permissions\n\n## Role Order\n\nBots act below.\n' }),
    );
    assert.equal(ruleRenamed.docs.rules[0]?.status, 'missing');
    assert.equal(ruleRenamed.drift, true);

    const announced = await official.checkDrift(
        pinnedWorld(),
        world({
            docsCommit: 'docs-2',
            changeLog: CHANGE_LOG([
                ['November 12, 2026', 'Something new'],
                ['October 30, 2026', 'Reviewed'],
            ]),
        }),
    );
    assert.equal(announced.drift, true);
    assert.deepEqual(
        announced.changeLog.newEntries.map((entry) => entry.title),
        ['Something new'],
    );

    const upgraded = await official.checkDrift(pinnedWorld({ 'discord.js': '14.27.0' }), world({}));
    assert.equal(
        upgraded.drift,
        true,
        'An installed discord.js that differs from the pinned version must be reported as drift.',
    );

    const routeGone = await official.checkDrift(
        {
            ...pinnedWorld(),
            fakeSource: "if (method === 'GET' && is('/guilds/:g/gone')) return 1;",
        },
        world({}),
    );
    assert.equal(
        routeGone.drift,
        true,
        'A route the fake server answers that is missing from the spec must be reported.',
    );
}

/** `--upstream-dir`: the spec is over 1 MiB, more than spawnSync reads unless told otherwise. */
async function largeFilesAreReadFromClones(): Promise<void> {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-clone-'));
    try {
        const clone = path.join(directory, 'discord-api-spec');
        fs.mkdirSync(clone);
        const text = 'x'.repeat(3 * 1024 * 1024);
        fs.writeFileSync(path.join(clone, 'big.json'), text);
        for (const args of [
            ['init', '-q'],
            ['add', '.'],
            ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'big'],
        ])
            assert.equal(spawnSync('git', args, { cwd: clone }).status, 0, `git ${args[0]}`);
        const upstream = localUpstream(directory);
        const { sha } = await upstream.latestCommit(SPEC_REPO, 'main', 'big.json');
        assert.equal((await upstream.readFile(SPEC_REPO, sha, 'big.json')).length, text.length);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

test('drift reads large files from local clones', largeFilesAreReadFromClones);
test('the pinned spec, catalog and libraries agree', pinnedFilesAgree);
test('every rule is backed by code, a test and a fingerprinted doc section', catalogIsBackedByCode);
test('every route the fake server answers exists in the official spec', fakeRoutesExistInTheSpec);
test('doc sections are cut the way the docs are written', sectionsAreCutLikeTheDocs);
test('the change log is parsed', changeLogIsParsed);
test('drift is detected', driftIsDetected);
