/**
 * Checks the bot's REST requests and the fake Discord's responses against Discord's official OpenAPI spec.
 *
 * - Requests: whether the route and method exist in the spec, and whether the body and query match the spec's
 *   shapes. Real Discord rejects mismatches with `400 Invalid Form Body`, so the fake Discord returns the same.
 * - Responses: whether the status code and body the fake Discord returned match the spec's response shapes.
 *   A mismatch means the fake has drifted from the real thing, so the fix belongs in the fake Discord.
 *
 * The spec is pinned at `official/openapi.json`, and `npm run drift` (`node scripts/drift.js`) compares it with
 * Discord's latest spec.
 */
import fs from 'node:fs';
import path from 'node:path';

import {
    SchemaValidator,
    type JsonSchema,
    type OpenApiDocument,
    type SchemaIssue,
} from './openApiValidator';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { matchPathTemplate } = require('../officialSource.js') as {
    matchPathTemplate(templates: readonly string[], requestPath: string): string | null;
};

/**
 * The pinned official spec. Set `DISCORD_OFFICIAL_SPEC_PATH` to use a different file instead
 * (`node scripts/drift.js --simulate` uses this to run the simulations against Discord's latest spec).
 */
export const OFFICIAL_SPEC_PATH =
    process.env.DISCORD_OFFICIAL_SPEC_PATH?.trim() ||
    path.join(__dirname, '..', '..', 'official', 'openapi.json');

export type ContractIssueKind =
    'unknown-operation' | 'request-body' | 'request-query' | 'response-status' | 'response-body';

export interface ContractIssue {
    kind: ContractIssueKind;
    /** `PATCH /guilds/{guild_id}/members/{user_id}` */
    operation: string;
    detail: string;
}

interface OperationObject {
    operationId?: string;
    parameters?: ParameterObject[];
    requestBody?: {
        required?: boolean;
        content?: Record<string, { schema?: JsonSchema }>;
    };
    responses?: Record<string, ResponseObject | { $ref: string }>;
}

interface ParameterObject {
    name: string;
    in: 'path' | 'query' | 'header';
    required?: boolean;
    schema?: JsonSchema;
}

interface ResponseObject {
    content?: Record<string, { schema?: JsonSchema }>;
}

interface MatchedOperation {
    /** The spec's path template (`/guilds/{guild_id}/roles`). */
    template: string;
    method: string;
    operation: OperationObject;
    pathParameters: ParameterObject[];
}

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

let cachedDocument: OpenApiDocument | null = null;

export function loadOfficialSpec(): OpenApiDocument {
    cachedDocument ??= JSON.parse(fs.readFileSync(OFFICIAL_SPEC_PATH, 'utf8')) as OpenApiDocument;
    return cachedDocument;
}

function formatIssues(issues: readonly SchemaIssue[]): string {
    return issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ');
}

function coerceQueryValue(schema: JsonSchema | undefined, raw: string): unknown {
    // Query values always arrive as strings. If the schema is boolean or array, parse into that shape
    // (integers need no coercion: the validator accepts numeric strings).
    const types = new Set<string>();
    const collect = (node: JsonSchema | undefined): void => {
        if (!node) return;
        if (Array.isArray(node.type)) (node.type as string[]).forEach((type) => types.add(type));
        else if (typeof node.type === 'string') types.add(node.type);
        for (const key of ['oneOf', 'anyOf', 'allOf'] as const) {
            if (Array.isArray(node[key])) (node[key] as JsonSchema[]).forEach(collect);
        }
    };
    collect(schema);
    if (types.has('boolean') && (raw === 'true' || raw === 'false')) return raw === 'true';
    if (types.has('array')) return raw.split(',');
    return raw;
}

export class DiscordRestContract {
    private readonly validator: SchemaValidator;
    private readonly templates: string[];

    constructor(private readonly document: OpenApiDocument = loadOfficialSpec()) {
        this.validator = new SchemaValidator(document);
        this.templates = Object.keys(document.paths);
    }

    /**
     * Finds the spec operation for a path with the `/api/v10` prefix removed. The template with the most
     * literal segment matches wins.
     */
    match(method: string, requestPath: string): MatchedOperation | null {
        const template = matchPathTemplate(this.templates, requestPath);
        if (!template) return null;
        const pathItem = this.document.paths[template] as Record<string, unknown>;
        const operation = pathItem[method.toLowerCase()] as OperationObject | undefined;
        if (!operation || !METHODS.has(method.toLowerCase())) return null;
        const shared = (pathItem.parameters as ParameterObject[] | undefined) ?? [];
        return {
            template,
            method: method.toUpperCase(),
            operation,
            pathParameters: shared,
        };
    }

    private label(method: string, requestPath: string, matched: MatchedOperation | null): string {
        return `${method.toUpperCase()} ${matched?.template ?? requestPath}`;
    }

    /** Where the request violates the spec. Empty means Discord will not reject it for its shape. */
    checkRequest(
        method: string,
        requestPath: string,
        query: URLSearchParams,
        body: unknown,
    ): ContractIssue[] {
        const matched = this.match(method, requestPath);
        const operation = this.label(method, requestPath, matched);
        if (!matched) {
            return [
                {
                    kind: 'unknown-operation',
                    operation,
                    detail: 'the official Discord API spec has no such route',
                },
            ];
        }
        const issues: ContractIssue[] = [];
        const parameters = [...matched.pathParameters, ...(matched.operation.parameters ?? [])];
        const queryParameters = new Map(
            parameters
                .filter((parameter) => parameter.in === 'query')
                .map((parameter) => [parameter.name, parameter]),
        );
        for (const [name, raw] of query) {
            const parameter = queryParameters.get(name);
            if (!parameter) {
                issues.push({
                    kind: 'request-query',
                    operation,
                    detail: `query parameter "${name}" is not in the official spec`,
                });
                continue;
            }
            if (!parameter.schema) continue;
            const found = this.validator.validate(
                parameter.schema,
                coerceQueryValue(parameter.schema, raw),
                `?${name}`,
            );
            if (found.length) {
                issues.push({ kind: 'request-query', operation, detail: formatIssues(found) });
            }
        }
        for (const parameter of queryParameters.values()) {
            if (parameter.required && !query.has(parameter.name)) {
                issues.push({
                    kind: 'request-query',
                    operation,
                    detail: `required query parameter "${parameter.name}" is missing`,
                });
            }
        }

        const schema = matched.operation.requestBody?.content?.['application/json']?.schema;
        const hasBody =
            body !== undefined &&
            body !== null &&
            !(typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0);
        if (schema && (hasBody || matched.operation.requestBody?.required)) {
            const found = this.validator.validate(schema, body ?? {});
            if (found.length) {
                issues.push({ kind: 'request-body', operation, detail: formatIssues(found) });
            }
        }
        return issues;
    }

    /**
     * Picks the success status code from the spec: a 2xx with a body (200, 201, ...) when there is a body,
     * otherwise a bodiless 2xx (204). This keeps the fake Discord following the spec instead of hardcoding
     * status codes.
     */
    successStatus(method: string, requestPath: string, hasBody: boolean): number {
        const fallback = hasBody ? 200 : 204;
        const matched = this.match(method, requestPath);
        if (!matched) return fallback;
        const candidates = Object.entries(matched.operation.responses ?? {})
            .filter(([status]) => /^2\d\d$/u.test(status))
            .map(([status, declared]) => ({
                status: Number(status),
                hasContent: Boolean(
                    this.resolveResponse(declared).content?.['application/json']?.schema,
                ),
            }));
        const exact = candidates.find((candidate) => candidate.hasContent === hasBody);
        return exact?.status ?? candidates[0]?.status ?? fallback;
    }

    /** Where the fake Discord's response differs from the spec's response shape. */
    checkResponse(
        method: string,
        requestPath: string,
        status: number,
        body: unknown,
    ): ContractIssue[] {
        const matched = this.match(method, requestPath);
        if (!matched) return [];
        const operation = this.label(method, requestPath, matched);
        const responses = matched.operation.responses ?? {};
        const declared =
            responses[String(status)] ??
            (status >= 400 && status < 500 ? responses['4XX'] : undefined) ??
            responses.default;
        if (!declared) {
            return [
                {
                    kind: 'response-status',
                    operation,
                    detail: `the official spec does not list status ${status} (it lists ${Object.keys(responses).join(', ')})`,
                },
            ];
        }
        const response = this.resolveResponse(declared);
        const schema = response.content?.['application/json']?.schema;
        if (!schema) {
            return body === undefined || body === null
                ? []
                : [
                      {
                          kind: 'response-body',
                          operation,
                          detail: `status ${status} has no body in the official spec`,
                      },
                  ];
        }
        const found = this.validator.validate(schema, body);
        return found.length
            ? [
                  {
                      kind: 'response-body',
                      operation,
                      detail: `status ${status}: ${formatIssues(found)}`,
                  },
              ]
            : [];
    }

    private resolveResponse(declared: ResponseObject | { $ref: string }): ResponseObject {
        if (!('$ref' in declared)) return declared;
        const prefix = '#/components/responses/';
        const name = declared.$ref.startsWith(prefix) ? declared.$ref.slice(prefix.length) : '';
        const resolved = this.document.components.responses?.[name] as ResponseObject | undefined;
        if (!resolved) throw new Error(`Unknown response reference: ${declared.$ref}`);
        return resolved;
    }

    /** Every operation in the spec (`GET /users/@me`). Used for drift comparison and coverage reports. */
    listOperations(): string[] {
        const operations: string[] = [];
        for (const [template, pathItem] of Object.entries(this.document.paths)) {
            for (const method of Object.keys(pathItem)) {
                if (METHODS.has(method)) operations.push(`${method.toUpperCase()} ${template}`);
            }
        }
        return operations.sort();
    }
}
