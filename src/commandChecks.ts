/**
 * Checks for application command definitions that Discord refuses when you register them, but that
 * discord.js lets through. Run them in a test over every command your bot registers.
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

function toDefinition(command: CommandLike): CommandDefinition {
    return 'toJSON' in command && typeof command.toJSON === 'function'
        ? (command.toJSON() as CommandDefinition)
        : (command as CommandDefinition);
}

/**
 * Rule `application-commands.required-options-first`: in a command or subcommand, every required option
 * must come before every optional one. Discord refuses to register a command that breaks this, and
 * discord.js's `SlashCommandBuilder` does not check it, so `toJSON()` succeeds either way.
 */
export function requiredOptionsFirstProblems(command: CommandLike): CommandProblem[] {
    const definition = toDefinition(command);
    const problems: CommandProblem[] = [];
    const walk = (where: string, options: CommandOptionNode[] | undefined): void => {
        if (!options?.length) return;
        let firstOptional: string | null = null;
        for (const option of options) {
            if (option.type !== undefined && SUBCOMMAND_TYPES.has(option.type)) {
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
    return problems;
}

/** Every problem the checks in this file find in the given commands. */
export function findCommandProblems(commands: Iterable<CommandLike>): CommandProblem[] {
    const problems: CommandProblem[] = [];
    for (const command of commands) problems.push(...requiredOptionsFirstProblems(command));
    return problems;
}
