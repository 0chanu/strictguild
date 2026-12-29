/**
 * Rule application-commands.required-options-first: Discord refuses to register a command whose required
 * options come after an optional one. Whether discord.js's builder accepts it depends on the version, so the
 * check has to report it either way.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SlashCommandBuilder } from 'discord.js';

import { findCommandProblems, requiredOptionsFirstProblems } from '../src/commandChecks';

test('application-commands.required-options-first: the wrong order is reported', () => {
    const wrong = new SlashCommandBuilder()
        .setName('ban')
        .setDescription('Ban someone')
        .addStringOption((option) => option.setName('reason').setDescription('Why'))
        .addUserOption((option) =>
            option.setName('user').setDescription('Who').setRequired(true),
        );
    assert.deepEqual(requiredOptionsFirstProblems(wrong), [
        {
            rule: 'application-commands.required-options-first',
            where: '/ban',
            message: 'required option "user" comes after optional option "reason"',
        },
    ]);
});

test('application-commands.required-options-first: subcommands are checked one by one', () => {
    const command = new SlashCommandBuilder()
        .setName('role')
        .setDescription('Manage roles')
        .addSubcommand((sub) =>
            sub
                .setName('give')
                .setDescription('Give a role')
                .addUserOption((option) =>
                    option.setName('user').setDescription('Who').setRequired(true),
                )
                .addRoleOption((option) => option.setName('role').setDescription('Which')),
        )
        .addSubcommand((sub) =>
            sub
                .setName('take')
                .setDescription('Take a role')
                .addRoleOption((option) => option.setName('role').setDescription('Which'))
                .addUserOption((option) =>
                    option.setName('user').setDescription('Who').setRequired(true),
                ),
        );
    assert.deepEqual(
        findCommandProblems([command]).map((problem) => problem.where),
        ['/role take'],
    );
});

test('application-commands.required-options-first: plain JSON definitions work too', () => {
    assert.deepEqual(
        findCommandProblems([
            {
                name: 'ok',
                options: [
                    { type: 3, name: 'a', required: true },
                    { type: 3, name: 'b' },
                ],
            },
        ]),
        [],
    );
});

test('application-commands.required-options-first: other builder errors are not hidden', () => {
    const unfinished = new SlashCommandBuilder().setName('ban');
    assert.throws(() => findCommandProblems([unfinished]));
});

test('application-commands.required-options-first: a builder that refuses the order is still reported', () => {
    // Behaves like @discordjs/builders 1.16 whichever version is installed.
    const refusing = {
        name: 'role',
        options: [{ name: 'take', options: [{ name: 'a' }, { name: 'b', required: true }] }],
        toJSON(): unknown {
            throw new RangeError('Required options must be listed before optional options');
        },
    };
    assert.deepEqual(
        findCommandProblems([refusing]).map((problem) => problem.where),
        ['/role take'],
    );
});
