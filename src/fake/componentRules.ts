/**
 * Component rules that Discord's docs state but the OpenAPI spec does not express, so matching the spec's
 * shape is not enough. The rule IDs are in `rules/catalog.json`.
 */
import {
    ComponentType,
    SELECT_TYPES,
    listOf,
    walkComponents,
    type RawComponent,
} from './componentTree';

/** The message flag that turns on the components added since 2025 (`1 << 15`). */
export const IS_COMPONENTS_V2 = 1 << 15;
/** The most components a message can hold, nested ones included. */
export const MAX_COMPONENTS = 40;
const MAX_LEGACY_ROWS = 5;
const MAX_MENU_ITEMS = 8;

/** Components that work without IS_COMPONENTS_V2. Every other type needs the flag. */
const LEGACY_TYPES: ReadonlySet<number> = new Set([
    ComponentType.ActionRow,
    ComponentType.Button,
    ...SELECT_TYPES,
]);

const LINK_BUTTON = 5;
const PREMIUM_BUTTON = 6;
const LINK_MENU_ITEM = 3;

const has = (component: RawComponent, field: string): boolean =>
    component[field] !== undefined && component[field] !== null;

/** components.action-fields: which fields a button or menu item must and must not have. */
function actionFieldProblems(component: RawComponent): string[] {
    const type = Number(component.type);
    const style = Number(component.style ?? 1);
    let required: string;
    let forbidden: string[];
    if (type === ComponentType.Button) {
        if (style === LINK_BUTTON) [required, forbidden] = ['url', ['custom_id']];
        else if (style === PREMIUM_BUTTON)
            [required, forbidden] = ['sku_id', ['custom_id', 'label', 'url', 'emoji']];
        else [required, forbidden] = ['custom_id', ['url', 'sku_id']];
    } else if (type === ComponentType.MenuActionItem) {
        [required, forbidden] =
            style === LINK_MENU_ITEM ? ['url', ['custom_id']] : ['custom_id', ['url']];
    } else return [];
    const what = `${type === ComponentType.Button ? 'button' : 'menu action item'} of style ${style}`;
    return [
        ...(has(component, required) ? [] : [`a ${what} must have "${required}"`]),
        ...forbidden
            .filter((field) => has(component, field))
            .map((field) => `a ${what} cannot have "${field}"`),
    ];
}

/** components.placement: what can share an action row, and how many items an overflow menu holds. */
function placementProblems(component: RawComponent): string[] {
    const type = Number(component.type);
    if (type === ComponentType.ActionRow) {
        const children = listOf(component.components);
        return children.length > 1 && children.some((child) => SELECT_TYPES.has(Number(child.type)))
            ? ['a select menu must be alone in its action row']
            : [];
    }
    if (type === ComponentType.OverflowMenu) {
        const items = listOf(component.groups).flatMap((group) => listOf(group.components)).length;
        return items > MAX_MENU_ITEMS
            ? [`an overflow menu has ${items} items across its groups, maximum is ${MAX_MENU_ITEMS}`]
            : [];
    }
    return [];
}

/**
 * Why Discord would refuse these message components. Empty means it accepts them.
 * `flags` are the message's flags after the request: IS_COMPONENTS_V2 cannot be removed once set.
 */
export function messageComponentProblems(components: unknown, flags: number): string[] {
    const all = [...walkComponents(components)];
    const problems = all.flatMap((component) => [
        ...placementProblems(component),
        ...actionFieldProblems(component),
    ]);
    // components.v2-limits
    if (flags & IS_COMPONENTS_V2) {
        if (all.length > MAX_COMPONENTS)
            problems.push(`the message has ${all.length} components, maximum is ${MAX_COMPONENTS}`);
    } else {
        const needFlag = new Set(
            all.map((component) => Number(component.type)).filter((type) => !LEGACY_TYPES.has(type)),
        );
        if (needFlag.size)
            problems.push(
                `component type ${[...needFlag].join(', ')} needs the IS_COMPONENTS_V2 message flag`,
            );
        const rows = listOf(components).length;
        if (rows > MAX_LEGACY_ROWS)
            problems.push(
                `the message has ${rows} action rows, maximum is ${MAX_LEGACY_ROWS} without IS_COMPONENTS_V2`,
            );
    }
    return [...new Set(problems)];
}
