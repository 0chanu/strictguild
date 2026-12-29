/**
 * Checks for application command definitions that Discord refuses when you register them, but that
 * discord.js may let through. Run them in a test over every command your bot registers.
 *
 * Each check names the rule it enforces in `rules/catalog.json`.
 */

/** A command or option as Discord receives it (the output of `SlashCommandBuilder#toJSON()`). */
export interface CommandOptionNode {
    type?: number;
    name: string;
    required?: boolean;
    options?: CommandOptionNode[];
}

export interface CommandDefinition {
    name: string;
    options?: CommandOptionNode[];
}

export interface CommandProblem {
    /** The rule ID in `rules/catalog.json`. */
    rule: string;
    /** `/command subcommand` where the problem is. */
    where: string;
    message: string;
}

type CommandLike = CommandDefinition | { toJSON(): unknown };

/** `SUB_COMMAND` and `SUB_COMMAND_GROUP` hold options of their own instead of being one. */
const SUBCOMMAND_TYPES = new Set([1, 2]);

/**
 * The definition to check, and the error if the builder refused to produce one. From @discordjs/builders 1.16
 * (discord.js 14.29), `toJSON()` throws on a wrong option order without naming the option, so the
 * builder's own fields are read instead. They have the same names.
 */
function toDefinition(command: CommandLike): { definition: CommandDefinition; refused?: unknown } {
    if (!('toJSON' in command) || typeof command.toJSON !== 'function')
        return { definition: command as CommandDefinition };
    try {
        return { definition: command.toJSON() as CommandDefinition };
    } catch (refused) {
        return { definition: command as unknown as CommandDefinition, refused };
    }
}

/**
 * Rule `application-commands.required-options-first`: in a command or subcommand, every required option
 * must come before every optional one. Discord refuses to register a command that breaks this. Builders before
 * @discordjs/builders 1.16 and plain JSON definitions let it through.
 */
export function requiredOptionsFirstProblems(command: CommandLike): CommandProblem[] {
    const { definition, refused } = toDefinition(command);
    const problems: CommandProblem[] = [];
    const walk = (where: string, options: CommandOptionNode[] | undefined): void => {
        if (!options?.length) return;
        let firstOptional: string | null = null;
        for (const option of options) {
            // Subcommand builders have options but no type.
            if (option.type === undefined ? option.options : SUBCOMMAND_TYPES.has(option.type)) {
                walk(`${where} ${option.name}`, option.options);
                continue;
            }
            if (option.required === true) {
                if (firstOptional !== null) {
                    problems.push({
                        rule: 'application-commands.required-options-first',
                        where,
                        message: `required option "${option.name}" comes after optional option "${firstOptional}"`,
                    });
                }
            } else {
                firstOptional ??= option.name;
            }
        }
    };
    walk(`/${definition.name}`, definition.options);
    // The builder refused for some other reason (a missing description, for example).
    if (refused !== undefined && !problems.length) throw refused;
    return problems;
}

/** Every problem the checks in this file find in the given commands. */
export function findCommandProblems(commands: Iterable<CommandLike>): CommandProblem[] {
    const problems: CommandProblem[] = [];
    for (const command of commands) problems.push(...requiredOptionsFirstProblems(command));
    return problems;
}
