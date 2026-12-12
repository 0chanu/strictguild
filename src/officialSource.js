'use strict';

/**
 * Helpers for reading and comparing Discord's official sources (OpenAPI spec, developer docs, change log).
 *
 * Used by:
 * - `npm run drift` (`scripts/drift.js`): compares the pinned sources with Discord's latest versions.
 * - Tests: check that the pinned sources agree with each other (spec fingerprint, rule catalog, library
 *   versions).
 * - The fake Discord server (`src/fakeDiscordGuild.ts`): matches request paths to the spec's path templates.
 *
 * This file does no network or file I/O itself. How the latest versions are fetched is up to the `upstream`
 * passed to `checkDrift` (GitHub in real runs, in-memory in tests).
 *
 * The official docs (discord/discord-api-docs) are licensed CC BY-SA 4.0, so their text is not copied into
 * this repository. Rules are written in our own words, and the sections backing them are referenced only by
 * path, heading, and fingerprint (sha256).
 */

const crypto = require('node:crypto');

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function sha256(text) {
    return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Equal JSON values produce the same string regardless of key order, indentation, or line breaks. */
function stableStringify(value) {
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
            .join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

function canonicalJsonSha256(text) {
    return sha256(stableStringify(JSON.parse(text)));
}

// ── Doc sections ──────────────────────────────────────────────────────────

const HEADING = /^(#{1,6})\s+(.*?)\s*$/u;
const FENCE = /^\s*(`{3,}|~{3,})/u;

function headingText(raw) {
    return raw.replace(/\s+/gu, ' ').trim().toLowerCase();
}

/**
 * Finds the section a heading introduces (from the heading line up to, but not including, the next heading of
 * the same or higher level). `#` lines inside code blocks are not headings. If the heading appears more than
 * once, `matches` says so.
 */
function findSection(markdown, heading) {
    const lines = markdown.replace(/\r\n?/gu, '\n').split('\n');
    const wanted = headingText(heading);
    let fence = null;
    let start = -1;
    let end = -1;
    let level = 0;
    let matches = 0;
    for (let index = 0; index < lines.length; index += 1) {
        const fenceMatch = FENCE.exec(lines[index]);
        if (fenceMatch) {
            const mark = fenceMatch[1][0];
            if (!fence) fence = mark;
            else if (fence === mark) fence = null;
            continue;
        }
        if (fence) continue;
        const match = HEADING.exec(lines[index]);
        if (!match) continue;
        if (headingText(match[2]) === wanted) {
            matches += 1;
            if (start < 0) {
                start = index;
                level = match[1].length;
                continue;
            }
        }
        if (start >= 0 && end < 0 && match[1].length <= level) end = index;
    }
    if (start < 0) return { text: null, matches: 0 };
    const body = lines.slice(start, end < 0 ? lines.length : end).map((line) => line.trimEnd());
    while (body.length && body[body.length - 1] === '') body.pop();
    return { text: body.join('\n'), matches };
}

function sectionSha256(markdown, heading) {
    const { text } = findSection(markdown, heading);
    return text === null ? null : sha256(text);
}

/** Returns only the lines that differ between two sections, as `- old line` / `+ new line` (LCS-based). */
function diffLines(before, after, limit = 40) {
    const a = before.split('\n');
    const b = after.split('\n');
    const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i -= 1) {
        for (let j = b.length - 1; j >= 0; j -= 1) {
            table[i][j] =
                a[i] === b[j]
                    ? table[i + 1][j + 1] + 1
                    : Math.max(table[i + 1][j], table[i][j + 1]);
        }
    }
    const out = [];
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) {
            i += 1;
            j += 1;
        } else if (i < a.length && (j >= b.length || table[i + 1][j] >= table[i][j + 1])) {
            // For a changed line, show the old line first and the new one after it.
            out.push(`- ${a[i]}`);
            i += 1;
        } else {
            out.push(`+ ${b[j]}`);
            j += 1;
        }
    }
    if (out.length <= limit) return out;
    return [...out.slice(0, limit), `… ${out.length - limit} more changed lines`];
}

// ── Change log ────────────────────────────────────────────────────────────

function unescapeJsString(raw) {
    return raw.replace(/\\(.)/gu, '$1');
}

/** Reads the `<Update …>` entries in `developers/change-log.mdx` from the top (newest first). */
function parseChangeLog(markdown) {
    const entries = [];
    const chunks = markdown.replace(/\r\n?/gu, '\n').split(/(?=<Update\s)/u);
    for (const chunk of chunks) {
        const label = /^<Update\s+label="([^"]*)"/u.exec(chunk);
        if (!label) continue;
        const head = chunk.slice(0, 4000);
        const tags = /tags=\{\[([^\]]*)\]\}/u.exec(head);
        const title = /title:\s*"((?:[^"\\]|\\.)*)"/u.exec(head);
        const description = /description:\s*"((?:[^"\\]|\\.)*)"/u.exec(head);
        entries.push({
            date: label[1],
            tags: tags
                ? [...tags[1].matchAll(/"((?:[^"\\]|\\.)*)"/gu)].map((match) => match[1])
                : [],
            title: title ? unescapeJsString(title[1]) : '',
            description: description ? unescapeJsString(description[1]) : '',
        });
    }
    return entries;
}

/**
 * Entries above (newer than) the last reviewed entry. If the marked entry has disappeared, `markerFound` is
 * false.
 */
function changeLogEntriesAfter(entries, reviewedThrough) {
    const index = entries.findIndex(
        (entry) => entry.date === reviewedThrough.date && entry.title === reviewedThrough.title,
    );
    if (index < 0) return { markerFound: false, entries: entries.slice(0, 10) };
    return { markerFound: true, entries: entries.slice(0, index) };
}

// ── OpenAPI spec ──────────────────────────────────────────────────────────

/**
 * The spec path template matching a request path with `/api/v10` removed. The template with the most literal
 * segment matches wins.
 */
function matchPathTemplate(templates, requestPath) {
    const segments = requestPath.split('/').filter(Boolean);
    let best = null;
    for (const template of templates) {
        const parts = template.split('/').filter(Boolean);
        if (parts.length !== segments.length) continue;
        let literal = 0;
        const fits = parts.every((part, index) => {
            if (part.startsWith('{')) return true;
            if (part !== segments[index]) return false;
            literal += 1;
            return true;
        });
        if (fits && (!best || literal > best.literal)) best = { template, literal };
    }
    return best ? best.template : null;
}

function listOperations(spec) {
    const operations = [];
    for (const [template, pathItem] of Object.entries(spec.paths ?? {})) {
        for (const method of HTTP_METHODS) {
            if (pathItem && pathItem[method]) {
                operations.push({
                    key: `${method.toUpperCase()} ${template}`,
                    // Parameters shared at the path level are part of the operation's shape too.
                    shape: { operation: pathItem[method], shared: pathItem.parameters ?? [] },
                });
            }
        }
    }
    return operations.sort((left, right) => left.key.localeCompare(right.key));
}

function collectComponentRefs(node, out) {
    if (Array.isArray(node)) {
        for (const item of node) collectComponentRefs(item, out);
    } else if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
            if (key === '$ref' && typeof value === 'string' && value.startsWith('#/components/')) {
                out.add(value.slice('#/components/'.length));
            } else {
                collectComponentRefs(value, out);
            }
        }
    }
    return out;
}

function componentAt(spec, key) {
    const [kind, ...rest] = key.split('/');
    return spec.components?.[kind]?.[rest.join('/')];
}

/** Every component a node references directly or indirectly (`schemas/GuildResponse`). */
function componentClosure(spec, node) {
    const seen = new Set();
    const queue = [...collectComponentRefs(node, new Set())];
    while (queue.length) {
        const key = queue.pop();
        if (seen.has(key)) continue;
        seen.add(key);
        const target = componentAt(spec, key);
        if (target) queue.push(...collectComponentRefs(target, new Set()));
    }
    return seen;
}

function componentKeys(spec) {
    const keys = [];
    for (const [kind, group] of Object.entries(spec.components ?? {})) {
        for (const name of Object.keys(group ?? {})) keys.push(`${kind}/${name}`);
    }
    return keys;
}

/**
 * Differences between the pinned spec and the latest one.
 * - `operations.changed`: operations that changed themselves (`own`), or whose request/response components
 *   changed (`via`).
 */
function diffSpecs(pinned, latest) {
    const pinnedComponents = new Map(
        componentKeys(pinned).map((key) => [key, stableStringify(componentAt(pinned, key))]),
    );
    const latestComponents = new Map(
        componentKeys(latest).map((key) => [key, stableStringify(componentAt(latest, key))]),
    );
    const components = { added: [], removed: [], changed: [] };
    for (const [key, text] of latestComponents) {
        if (!pinnedComponents.has(key)) components.added.push(key);
        else if (pinnedComponents.get(key) !== text) components.changed.push(key);
    }
    for (const key of pinnedComponents.keys()) {
        if (!latestComponents.has(key)) components.removed.push(key);
    }
    const touched = new Set([...components.changed, ...components.removed]);

    const pinnedOperations = new Map(listOperations(pinned).map((entry) => [entry.key, entry]));
    const latestOperations = new Map(listOperations(latest).map((entry) => [entry.key, entry]));
    const operations = { added: [], removed: [], changed: [] };
    for (const [key, entry] of latestOperations) {
        const before = pinnedOperations.get(key);
        if (!before) {
            operations.added.push(key);
            continue;
        }
        const own = stableStringify(before.shape) !== stableStringify(entry.shape);
        const via = [
            ...new Set([
                ...componentClosure(pinned, before.shape),
                ...componentClosure(latest, entry.shape),
            ]),
        ]
            .filter((component) => touched.has(component))
            .sort();
        if (own || via.length) operations.changed.push({ key, own, via });
    }
    for (const key of pinnedOperations.keys()) {
        if (!latestOperations.has(key)) operations.removed.push(key);
    }
    for (const list of [components.added, components.removed, components.changed]) list.sort();
    return { operations, components };
}

/** Reads the routes the fake Discord server handles from its source (`method === 'GET' && is('/users/:id')`). */
function listFakeRoutes(fakeSource) {
    const routes = [];
    // Allow whitespace and line breaks so routes still match when a formatter wraps a long line.
    const pattern = /method === '([A-Z]+)'\s*&&\s*is\(\s*'([^']+)'\s*\)/gu;
    for (const match of fakeSource.matchAll(pattern)) {
        routes.push({ method: match[1], pattern: match[2] });
    }
    return routes;
}

/**
 * Maps the fake server's routes to spec operation names (`GET /users/{user_id}`). Routes missing from the spec
 * map to null.
 */
function fakeRouteOperations(spec, fakeSource) {
    const templates = Object.keys(spec.paths ?? {});
    return listFakeRoutes(fakeSource).map((route) => {
        const sample = route.pattern.replace(/:[A-Za-z]+/gu, '1');
        const template = matchPathTemplate(templates, sample);
        const exists = template && spec.paths[template][route.method.toLowerCase()];
        return { ...route, operation: exists ? `${route.method} ${template}` : null };
    });
}

// ── Comparison ────────────────────────────────────────────────────────────

function rulesWithSources(catalog) {
    const list = [];
    for (const rule of catalog.rules ?? []) {
        for (const source of rule.sources ?? []) list.push({ rule, source });
    }
    return list;
}

/**
 * Builds a report comparing the pinned sources with the latest versions.
 *
 * @param pinned `{ source, specText, catalog, fakeSource, installed }`
 * @param upstream `{ latestCommit(repository, branch, path?), readFile(repository, commit, path) }`
 */
async function checkDrift(pinned, upstream) {
    const { source, catalog } = pinned;
    const report = {
        spec: { pinned: source.spec, latest: null, changed: false, diff: null, text: null },
        docs: { pinned: source.docs, latest: null, rules: [] },
        changeLog: { markerFound: true, newEntries: [], newest: null },
        libraries: [],
        drift: false,
    };

    // Spec
    const specLatest = await upstream.latestCommit(
        source.spec.repository,
        source.spec.branch,
        source.spec.path,
    );
    report.spec.latest = specLatest;
    const pinnedSpec = JSON.parse(pinned.specText);
    let latestSpec = pinnedSpec;
    if (specLatest.sha !== source.spec.commit) {
        const text = await upstream.readFile(
            source.spec.repository,
            specLatest.sha,
            source.spec.path,
        );
        report.spec.text = text.replace(/\r\n?/gu, '\n');
        report.spec.canonicalSha256 = canonicalJsonSha256(text);
        if (report.spec.canonicalSha256 !== source.spec.canonicalSha256) {
            latestSpec = JSON.parse(text);
            report.spec.changed = true;
            report.spec.diff = diffSpecs(pinnedSpec, latestSpec);
        }
    }
    report.spec.fakeRoutes = fakeRouteOperations(latestSpec, pinned.fakeSource);

    // Rule sections in the docs, and the change log
    const docsLatest = await upstream.latestCommit(source.docs.repository, source.docs.branch);
    report.docs.latest = docsLatest;
    const sources = rulesWithSources(catalog);
    const unpinned = sources.some(({ source: cited }) => !cited.sha256);
    if (docsLatest.sha !== source.docs.commit || unpinned) {
        const files = new Map();
        const read = async (commit, filePath) => {
            const key = `${commit}:${filePath}`;
            if (!files.has(key)) {
                files.set(
                    key,
                    upstream.readFile(source.docs.repository, commit, filePath).catch(() => null),
                );
            }
            return files.get(key);
        };
        for (const { rule, source: cited } of sources) {
            const latestText = await read(docsLatest.sha, cited.path);
            const found =
                latestText === null
                    ? { text: null, matches: 0 }
                    : findSection(latestText, cited.heading);
            const entry = {
                id: rule.id,
                path: cited.path,
                heading: cited.heading,
                sha256: found.text === null ? null : sha256(found.text),
                status: 'unchanged',
                diff: null,
            };
            if (found.text === null) entry.status = 'missing';
            else if (found.matches > 1) entry.status = 'ambiguous';
            else if (!cited.sha256) entry.status = 'unpinned';
            else if (cited.sha256 !== entry.sha256) {
                entry.status = 'changed';
                const before = await read(source.docs.commit, cited.path);
                const previous = before === null ? null : findSection(before, cited.heading).text;
                if (previous !== null) entry.diff = diffLines(previous, found.text);
            }
            report.docs.rules.push(entry);
        }
        const changeLogText = await read(docsLatest.sha, source.changeLog.path);
        if (changeLogText !== null) {
            const entries = parseChangeLog(changeLogText);
            const after = changeLogEntriesAfter(entries, source.changeLog.reviewedThrough);
            report.changeLog.markerFound = after.markerFound;
            report.changeLog.newEntries = after.entries;
            report.changeLog.newest = entries[0]
                ? { date: entries[0].date, title: entries[0].title }
                : null;
        } else {
            report.changeLog.markerFound = false;
        }
    }

    // Installed libraries
    for (const [name, version] of Object.entries(source.libraries ?? {})) {
        report.libraries.push({ name, pinned: version, installed: pinned.installed[name] ?? null });
    }

    report.drift =
        report.spec.changed ||
        report.docs.rules.some((rule) => rule.status !== 'unchanged') ||
        report.changeLog.newEntries.length > 0 ||
        !report.changeLog.markerFound ||
        report.libraries.some((library) => library.pinned !== library.installed) ||
        report.spec.fakeRoutes.some((route) => route.operation === null);
    return report;
}

module.exports = {
    canonicalJsonSha256,
    changeLogEntriesAfter,
    checkDrift,
    componentClosure,
    diffLines,
    diffSpecs,
    fakeRouteOperations,
    findSection,
    listFakeRoutes,
    listOperations,
    matchPathTemplate,
    parseChangeLog,
    sectionSha256,
    sha256,
    stableStringify,
};
