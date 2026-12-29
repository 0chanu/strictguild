import { ComponentType, listOf, type RawComponent } from './componentTree';

/** What a person enters in one modal field. `null` leaves it empty. */
export type ModalFieldValue = string | string[] | number | boolean | null;

const MAX_COLOR = 0xffffff;

/**
 * The part of a submitted modal field that holds the answer (rule interactions.component-values). Some fields
 * send a single `value` and others a list of `values`. A field left out keeps what the modal pre-selected.
 * Throws when Discord's own client would not let a person submit this.
 */
export function submittedValue(
    field: RawComponent,
    entered: ModalFieldValue | undefined,
): { value: unknown } | { values: string[] } {
    const customId = String(field.custom_id);
    const answered = (value: unknown): { value: unknown } => {
        if (value === null && field.required !== false)
            throw new Error(`fake discord: ${customId} is required`);
        return { value };
    };
    switch (Number(field.type)) {
        case ComponentType.TextInput:
            return { value: typeof entered === 'string' ? entered : '' };
        case ComponentType.Checkbox:
            return { value: typeof entered === 'boolean' ? entered : field.default === true };
        case ComponentType.RadioGroup: {
            const options = listOf(field.options);
            const preset = options.find((option) => option.default === true)?.value ?? null;
            const picked = entered === undefined ? preset : entered;
            if (picked !== null && !options.some((option) => option.value === picked))
                throw new Error(`fake discord: ${customId} has no option ${String(picked)}`);
            return answered(picked);
        }
        case ComponentType.ColorPicker: {
            const color = entered === undefined ? (field.default ?? null) : entered;
            const valid =
                typeof color === 'number' &&
                Number.isInteger(color) &&
                color >= 0 &&
                color <= MAX_COLOR;
            if (color !== null && !valid)
                throw new Error(
                    `fake discord: ${customId} takes a color from 0 to 0xFFFFFF, got ${String(color)}`,
                );
            return answered(color);
        }
        default:
            if (Array.isArray(entered)) return { values: entered };
            return { values: typeof entered === 'string' && entered ? [entered] : [] };
    }
}
