#!/usr/bin/env node
'use strict';

/**
 * Checks whether Discord has changed.
 *
 * The fake Discord server (src/fakeDiscordGuild.ts) follows official sources pinned in this repository:
 *   - Request and response shapes: the official OpenAPI spec (official/openapi.json)
 *   - Behavior rules: a rule catalog that points to sections of the official docs (rules/catalog.json)
 *   - The last reviewed change log entry and the pinned library versions (official/source.json)
 * This script compares the pinned copies with Discord's latest and reports what changed.
 *
 *   node scripts/drift.js              Compare only. Exits with code 1 if anything changed.
 *   node scripts/drift.js --simulate   Also run the simulation tests against the latest spec
 *                                      (the pinned copy is left as is).
 *   node scripts/drift.js --update     Re-pin to the latest. Then run the tests and fix what breaks.
 *   node scripts/drift.js --json       Print the report as JSON.
 *   --upstream-dir <dir>               Read from <dir>/discord-api-spec and <dir>/discord-api-docs
 *                                      (git clones) instead of GitHub.
 *
 * `npm run drift` runs the same script; pass options after `--` (for example `npm run drift -- --simulate`).
 *
 * Exit codes: 0 = no changes, 1 = changes found, 2 = could not check (network error, etc.).
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const official = require('../src/officialSource');

const ROOT = path.join(__dirname, '..');
const FILES = {
    source: 'official/source.json',
    spec: 'official/openapi.json',
    catalog: 'rules/catalog.json',
    fake: 'src/fakeDiscordGuild.ts',
};
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const USER_AGENT = 'strictguild-drift-check';

function readText(relative) {
    return fs.readFileSync(path.join(ROOT, relative), 'utf8');
}

function installedVersion(name) {
    try {
        return JSON.parse(readText(`node_modules/${name}/package.json`)).version ?? null;
    } catch {
        return null;
    }
}

function readPinned() {
    const source = JSON.parse(readText(FILES.source));
    const installed = {};
    for (const name of Object.keys(source.libraries ?? {}))
        installed[name] = installedVersion(name);
    return {
        source,
        specText: readText(FILES.spec),
        catalog: JSON.parse(readText(FILES.catalog)),
        fakeSource: readText(FILES.fake),
        installed,
    };
}

// ── Reading the latest upstream copies ─────────────────────────────────────

async function fetchText(url, accept) {
    // Unauthenticated GitHub API calls are limited to 60 an hour per IP, which CI runners share.
    // Only api.github.com gets the token; raw file downloads do not need it.
    const token = process.env.GITHUB_TOKEN?.trim();
    const auth =
        token && new URL(url).hostname === 'api.github.com'
            ? { Authorization: `Bearer ${token}` }
            : {};
    const response = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, ...(accept ? { Accept: accept } : {}), ...auth },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`${url} → HTTP ${response.status}`);
    return response.text();
}

function githubUpstream() {
    return {
        async latestCommit(repository, branch, filePath) {
            const query = new URLSearchParams({ sha: branch, per_page: '1' });
            if (filePath) query.set('path', filePath);
            const text = await fetchText(
                `https://api.github.com/repos/${repository}/commits?${query}`,
                'application/vnd.github+json',
            );
            const [commit] = JSON.parse(text);
            if (!commit?.sha) throw new Error(`${repository}: could not read the latest commit`);
            return { sha: commit.sha, committedAt: commit.commit?.committer?.date ?? null };
        },
        readFile(repository, commit, filePath) {
            return fetchText(
                `https://raw.githubusercontent.com/${repository}/${commit}/${filePath}`,
            );
        },
    };
}

function git(cwd, args) {
    // The spec is over 1 MiB, which is where spawnSync stops reading by default.
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES });
    if (result.status !== 0) {
        const why = result.error?.message ?? result.stderr;
        throw new Error(`git ${args.join(' ')} failed: ${why}`);
    }
    return result.stdout;
}

function localUpstream(directory) {
    const clone = (repository) => path.join(directory, repository.split('/')[1]);
    return {
        async latestCommit(repository, _branch, filePath) {
            const format = ['log', '-1', '--format=%H %cI'];
            const [sha, committedAt] = git(clone(repository), [
                ...format,
                ...(filePath ? ['--', filePath] : []),
            ])
                .trim()
                .split(' ');
            return { sha, committedAt };
        },
        async readFile(repository, commit, filePath) {
            return git(clone(repository), ['show', `${commit}:${filePath}`]);
        },
    };
}

// ── Report ─────────────────────────────────────────────────────────────────

const short = (sha) => (sha ? sha.slice(0, 8) : '?');
const day = (iso) => (iso ? iso.slice(0, 10) : '?');

function printReport(report) {
    const lines = [];
    const { spec, docs, changeLog } = report;

    lines.push('Discord official sources: pinned vs. latest');
    lines.push('');
    lines.push(
        `■ API spec (${spec.pinned.repository}) pinned ${short(spec.pinned.commit)} (${day(spec.pinned.committedAt)}) → latest ${short(spec.latest.sha)} (${day(spec.latest.committedAt)})`,
    );
    if (!spec.changed) {
        lines.push('  No changes');
    } else {
        const served = new Set(
            spec.fakeRoutes.map((route) => route.operation).filter((operation) => operation),
        );
        const mark = (key) => (served.has(key) ? '★' : ' ');
        const { operations, components } = spec.diff;
        lines.push(
            `  Routes: ${operations.added.length} added · ${operations.removed.length} removed · ${operations.changed.length} changed / Components: ${components.added.length} added · ${components.removed.length} removed · ${components.changed.length} changed`,
        );
        lines.push('  (★ = a route the fake Discord server answers)');
        for (const key of operations.removed) lines.push(`  ${mark(key)} removed  ${key}`);
        for (const entry of operations.changed) {
            const why = [entry.own ? 'the route itself' : null, ...entry.via.slice(0, 6)]
                .filter(Boolean)
                .join(', ');
            const more = entry.via.length > 6 ? ` and ${entry.via.length - 6} more` : '';
            lines.push(`  ${mark(entry.key)} changed  ${entry.key}  ← ${why}${more}`);
        }
        for (const key of operations.added) lines.push(`    added    ${key}`);
    }
    const unknownRoutes = spec.fakeRoutes.filter((route) => route.operation === null);
    for (const route of unknownRoutes) {
        lines.push(
            `  ! The fake server answers ${route.method} ${route.pattern}, but the latest spec has no such route`,
        );
    }

    lines.push('');
    lines.push(
        `■ Developer docs (${docs.pinned.repository}) pinned ${short(docs.pinned.commit)} (${day(docs.pinned.committedAt)}) → latest ${short(docs.latest.sha)} (${day(docs.latest.committedAt)})`,
    );
    const moved = docs.rules.filter((rule) => rule.status !== 'unchanged');
    if (!docs.rules.length) {
        lines.push(
            '  The docs have not changed, so the sections the rules cite have not changed either',
        );
    } else if (!moved.length) {
        lines.push(`  All ${docs.rules.length} sections cited by the rules are unchanged`);
    } else {
        const label = {
            changed: 'content changed',
            missing: 'section not found (heading renamed or removed)',
            ambiguous: 'more than one section has this heading',
            unpinned: 'no fingerprint yet',
        };
        for (const rule of moved) {
            lines.push(`  ! ${rule.id}: ${label[rule.status]} — ${rule.path} § ${rule.heading}`);
            for (const line of rule.diff ?? []) lines.push(`      ${line}`);
        }
    }

    lines.push('');
    lines.push(
        `■ Change log (last reviewed entry: ${report.reviewedThrough.date} — ${report.reviewedThrough.title})`,
    );
    if (!changeLog.markerFound) {
        lines.push(
            '  ! The last reviewed entry was not found in the change log. Review the recent entries again.',
        );
    }
    if (!changeLog.newEntries.length && changeLog.markerFound) lines.push('  No new entries');
    for (const entry of changeLog.newEntries) {
        lines.push(`  + ${entry.date} [${entry.tags.join(', ')}] ${entry.title}`);
        if (entry.description) lines.push(`      ${entry.description}`);
    }

    lines.push('');
    lines.push('■ Installed libraries');
    for (const library of report.libraries) {
        const same = library.pinned === library.installed;
        lines.push(
            `  ${same ? ' ' : '!'} ${library.name} pinned ${library.pinned} · installed ${library.installed ?? 'missing'}`,
        );
    }

    lines.push('');
    if (!report.drift) {
        lines.push(
            'Result: no changes. The fake Discord server follows the same sources as the latest Discord.',
        );
    } else {
        lines.push('Result: changes found. Work through these steps in order:');
        lines.push(
            '  1. node scripts/drift.js --simulate   See whether the simulation tests break on the latest spec',
        );
        lines.push(
            '  2. Read the changed rule sections and the new change log entries, then update the rule',
        );
        lines.push(
            "     statements in rules/catalog.json and the fake server's behavior. If a change affects",
        );
        lines.push('     your bot, reproduce it in a test scenario first, then fix the bot');
        lines.push('  3. node scripts/drift.js --update     Re-pin to the latest sources');
        lines.push('  4. npm test                           Run the tests');
    }
    console.log(lines.join('\n'));
}

// ── Re-pin ─────────────────────────────────────────────────────────────────

async function formatJson(relative, value) {
    const raw = `${JSON.stringify(value, null, 4)}\n`;
    try {
        const prettier = require('prettier');
        const file = path.join(ROOT, relative);
        const config = (await prettier.resolveConfig(file)) ?? {};
        return await prettier.format(raw, { ...config, filepath: file });
    } catch {
        return raw;
    }
}

async function applyUpdate(report, pinned) {
    const written = [];
    const source = structuredClone(pinned.source);
    if (report.spec.text !== null) {
        fs.writeFileSync(path.join(ROOT, FILES.spec), report.spec.text);
        written.push(FILES.spec);
    }
    source.spec.commit = report.spec.latest.sha;
    source.spec.committedAt = report.spec.latest.committedAt;
    source.spec.canonicalSha256 =
        report.spec.canonicalSha256 ?? official.canonicalJsonSha256(pinned.specText);
    source.docs.commit = report.docs.latest.sha;
    source.docs.committedAt = report.docs.latest.committedAt;
    if (report.changeLog.newest) source.changeLog.reviewedThrough = report.changeLog.newest;
    for (const library of report.libraries) {
        if (library.installed) source.libraries[library.name] = library.installed;
    }
    fs.writeFileSync(path.join(ROOT, FILES.source), await formatJson(FILES.source, source));
    written.push(FILES.source);

    const catalog = structuredClone(pinned.catalog);
    const unresolved = [];
    for (const rule of catalog.rules) {
        for (const cited of rule.sources ?? []) {
            const found = report.docs.rules.find(
                (entry) =>
                    entry.id === rule.id &&
                    entry.path === cited.path &&
                    entry.heading === cited.heading,
            );
            if (!found) continue;
            if (found.sha256 && found.status !== 'ambiguous') cited.sha256 = found.sha256;
            else unresolved.push(`${rule.id}: ${cited.path} § ${cited.heading}`);
        }
    }
    fs.writeFileSync(path.join(ROOT, FILES.catalog), await formatJson(FILES.catalog, catalog));
    written.push(FILES.catalog);

    console.log(`\nRe-pinned: ${written.join(', ')}`);
    if (unresolved.length) {
        console.log(
            'Some rules cite sections that could not be resolved. Fix their path and heading in rules/catalog.json:',
        );
        for (const line of unresolved) console.log(`  ! ${line}`);
    }
    console.log('Now run the tests and fix whatever breaks: npm test');
    return unresolved.length === 0;
}

// ── Simulate against the latest spec ───────────────────────────────────────

/** Test files under tests/ and examples/ that run a bot against the fake server. */
function simulationTests() {
    const found = [];
    const walk = (relative) => {
        for (const entry of fs.readdirSync(path.join(ROOT, relative), { withFileTypes: true })) {
            const child = path.posix.join(relative, entry.name);
            if (entry.isDirectory()) walk(child);
            else if (
                entry.name.endsWith('.test.ts') &&
                /from '(?:\.\.\/)+src(?:\/fakeDiscordGuild)?'/u.test(
                    fs.readFileSync(path.join(ROOT, child), 'utf8'),
                )
            )
                found.push(child);
        }
    };
    for (const relative of ['tests', 'examples']) {
        if (fs.existsSync(path.join(ROOT, relative))) walk(relative);
    }
    return found.sort();
}

function simulate(report, pinned) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-drift-'));
    const specPath = path.join(directory, 'openapi.json');
    fs.writeFileSync(specPath, report.spec.text ?? pinned.specText);
    const tests = simulationTests();
    console.log(
        `\nRunning the simulation tests against the latest spec (${short(report.spec.latest.sha)}): ${tests.length} files`,
    );
    let failed = 0;
    for (const name of tests) {
        const result = spawnSync(
            process.execPath,
            ['--import', 'tsx', '--test', name],
            {
                cwd: ROOT,
                encoding: 'utf8',
                env: { ...process.env, DISCORD_OFFICIAL_SPEC_PATH: specPath },
                maxBuffer: MAX_OUTPUT_BYTES,
            },
        );
        const ok = result.status === 0;
        if (!ok) failed += 1;
        console.log(`  ${ok ? 'pass' : 'FAIL'}  ${name}`);
        if (!ok) {
            const tail = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim().split('\n');
            for (const line of tail.slice(-25)) console.log(`      ${line}`);
        }
    }
    fs.rmSync(directory, { recursive: true, force: true });
    return failed === 0;
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main() {
    const args = process.argv.slice(2);
    const flag = (name) => args.includes(name);
    const upstreamDirIndex = args.indexOf('--upstream-dir');
    const upstream =
        upstreamDirIndex >= 0
            ? localUpstream(path.resolve(args[upstreamDirIndex + 1] ?? ''))
            : githubUpstream();

    const pinned = readPinned();
    let report;
    try {
        report = await official.checkDrift(pinned, upstream);
    } catch (error) {
        console.error(`Could not read Discord's official sources: ${error.message}`);
        process.exit(2);
    }
    report.reviewedThrough = pinned.source.changeLog.reviewedThrough;

    if (flag('--json')) {
        const { text, ...spec } = report.spec;
        void text;
        console.log(JSON.stringify({ ...report, spec }, null, 2));
    } else {
        printReport(report);
    }

    let ok = !report.drift;
    if (flag('--simulate')) ok = simulate(report, pinned) && ok;
    if (flag('--update')) ok = await applyUpdate(report, pinned);
    process.exit(ok ? 0 : 1);
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error);
        process.exit(2);
    });
}

module.exports = { localUpstream };
