/**
 * How to test a bot with strictguild. In your own project, import from 'strictguild' instead of '../../src'.
 *
 *   npm install --save-dev strictguild
 *   node --import tsx --test
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AuditLogEvent, PermissionFlagsBits as P } from 'discord.js';

import { FakeDiscordGuild } from '../../src';
import { createBot } from './bot';

/** A server where the bot sits between ordinary members and the moderators, like most real servers. */
async function startServer() {
    const server = new FakeDiscordGuild({ name: 'Example Server' });
    const general = server.addChannel({ name: 'general' });
    const member = server.addRole({ name: 'Member' });
    server.installBot([P.ViewChannel, P.SendMessages, P.KickMembers]);
    const moderator = server.addRole({ name: 'Moderator', permissions: [P.KickMembers] });
    const alice = server.addHuman('alice', [member.id]);
    const mod = server.addHuman('mod', [moderator.id]);

    const client = createBot();
    server.attach(client);

    return {
        server,
        general,
        alice,
        mod,
        owner: server.actAs(server.ownerId),
        /** Stop the bot and fail if it broke any rule of the official spec along the way. */
        async stop() {
            await client.destroy();
            server.detach(client);
            server.assertOfficialContract();
        },
    };
}

function replyText(record: { callbacks: Array<{ data?: Record<string, unknown> }> }): unknown {
    return record.callbacks[0]?.data?.content;
}

test('/ping answers within Discord\'s 3-second deadline', async () => {
    const { server, general, owner, stop } = await startServer();
    const ping = owner.slash('ping', general.id);
    await server.settle();
    assert.equal(replyText(ping), 'pong');
    await stop(); // would throw "interaction failed" if the bot had not answered in time
});

test('/kick removes a member ranked below the bot', async () => {
    const { server, general, alice, owner, stop } = await startServer();
    owner.slash('kick', general.id, [
        { type: 6, name: 'user', value: alice.id },
        { type: 3, name: 'reason', value: 'spam' },
    ]);
    await server.settle();
    assert.equal(server.members.has(alice.id), false);
    const entry = server.auditLog.find((e) => e.action_type === AuditLogEvent.MemberKick);
    assert.equal(entry?.target_id, alice.id);
    assert.equal(entry?.reason, 'spam');
    await stop();
});

test('/kick declines a moderator ranked above the bot, without a refused request', async () => {
    const { server, general, mod, owner, stop } = await startServer();
    const kick = owner.slash('kick', general.id, [{ type: 6, name: 'user', value: mod.id }]);
    await server.settle();
    // A lenient mock would have let the kick through. Discord answers 403 Missing Permissions,
    // so the bot has to check the role hierarchy first.
    assert.equal(server.members.has(mod.id), true);
    assert.match(String(replyText(kick)), /can't kick mod/u);
    assert.deepEqual(server.refusedCalls(), []);
    await stop();
});

test('a Korean server works the same way', async () => {
    const server = new FakeDiscordGuild({ name: '테스트 서버', preferredLocale: 'ko' });
    const channel = server.addChannel({ name: '일반' });
    server.installBot([P.ViewChannel, P.SendMessages]);
    const client = createBot();
    server.attach(client);
    const ping = server.actAs(server.ownerId).slash('ping', channel.id);
    await server.settle();
    assert.equal(replyText(ping), 'pong');
    assert.equal(server.guild.name, '테스트 서버');
    assert.equal(server.guild.preferredLocale, 'ko');
    await client.destroy();
    server.detach(client);
    server.assertOfficialContract();
});
