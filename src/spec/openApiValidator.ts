/**
 * Validates values against the schemas in Discord's official OpenAPI spec (`official/openapi.json`).
 *
 * Only the JSON Schema keywords the spec actually uses are implemented. If a newly fetched spec introduces an
 * unknown keyword, `findUnsupportedKeywords` reports it and its test fails, so the validator never silently
 * gets more lenient.
 *
 * Follows the conventions stated in the spec repository's README:
 * - `anyOf` and `oneOf` both mean "one of these forms". Some places use `anyOf` because a value can match
 *   several forms, so both are treated as "passes if at least one matches".
 * - Integer fields that the docs describe as strings are typed as integers in the spec. The API accepts strings
 *   that parse as integers, so numeric strings are allowed wherever an integer is expected.
 */

export type JsonSchema = Record<string, unknown>;

export interface SchemaIssue {
    /** Location within the value (`$.components[0].type`). */
    path: string;
    message: string;
}

export interface OpenApiDocument {
    openapi: string;
    paths: Record<string, Record<string, unknown>>;
    components: {
        schemas: Record<string, JsonSchema>;
        responses?: Record<string, unknown>;
    };
}

/** Keywords that constrain values. */
const VALIDATED_KEYWORDS = new Set([
    '$ref',
    'type',
    'properties',
    'required',
    'additionalProperties',
    'items',
    'enum',
    'const',
    'oneOf',
    'anyOf',
    'allOf',
    'maxLength',
    'minLength',
    'maxItems',
    'minItems',
    'uniqueItems',
    'minimum',
    'maximum',
    'maxProperties',
    'minProperties',
    'pattern',
    'format',
]);

/** Keywords that are understood but play no part in validation. */
const ANNOTATION_KEYWORDS = new Set([
    'description',
    'title',
    'default',
    'deprecated',
    'discriminator',
    'contentEncoding',
    'x-discord-union',
]);

const MAX_ISSUES = 12;
const INTEGER_TEXT = /^-?\d+$/u;
const NUMBER_TEXT = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function typeOf(value: unknown): string {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    return typeof value;
}

function matchesType(type: string, value: unknown): boolean {
    switch (type) {
        case 'null':
            return value === null;
        case 'object':
            return isPlainObject(value);
        case 'array':
            return Array.isArray(value);
        case 'string':
            return typeof value === 'string';
        case 'boolean':
            return typeof value === 'boolean';
        case 'integer':
            return (
                (typeof value === 'number' && Number.isInteger(value)) ||
                (typeof value === 'string' && INTEGER_TEXT.test(value))
            );
        case 'number':
            return (
                (typeof value === 'number' && Number.isFinite(value)) ||
                (typeof value === 'string' && NUMBER_TEXT.test(value))
            );
        default:
            return false;
    }
}

function sameJsonValue(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    // A numeric string where an integer is expected counts as the same value.
    if (typeof a === 'number' && typeof b === 'string') return String(a) === b;
    if (typeof a === 'string' && typeof b === 'number') return a === String(b);
    return false;
}

function codePointLength(value: string): number {
    let count = 0;
    for (const _ of value) count += 1;
    return count;
}

export class SchemaValidator {
    constructor(private readonly document: OpenApiDocument) {}

    resolve(reference: string): JsonSchema {
        const prefix = '#/components/schemas/';
        if (!reference.startsWith(prefix)) {
            throw new Error(`Unsupported schema reference: ${reference}`);
        }
        const schema = this.document.components.schemas[reference.slice(prefix.length)];
        if (!schema) throw new Error(`Unknown schema reference: ${reference}`);
        return schema;
    }

    /** Returns every place the value violates the schema. An empty array means it passes. */
    validate(schema: JsonSchema, value: unknown, path = '$'): SchemaIssue[] {
        const issues: SchemaIssue[] = [];
        this.check(schema, value, path, issues);
        return issues.slice(0, MAX_ISSUES);
    }

    private check(schema: JsonSchema, value: unknown, path: string, issues: SchemaIssue[]): void {
        if (issues.length >= MAX_ISSUES) return;
        const push = (message: string) => {
            if (issues.length < MAX_ISSUES) issues.push({ path, message });
        };

        if (typeof schema.$ref === 'string') {
            this.check(this.resolve(schema.$ref), value, path, issues);
        }
        if (Array.isArray(schema.allOf)) {
            for (const part of schema.allOf as JsonSchema[]) this.check(part, value, path, issues);
        }
        for (const keyword of ['oneOf', 'anyOf'] as const) {
            const alternatives = schema[keyword];
            if (Array.isArray(alternatives)) {
                this.checkAlternatives(alternatives as JsonSchema[], value, path, issues);
            }
        }

        if (schema.type !== undefined) {
            const allowed = Array.isArray(schema.type)
                ? (schema.type as string[])
                : [String(schema.type)];
            if (!allowed.some((type) => matchesType(type, value))) {
                push(`expected ${allowed.join(' | ')}, got ${typeOf(value)}`);
                return;
            }
        }
        if (Array.isArray(schema.enum)) {
            if (!(schema.enum as unknown[]).some((item) => sameJsonValue(item, value))) {
                push(
                    `expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`,
                );
                return;
            }
        }
        if ('const' in schema && !sameJsonValue(schema.const, value)) {
            push(`expected ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
            return;
        }

        if (typeof value === 'string') this.checkString(schema, value, push);
        if (typeof value === 'number' || (typeof value === 'string' && NUMBER_TEXT.test(value))) {
            this.checkNumber(schema, Number(value), push);
        }
        if (Array.isArray(value)) this.checkArray(schema, value, path, issues, push);
        if (isPlainObject(value)) this.checkObject(schema, value, path, issues, push);
    }

    private checkAlternatives(
        alternatives: JsonSchema[],
        value: unknown,
        path: string,
        issues: SchemaIssue[],
    ): void {
        let closest: SchemaIssue[] | null = null;
        for (const alternative of alternatives) {
            const found: SchemaIssue[] = [];
            this.check(alternative, value, path, found);
            if (found.length === 0) return;
            // The form that matched deepest before failing is most likely the one the sender intended.
            if (!closest || depthOf(found) > depthOf(closest)) closest = found;
        }
        if (issues.length >= MAX_ISSUES) return;
        issues.push({
            path,
            message: `matches none of the ${alternatives.length} allowed forms`,
        });
        for (const issue of closest ?? []) {
            if (issues.length < MAX_ISSUES) issues.push(issue);
        }
    }

    private checkString(schema: JsonSchema, value: string, push: (message: string) => void): void {
        const length = codePointLength(value);
        if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
            push(`string is ${length} characters, maximum is ${schema.maxLength}`);
        }
        if (typeof schema.minLength === 'number' && length < schema.minLength) {
            push(`string is ${length} characters, minimum is ${schema.minLength}`);
        }
        if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) {
            push(`string does not match ${schema.pattern}`);
        }
        if (schema.format === 'date-time' && Number.isNaN(Date.parse(value))) {
            push('string is not a date-time');
        }
        if (schema.format === 'snowflake' && !/^\d+$/u.test(value)) {
            push('string is not a snowflake');
        }
    }

    private checkNumber(schema: JsonSchema, value: number, push: (message: string) => void): void {
        if (typeof schema.maximum === 'number' && value > schema.maximum) {
            push(`${value} is above the maximum ${schema.maximum}`);
        }
        if (typeof schema.minimum === 'number' && value < schema.minimum) {
            push(`${value} is below the minimum ${schema.minimum}`);
        }
    }

    private checkArray(
        schema: JsonSchema,
        value: unknown[],
        path: string,
        issues: SchemaIssue[],
        push: (message: string) => void,
    ): void {
        if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
            push(`array has ${value.length} items, maximum is ${schema.maxItems}`);
        }
        if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
            push(`array has ${value.length} items, minimum is ${schema.minItems}`);
        }
        if (schema.uniqueItems === true) {
            const seen = new Set(value.map((item) => JSON.stringify(item)));
            if (seen.size !== value.length) push('array items are not unique');
        }
        if (isPlainObject(schema.items)) {
            value.forEach((item, index) =>
                this.check(schema.items as JsonSchema, item, `${path}[${index}]`, issues),
            );
        }
    }

    private checkObject(
        schema: JsonSchema,
        value: Record<string, unknown>,
        path: string,
        issues: SchemaIssue[],
        push: (message: string) => void,
    ): void {
        const properties = isPlainObject(schema.properties)
            ? (schema.properties as Record<string, JsonSchema>)
            : {};
        const keys = Object.keys(value);
        if (Array.isArray(schema.required)) {
            for (const name of schema.required as string[]) {
                if (!(name in value)) push(`missing required field "${name}"`);
            }
        }
        if (typeof schema.maxProperties === 'number' && keys.length > schema.maxProperties) {
            push(`object has ${keys.length} fields, maximum is ${schema.maxProperties}`);
        }
        if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) {
            push(`object has ${keys.length} fields, minimum is ${schema.minProperties}`);
        }
        for (const key of keys) {
            const child = `${path}.${key}`;
            if (key in properties) {
                this.check(properties[key]!, value[key], child, issues);
            } else if (schema.additionalProperties === false) {
                if (issues.length < MAX_ISSUES) {
                    issues.push({ path: child, message: 'field is not allowed here' });
                }
            } else if (isPlainObject(schema.additionalProperties)) {
                this.check(schema.additionalProperties as JsonSchema, value[key], child, issues);
            }
        }
    }
}

function depthOf(issues: readonly SchemaIssue[]): number {
    return Math.max(0, ...issues.map((issue) => issue.path.split(/[.[]/u).length));
}

/**
 * Keywords used somewhere in the schemas that this validator does not know. If this is non-empty after updating
 * the spec, fix the validator first.
 */
export function findUnsupportedKeywords(document: OpenApiDocument): string[] {
    const unknown = new Set<string>();
    const visitSchema = (node: unknown): void => {
        if (Array.isArray(node)) {
            node.forEach(visitSchema);
            return;
        }
        if (!isPlainObject(node)) return;
        for (const [keyword, child] of Object.entries(node)) {
            if (keyword === 'properties' && isPlainObject(child)) {
                Object.values(child).forEach(visitSchema);
            } else if (
                keyword === 'items' ||
                keyword === 'additionalProperties' ||
                keyword === 'oneOf' ||
                keyword === 'anyOf' ||
                keyword === 'allOf'
            ) {
                visitSchema(child);
            } else if (!VALIDATED_KEYWORDS.has(keyword) && !ANNOTATION_KEYWORDS.has(keyword)) {
                unknown.add(keyword);
            }
        }
    };
    Object.values(document.components.schemas).forEach(visitSchema);
    const visitOperations = (node: unknown): void => {
        if (Array.isArray(node)) {
            node.forEach(visitOperations);
            return;
        }
        if (!isPlainObject(node)) return;
        for (const [key, child] of Object.entries(node)) {
            if (key === 'schema') visitSchema(child);
            else visitOperations(child);
        }
    };
    visitOperations(document.paths);
    return [...unknown].sort();
}
