/**
 * Rule application-commands.required-options-first: Discord refuses to register a command whose required
 * options come after an optional one. discord.js's builder accepts it, so the check has to catch it.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SlashCommandBuilder } from 'discord.js';

import { findCommandProblems, requiredOptionsFirstProblems } from '../src/commandChecks';

test('application-commands.required-options-first: discord.js lets the wrong order through', () => {
    const wrong = new SlashCommandBuilder()
        .setName('ban')
        .setDescription('Ban someone')
        .addStringOption((option) => option.setName('reason').setDescription('Why'))
        .addUserOption((option) =>
            option.setName('user').setDescription('Who').setRequired(true),
        );
    assert.doesNotThrow(() => wrong.toJSON(), 'discord.js does not check the order');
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
