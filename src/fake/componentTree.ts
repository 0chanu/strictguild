/**
 * Walks message and modal components, whatever holds them. Every part of the fake that looks for a component
 * uses this, so a new kind of nesting only has to be added here.
 */
export type RawComponent = Record<string, unknown>;

export const ComponentType = {
    ActionRow: 1,
    Button: 2,
    StringSelect: 3,
    TextInput: 4,
    UserSelect: 5,
    RoleSelect: 6,
    MentionableSelect: 7,
    ChannelSelect: 8,
    Section: 9,
    TextDisplay: 10,
    Thumbnail: 11,
    MediaGallery: 12,
    File: 13,
    Separator: 14,
    Container: 17,
    Label: 18,
    RadioGroup: 21,
    Checkbox: 23,
    Collapsible: 24,
    OverflowMenu: 25,
    MenuActionItem: 26,
    ColorPicker: 28,
} as const;

export const SELECT_TYPES: ReadonlySet<number> = new Set([
    ComponentType.StringSelect,
    ComponentType.UserSelect,
    ComponentType.RoleSelect,
    ComponentType.MentionableSelect,
    ComponentType.ChannelSelect,
]);

export function isRaw(value: unknown): value is RawComponent {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function listOf(value: unknown): RawComponent[] {
    return Array.isArray(value) ? value.filter(isRaw) : [];
}

/** Every component in the list and everything nested in it, parents first. */
export function* walkComponents(components: unknown): Generator<RawComponent> {
    for (const component of listOf(components)) {
        yield component;
        yield* walkComponents(component.components);
        // A section's accessory and a label's input.
        yield* walkComponents([component.accessory, component.component]);
        // Collapsible items and overflow menu groups hold components but are not components themselves.
        for (const holder of [...listOf(component.items), ...listOf(component.groups)])
            yield* walkComponents(holder.components);
    }
}
