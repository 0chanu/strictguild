/**
 * Converts the message components a bot sent into the shape Discord returns them in responses.
 *
 * Discord fills in values the request did not include: an `id` on every component (sequential integers when
 * omitted), plus defaults such as `accent_color` and `spoiler` on containers, `spacing` and `divider` on
 * separators, and `min_values` and `max_values` on select menus. The output follows the `*ComponentResponse`
 * schemas in the official spec, and the fake Discord's response validation checks it against the spec.
 */
import {
    ComponentType,
    isRaw,
    listOf,
    walkComponents,
    type RawComponent as Raw,
} from './componentTree';

function pick(source: Raw, keys: readonly string[]): Raw {
    const out: Raw = {};
    for (const key of keys) {
        if (source[key] !== undefined && source[key] !== null) out[key] = source[key];
    }
    return out;
}

function mediaResponse(media: unknown, nextSnowflake: () => string): Raw {
    const source = isRaw(media) ? media : {};
    return { id: nextSnowflake(), url: String(source.url ?? '') };
}

export function toComponentResponses(components: unknown, nextSnowflake: () => string): Raw[] {
    const used = new Set<number>();
    for (const component of walkComponents(components)) {
        if (typeof component.id === 'number') used.add(component.id);
    }
    let counter = 0;
    const nextId = (): number => {
        do counter += 1;
        while (used.has(counter));
        return counter;
    };

    const convert = (node: unknown): Raw => {
        const source = isRaw(node) ? node : {};
        const type = Number(source.type);
        const base: Raw = { type, id: typeof source.id === 'number' ? source.id : nextId() };
        const childrenOf = (holder: Raw): Raw[] => listOf(holder.components).map(convert);
        const children = (): Raw[] => childrenOf(source);
        switch (type) {
            case ComponentType.ActionRow:
                return { ...base, components: children() };
            case ComponentType.Button:
                return {
                    ...base,
                    style: Number(source.style),
                    ...pick(source, ['custom_id', 'label', 'disabled', 'emoji', 'url', 'sku_id']),
                };
            case ComponentType.StringSelect:
                return {
                    ...base,
                    custom_id: String(source.custom_id ?? ''),
                    min_values: Number(source.min_values ?? 1),
                    max_values: Number(source.max_values ?? 1),
                    options: (Array.isArray(source.options) ? source.options : []).map((option) =>
                        pick(isRaw(option) ? option : {}, [
                            'label',
                            'value',
                            'description',
                            'emoji',
                            'default',
                        ]),
                    ),
                    ...pick(source, ['placeholder', 'disabled']),
                };
            case ComponentType.UserSelect:
            case ComponentType.RoleSelect:
            case ComponentType.MentionableSelect:
            case ComponentType.ChannelSelect:
                return {
                    ...base,
                    custom_id: String(source.custom_id ?? ''),
                    min_values: Number(source.min_values ?? 1),
                    max_values: Number(source.max_values ?? 1),
                    ...pick(source, ['placeholder', 'disabled', 'default_values', 'channel_types']),
                };
            case ComponentType.Section:
                return { ...base, components: children(), accessory: convert(source.accessory) };
            case ComponentType.TextDisplay:
                return { ...base, content: String(source.content ?? '') };
            case ComponentType.Thumbnail:
                return {
                    ...base,
                    media: mediaResponse(source.media, nextSnowflake),
                    description: typeof source.description === 'string' ? source.description : null,
                    spoiler: source.spoiler === true,
                    ...pick(source, ['size']),
                };
            case ComponentType.MediaGallery:
                return {
                    ...base,
                    items: (Array.isArray(source.items) ? source.items : []).map((item) => {
                        const entry = isRaw(item) ? item : {};
                        return {
                            media: mediaResponse(entry.media, nextSnowflake),
                            description:
                                typeof entry.description === 'string' ? entry.description : null,
                            spoiler: entry.spoiler === true,
                        };
                    }),
                };
            case ComponentType.File:
                return {
                    ...base,
                    file: mediaResponse(source.file, nextSnowflake),
                    name: null,
                    size: null,
                    spoiler: source.spoiler === true,
                };
            case ComponentType.Separator:
                return {
                    ...base,
                    spacing: Number(source.spacing ?? 1),
                    divider: source.divider !== false,
                };
            case ComponentType.Container:
                return {
                    ...base,
                    accent_color:
                        typeof source.accent_color === 'number' ? source.accent_color : null,
                    components: children(),
                    spoiler: source.spoiler === true,
                };
            // The spec only lists `id` for the responses of these two. The other fields follow the docs.
            case ComponentType.Collapsible:
                return {
                    ...base,
                    items: listOf(source.items).map((item) => ({
                        ...pick(item, ['label', 'description']),
                        expanded: item.expanded === true,
                        components: childrenOf(item),
                    })),
                };
            case ComponentType.OverflowMenu:
                return {
                    ...base,
                    groups: listOf(source.groups).map((group) => ({
                        ...pick(group, ['label']),
                        components: childrenOf(group),
                    })),
                };
            case ComponentType.MenuActionItem:
                return {
                    ...base,
                    style: Number(source.style ?? 1),
                    ...pick(source, [
                        'custom_id',
                        'label',
                        'description',
                        'url',
                        'emoji',
                        'disabled',
                    ]),
                };
            default:
                // Response validation cannot catch this: the spec's response schemas for some components only
                // require an `id`, so any object would pass.
                throw new Error(
                    `component type ${type} has no response shape yet; add it to src/fake/componentResponses.ts`,
                );
        }
    };
    return Array.isArray(components) ? components.map(convert) : [];
}
