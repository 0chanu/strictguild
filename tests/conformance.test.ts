/**
 * Checks that the fake Discord server behaves the way Discord's official rules say it should.
 *
 * Each check is tagged with a rule ID from `rules/catalog.json`. A real discord.js client sends requests,
 * and the test checks that the fake server accepts or rejects them the way Discord does. No bot code runs
 * here. If the fake server is more lenient than the real Discord, bot bugs stay hidden in simulations, so
 * when you add or change a rule, write its check here first.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    AuditLogEvent,
    ChannelType,
    Client,
    Events,
    GatewayIntentBits,
    MessageFlags,
    OverwriteType,
    PermissionFlagsBits as P,
    Routes,
    type Guild,
    type Interaction,
} from 'discord.js';

import { toComponentResponses } from '../src/fake/componentResponses';
import { CHANNEL_OBFUSCATED, OBFUSCATED_CHANNEL_NAME } from '../src/fake/channelVisibility';
import { FakeDiscordGuild } from '../src/fakeDiscordGuild';
import { loadOfficialSpec } from '../src/spec/restContract';

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

const BOT_PERMISSIONS = [
    P.ViewChannel,
    P.SendMessages,
    P.ReadMessageHistory,
    P.ManageChannels,
    P.ManageRoles,
    P.ManageMessages,
    P.KickMembers,
    P.BanMembers,
    P.ModerateMembers,
    P.ViewAuditLog,
];

async function refuses(
    action: Promise<unknown>,
    expected: { status: number; code: number },
    what: string,
): Promise<void> {
    const error = await action.then(
        () => null,
        (caught: unknown) => caught as { status?: number; code?: number },
    );
    assert.ok(error, `${what}: Discord rejects this request.`);
    assert.deepEqual({ status: error.status, code: error.code }, expected, what);
}

interface World {
    server: FakeDiscordGuild;
    client: Client;
    guild: Guild;
    close(): Promise<void>;
}

async function open(
    build: (server: FakeDiscordGuild) => void,
    permissions: readonly bigint[] = BOT_PERMISSIONS,
): Promise<World & { botRoleId: string }> {
    const server = new FakeDiscordGuild({ name: 'Rule check' });
    const lowIds = build(server);
    void lowIds;
    const botRole = server.roleByName(server.botUser.username) ?? server.installBot(permissions);
    const client = new Client({
        intents: [
            GatewayIntentBits.Guilds,
            GatewayIntentBits.GuildMembers,
            GatewayIntentBits.GuildModeration,
        ],
    });
    server.attach(client);
    await pause();
    return {
        server,
        client,
        guild: server.guild,
        botRoleId: botRole.id,
        close: async () => {
            await client.destroy();
            server.detach(client);
        },
    };
}

// ── permissions.role-hierarchy, roles.managed ──────────────────────────────

async function roleHierarchy(): Promise<void> {
    const ids: Record<string, string> = {};
    const world = await open((server) => {
        ids.low = server.addRole({ name: 'low' }).id;
        server.installBot(BOT_PERMISSIONS);
        ids.high = server.addRole({ name: 'high', permissions: [P.ManageChannels] }).id;
        ids.booster = server.addRole({ name: 'booster', managed: true }).id;
        ids.lowMember = server.addHuman('low-member', [ids.low]).id;
        ids.highMember = server.addHuman('high-member', [ids.high, ids.low]).id;
    });
    const { server, guild } = world;
    const denied = { status: 403, code: 50013 };

    // A member with a role above the bot's cannot be kicked, banned, or timed out, and that role
    // cannot be granted or removed.
    await refuses(guild.members.kick(ids.highMember!), denied, 'permissions.role-hierarchy kick');
    await refuses(guild.members.ban(ids.highMember!), denied, 'permissions.role-hierarchy ban');
    await refuses(
        guild.members.edit(ids.highMember!, {
            communicationDisabledUntil: new Date(Date.now() + 60_000).toISOString(),
        }),
        denied,
        'permissions.role-hierarchy timeout',
    );
    await refuses(
        guild.members.removeRole({ user: ids.highMember!, role: ids.high! }),
        denied,
        'permissions.role-hierarchy remove higher role',
    );
    await refuses(
        guild.members.addRole({ user: ids.lowMember!, role: ids.high! }),
        denied,
        'permissions.role-hierarchy grant higher role',
    );
    // A higher role in the list is fine as long as every role that actually changes is below the bot
    // (only the low role is removed).
    await guild.members.edit(ids.highMember!, { roles: [ids.high!] });
    assert.deepEqual(server.members.get(ids.highMember!)?.roles, [ids.high]);
    await refuses(
        guild.members.kick(server.ownerId),
        denied,
        'permissions.role-hierarchy owner is never a target',
    );
    // Roles below the bot can be edited, but not given a permission the bot lacks.
    await guild.roles.edit(ids.low!, { name: 'low-renamed' });
    await refuses(
        guild.roles.edit(ids.low!, { permissions: [P.Administrator] }),
        denied,
        'permissions.role-hierarchy grant a permission the bot lacks',
    );
    await refuses(
        guild.roles.edit(ids.high!, { name: 'nope' }),
        denied,
        'permissions.role-hierarchy edit higher role',
    );
    // A role cannot be moved above the bot's role.
    await refuses(
        guild.roles.setPositions([{ role: ids.low!, position: 99 }]),
        denied,
        'permissions.role-hierarchy sort above the bot',
    );
    await guild.members.kick(ids.lowMember!);
    assert.equal(server.members.has(ids.lowMember!), false);

    // roles.managed: Roles managed by an integration cannot be granted or removed. That includes the
    // bot's own role.
    await refuses(
        guild.members.addRole({ user: ids.highMember!, role: ids.booster! }),
        denied,
        'roles.managed grant',
    );
    await refuses(
        guild.members.removeRole({ user: server.botUser.id, role: world.botRoleId }),
        denied,
        'roles.managed remove',
    );

    // rate-limits.invalid-requests: Every refused request is recorded. Simulations expect this list to
    // be empty.
    assert.ok(server.refusedCalls().length >= 9);
    assert.ok(server.refusedCalls().every((call) => call.status === 403));
    await world.close();
}

// ── permissions.overwrites, permissions.implicit, permissions.timed-out-members ──

async function permissionComputation(): Promise<void> {
    const ids: Record<string, string> = {};
    const world = await open((server) => {
        ids.a = server.addRole({ name: 'a' }).id;
        ids.b = server.addRole({ name: 'b' }).id;
        ids.manager = server.addRole({ name: 'manager', permissions: [P.ManageChannels] }).id;
        ids.admin = server.addRole({ name: 'admin', permissions: [P.Administrator] }).id;
        server.installBot(BOT_PERMISSIONS);
        ids.both = server.addHuman('both', [ids.a, ids.b]).id;
        ids.onlyA = server.addHuman('only-a', [ids.a]).id;
        ids.managerUser = server.addHuman('manager-user', [ids.manager]).id;
        ids.adminUser = server.addHuman('admin-user', [ids.admin]).id;
        const view = P.ViewChannel.toString();
        ids.channel = server.addChannel({
            name: 'coolstuff',
            overwrites: [
                { id: server.guildId, type: 0, allow: '0', deny: view },
                { id: ids.a, type: 0, allow: '0', deny: P.SendMessages.toString() },
                {
                    id: ids.b,
                    type: 0,
                    allow: (P.ViewChannel | P.SendMessages).toString(),
                    deny: '0',
                },
                { id: ids.onlyA, type: 1, allow: view, deny: '0' },
            ],
        }).id;
        ids.open = server.addChannel({ name: 'open' }).id;
    });
    const { server, guild } = world;
    const can = (user: string, flag: bigint) =>
        Boolean(server.channelPermissions(user, ids.channel!) & flag);

    // permissions.overwrites: Role overwrites apply all denies first and then all allows, so one role's
    // allow beats another role's deny.
    assert.equal(can(ids.both!, P.ViewChannel), true, '@everyone deny < role allow');
    assert.equal(can(ids.both!, P.SendMessages), true, 'role a deny < role b allow');
    // Member overwrites are applied last.
    assert.equal(can(ids.onlyA!, P.ViewChannel), true, 'a member allow beats the @everyone deny');
    assert.equal(can(ids.onlyA!, P.SendMessages), false, 'the role a deny still applies');
    assert.equal(can(ids.adminUser!, P.ManageRoles), true, 'administrators have every permission');
    assert.equal(can(server.ownerId, P.ManageRoles), true, 'the server owner has every permission');

    // permissions.implicit: The bot cannot see this channel (@everyone deny, no allow for the bot role).
    // Even with the server-level permissions, it cannot post in or delete a channel it cannot see.
    const noAccess = { status: 403, code: 50001 };
    await refuses(
        world.client.rest.post(Routes.channelMessages(ids.channel!), { body: { content: 'hi' } }),
        noAccess,
        'permissions.implicit send without view',
    );
    await refuses(
        world.client.rest.delete(Routes.channel(ids.channel!)),
        noAccess,
        'permissions.implicit delete without view',
    );
    assert.throws(
        () => server.actAs(ids.managerUser!).deleteChannel(ids.channel!),
        /Missing Access/u,
        'permissions.implicit: a human cannot delete a channel they cannot see either',
    );

    // permissions.timed-out-members: A timed-out member keeps only View Channel and Read Message History.
    await guild.members.edit(ids.managerUser!, {
        communicationDisabledUntil: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.equal(
        server.basePermissions(ids.managerUser!) & P.ManageChannels,
        0n,
        'a timed-out manager loses Manage Channels',
    );
    assert.throws(() => server.actAs(ids.managerUser!).deleteChannel(ids.open!));
    assert.ok(server.channelPermissions(ids.managerUser!, ids.open!) & P.ViewChannel);
    server.advanceTime(61_000);
    assert.ok(
        server.basePermissions(ids.managerUser!) & P.ManageChannels,
        'it comes back when the timeout ends',
    );

    // members.timeout-limits: A timeout cannot exceed 28 days and cannot be applied to administrators
    // or the server owner.
    await refuses(
        guild.members.edit(ids.both!, {
            communicationDisabledUntil: new Date(
                server.now() + 29 * 24 * 60 * 60 * 1000,
            ).toISOString(),
        }),
        { status: 400, code: 50035 },
        'members.timeout-limits 28 days',
    );
    // The admin role sits below the bot role, yet administrators still cannot be timed out.
    await refuses(
        guild.members.edit(ids.adminUser!, {
            communicationDisabledUntil: new Date(server.now() + 60_000).toISOString(),
        }),
        { status: 403, code: 50013 },
        'members.timeout-limits administrators are exempt',
    );
    await world.close();
}

// ── channels.overwrite-reach ───────────────────────────────────────────────

async function overwriteReach(): Promise<void> {
    const ids: Record<string, string> = {};
    const world = await open((server) => {
        ids.mod = server.addRole({ name: 'mod' }).id;
        server.installBot(BOT_PERMISSIONS);
        ids.existing = server.addChannel({
            name: 'existing',
            overwrites: [{ id: ids.mod, type: 0, allow: P.ManageThreads.toString(), deny: '0' }],
        }).id;
        ids.delegated = server.addChannel({ name: 'delegated' }).id;
    });
    const { server, guild } = world;
    const denied = { status: 403, code: 50013 };

    // Creating a channel: if the overwrites include even one permission the bot lacks (Manage Threads),
    // the whole channel creation is rejected.
    await refuses(
        guild.channels.create({
            name: 'new',
            permissionOverwrites: [{ id: ids.mod!, allow: [P.ManageMessages, P.ManageThreads] }],
        }),
        denied,
        'channels.overwrite-reach create with a permission the bot lacks',
    );
    await refuses(
        guild.channels.create({
            name: 'new',
            permissionOverwrites: [{ id: ids.mod!, deny: [P.MentionEveryone] }],
        }),
        denied,
        'channels.overwrite-reach create denying a permission the bot lacks',
    );
    // Only administrators can put Manage Roles in an overwrite, even if the bot has it.
    await refuses(
        guild.channels.create({
            name: 'new',
            permissionOverwrites: [{ id: ids.mod!, allow: [P.ManageRoles] }],
        }),
        denied,
        'channels.overwrite-reach create with MANAGE_ROLES',
    );
    const created = await guild.channels.create({
        name: 'new',
        permissionOverwrites: [{ id: ids.mod!, allow: [P.ManageMessages] }],
    });
    assert.equal(server.channels.get(created.id)?.permission_overwrites.length, 1);

    // Existing channel: permissions the bot lacks cannot be changed.
    await refuses(
        created.permissionOverwrites.edit(ids.mod!, { AddReactions: false }),
        denied,
        'channels.overwrite-reach edit a permission the bot lacks',
    );
    await created.permissionOverwrites.edit(ids.mod!, { SendMessages: false });
    // An overwrite that already contains a permission the bot lacks can be sent back as is, as long as
    // that permission is left alone.
    const existing = guild.channels.cache.get(ids.existing!);
    assert.ok(existing?.type === ChannelType.GuildText);
    await existing.edit({
        name: 'existing-renamed',
        permissionOverwrites: [{ id: ids.mod!, allow: [P.ManageThreads] }],
    });
    await refuses(
        existing.permissionOverwrites.delete(ids.mod!),
        denied,
        'channels.overwrite-reach removing a permission the bot lacks',
    );
    // If the channel has an overwrite that allows Manage Roles for the bot, there is no restriction.
    server.channels.get(ids.delegated!)!.permission_overwrites.push({
        id: world.botRoleId,
        type: 0,
        allow: P.ManageRoles.toString(),
        deny: '0',
    });
    await world.client.rest.put(Routes.channelPermission(ids.delegated!, ids.mod!), {
        body: { type: OverwriteType.Role, allow: P.ManageThreads.toString(), deny: '0' },
    });
    await world.close();
}

// ── channels.obfuscation ───────────────────────────────────────────────────

async function channelObfuscation(): Promise<void> {
    const ids: Record<string, string> = {};
    let hide: Array<{ id: string; type: 0; allow: string; deny: string }> = [];
    const world = await open((server) => {
        server.installBot(BOT_PERMISSIONS);
        hide = [{ id: server.guildId, type: 0, allow: '0', deny: P.ViewChannel.toString() }];
        ids.staff = server.addChannel({
            name: 'staff',
            type: ChannelType.GuildCategory,
            overwrites: hide,
        }).id;
        ids.secret = server.addChannel({
            name: 'secret-plans',
            parentId: ids.staff,
            overwrites: hide,
            topic: 'private topic',
        }).id;
        ids.mixed = server.addChannel({
            name: 'mixed',
            type: ChannelType.GuildCategory,
            overwrites: hide,
        }).id;
        ids.visibleChild = server.addChannel({ name: 'visible-child', parentId: ids.mixed }).id;
        ids.general = server.addChannel({ name: 'general' }).id;
    });
    const { server, guild, client } = world;
    const cached = (id: string) => {
        const channel = guild.channels.cache.get(id);
        assert.ok(channel && 'permissionOverwrites' in channel);
        return channel;
    };

    // Gateway: channels the bot cannot see arrive obfuscated. Only id, type, position, and parent_id
    // can be trusted.
    const secret = cached(ids.secret!);
    assert.equal(secret.name, OBFUSCATED_CHANNEL_NAME, 'channels.obfuscation name');
    assert.ok(secret.flags.bitfield & CHANNEL_OBFUSCATED, 'channels.obfuscation flag');
    assert.equal(secret.parentId, ids.staff);
    assert.equal(secret.permissionOverwrites.cache.size, 1);
    assert.equal((secret as { topic?: string | null }).topic ?? null, null);
    // Categories: obfuscated if none of their child channels is visible, visible if at least one is.
    assert.equal(cached(ids.staff!).name, OBFUSCATED_CHANNEL_NAME);
    assert.equal(cached(ids.mixed!).name, 'mixed');
    assert.equal(cached(ids.general!).name, 'general');

    // HTTP: hidden channels are left out of the channel list entirely, and fetching one directly is
    // refused.
    const listed = (await client.rest.get(Routes.guildChannels(guild.id))) as Array<{ id: string }>;
    assert.deepEqual(
        listed.map((channel) => channel.id).sort(),
        [ids.mixed, ids.visibleChild, ids.general].sort(),
        'channels.obfuscation GET /guilds/{guild.id}/channels omits hidden channels',
    );
    await refuses(
        client.rest.get(Routes.channel(ids.secret!)),
        { status: 403, code: 50001 },
        'channels.obfuscation fetch hidden channel',
    );

    // A newly created channel the bot cannot see arrives obfuscated too.
    const created = server.actAs(server.ownerId).createChannel({
        name: 'new-secret',
        parentId: ids.staff,
        permission_overwrites: hide,
    });
    await pause();
    assert.equal(cached(created.id).name, OBFUSCATED_CHANNEL_NAME);

    // When the bot can see a channel again, the full channel arrives in a CHANNEL_UPDATE, along with
    // its parent category if that was obfuscated too.
    const updates: string[] = [];
    client.on(Events.ChannelUpdate, (_before, after) => {
        if ('name' in after) updates.push(`${after.id}:${after.name}`);
    });
    server.channels.get(ids.secret!)!.permission_overwrites.push({
        id: world.botRoleId,
        type: 0,
        allow: P.ViewChannel.toString(),
        deny: '0',
    });
    // A human made this permission change. Report it to the fake server so it sends the events
    // Discord would.
    server.actAs(server.ownerId).setRolePermissions(world.botRoleId, BOT_PERMISSIONS);
    await pause();
    assert.equal(cached(ids.secret!).name, 'secret-plans');
    assert.equal(cached(ids.staff!).name, 'staff', 'the parent category arrives in full too');
    assert.ok(updates.includes(`${ids.secret}:secret-plans`));
    assert.equal(
        cached(created.id).name,
        OBFUSCATED_CHANNEL_NAME,
        'a channel that is still hidden stays obfuscated',
    );

    // When a hidden channel is deleted, the delete event is obfuscated too (its name and permissions
    // are not revealed). Detect obfuscation by flags, not by name; id, type, and parent_id can still
    // be trusted.
    const deleted: Array<{
        id: string;
        name: string;
        obfuscated: boolean;
        parentId: string | null;
        overwrites: number;
    }> = [];
    client.on(Events.ChannelDelete, (channel) => {
        if (!('permissionOverwrites' in channel)) return;
        deleted.push({
            id: channel.id,
            name: channel.name,
            obfuscated: (channel.flags.bitfield & CHANNEL_OBFUSCATED) !== 0,
            parentId: channel.parentId,
            overwrites: channel.permissionOverwrites.cache.size,
        });
    });
    server.actAs(server.ownerId).deleteChannel(created.id);
    await pause();
    assert.deepEqual(
        deleted,
        [
            {
                id: created.id,
                name: OBFUSCATED_CHANNEL_NAME,
                obfuscated: true,
                parentId: ids.staff,
                overwrites: 1,
            },
        ],
        'channels.obfuscation CHANNEL_DELETE of a hidden channel',
    );
    // Deleting a visible channel sends the full channel.
    server.actAs(server.ownerId).deleteChannel(ids.general!);
    await pause();
    assert.deepEqual(
        deleted.slice(1).map(({ id, name, obfuscated }) => ({ id, name, obfuscated })),
        [{ id: ids.general, name: 'general', obfuscated: false }],
        'channels.obfuscation CHANNEL_DELETE of a visible channel',
    );
    await world.close();
}

// ── interactions.response-deadline, uploads.size-limit ─────────────────────

async function interactionDeadlines(): Promise<void> {
    const ids: Record<string, string> = {};
    const world = await open((server) => {
        server.installBot(BOT_PERMISSIONS);
        ids.channel = server.addChannel({ name: 'commands' }).id;
        ids.user = server.addHuman('someone').id;
    });
    const { server, client, guild } = world;
    let handler: (interaction: Interaction) => Promise<void> = async () => undefined;
    const outcomes: unknown[] = [];
    client.on(Events.InteractionCreate, (interaction) => {
        handler(interaction).then(
            () => outcomes.push('ok'),
            (error: { code?: number }) => outcomes.push(error.code),
        );
    });
    const run = async (name: string, handle: typeof handler): Promise<unknown> => {
        handler = handle;
        server.actAs(ids.user!).slash(name, ids.channel!);
        await pause(60);
        return outcomes.pop();
    };
    const text = { content: 'ok', flags: MessageFlags.Ephemeral } as const;

    // A first response within 3 seconds is accepted; a second first response is rejected.
    assert.equal(
        await run('in-time', async (interaction) => {
            if (!interaction.isChatInputCommand()) return;
            // uploads.size-limit: The default upload limit sent with an interaction is 20 MiB.
            assert.equal(interaction.attachmentSizeLimit, 20 * 1024 * 1024);
            await interaction.reply(text);
            await client.rest
                .post(Routes.interactionCallback(interaction.id, interaction.token), {
                    body: { type: 4, data: { content: 'again' } },
                    auth: false,
                })
                .catch((error: { code?: number }) => assert.equal(error.code, 40060));
            await interaction.followUp(text);
        }),
        'ok',
    );
    assert.deepEqual(server.failedInteractions(), []);

    // A first response after 3 seconds is rejected as an unknown interaction, and the token can no
    // longer be used.
    assert.equal(
        await run('too-late', async (interaction) => {
            if (!interaction.isChatInputCommand()) return;
            server.advanceTime(3_100);
            await interaction.reply(text);
        }),
        10062,
        'interactions.response-deadline late first response',
    );

    // The token can only be used for 15 minutes.
    assert.equal(
        await run('expired', async (interaction) => {
            if (!interaction.isChatInputCommand()) return;
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            server.advanceTime(15 * 60_000 + 1_000);
            await interaction.editReply({ content: 'done' });
        }),
        50027,
        'interactions.response-deadline expired token',
    );

    // An interaction that never gets a response shows up as failed to the user.
    await run('ignored', async () => undefined);

    // Requests sent before the first response are recorded against that interaction and are not mixed
    // up with requests from other handlers.
    assert.equal(
        await run('fetch-first', async (interaction) => {
            if (!interaction.isChatInputCommand()) return;
            await Promise.all([
                guild.members.fetch({ user: ids.user!, force: true }),
                guild.roles.fetch(undefined, { force: true }),
            ]);
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            await guild.members.fetch({ user: ids.user!, force: true });
            await interaction.editReply({ content: 'done' });
        }),
        'ok',
    );
    assert.deepEqual(
        server.requestsBeforeResponse().map((finding) => [finding.interaction, finding.detail]),
        [
            [
                '/fetch-first',
                'GET /guilds/{guild_id}/members/{user_id}, GET /guilds/{guild_id}/roles',
            ],
        ],
        'interactions.response-deadline requests before the first response',
    );

    // If each request takes 1.1 seconds (as when Discord is slow), a handler that sends three requests
    // before responding misses the 3-second deadline.
    server.interactionLedger.assumedRequestLatencyMs = 1_100;
    assert.equal(
        await run('slow-discord', async (interaction) => {
            if (!interaction.isChatInputCommand()) return;
            for (let index = 0; index < 3; index += 1) {
                await guild.members.fetch({ user: ids.user!, force: true });
            }
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        }),
        10062,
        'interactions.response-deadline requests before the response eat the deadline',
    );
    server.interactionLedger.assumedRequestLatencyMs = 0;

    assert.deepEqual(
        server.failedInteractions().map((finding) => `${finding.kind} ${finding.interaction}`),
        [
            'missed-deadline /too-late',
            'expired-token /expired',
            'never-acknowledged /ignored',
            'missed-deadline /slow-discord',
        ],
    );
    assert.throws(() => server.assertOfficialContract(), /interaction failed/u);
    await world.close();
}

// ── audit-log.* , gateway.request-guild-members ────────────────────────────

async function auditLogAndGateway(): Promise<void> {
    const ids: Record<string, string> = {};
    const world = await open((server) => {
        ids.r1 = server.addRole({ name: 'r1' }).id;
        ids.r2 = server.addRole({ name: 'r2' }).id;
        ids.r3 = server.addRole({ name: 'r3' }).id;
        server.installBot(BOT_PERMISSIONS);
        ids.c1 = server.addChannel({ name: 'c1' }).id;
        ids.c2 = server.addChannel({ name: 'c2' }).id;
        for (let index = 0; index < 5; index += 1) server.addHuman(`member-${index}`);
    });
    const { server, guild, client } = world;
    const events: number[] = [];
    client.on(Events.GuildAuditLogEntryCreate, (entry) => events.push(entry.action));
    const ROLE_POSITION_UPDATE = 33;
    const CHANNEL_POSITION_UPDATE = 16;
    const entriesOf = (type: number) =>
        server.auditLog.filter((entry) => Number(entry.action_type) === type);

    // audit-log.events: Role and channel reorders are logged with new action types. discord-api-types
    // added these values in 0.38.62; the fake server uses the raw numbers so it also works with earlier
    // versions.
    assert.ok([undefined, ROLE_POSITION_UPDATE].includes(AuditLogEvent.RolePositionUpdate));
    assert.ok([undefined, CHANNEL_POSITION_UPDATE].includes(AuditLogEvent.ChannelPositionUpdate));
    await guild.roles.setPositions([{ role: ids.r1!, position: 3 }]);
    await pause();
    assert.equal(entriesOf(ROLE_POSITION_UPDATE).length, 1);
    assert.deepEqual(events, [ROLE_POSITION_UPDATE]);

    // audit-log.entry-merging: The same action repeated in quick succession is merged into the first
    // entry, and no new event is sent.
    await guild.roles.setPositions([{ role: ids.r2!, position: 3 }]);
    await pause();
    assert.equal(entriesOf(ROLE_POSITION_UPDATE).length, 1, 'no new entry is created');
    assert.ok(Number(entriesOf(ROLE_POSITION_UPDATE)[0]?.options?.count) >= 2, 'count goes up');
    assert.deepEqual(events, [ROLE_POSITION_UPDATE], 'a merged request sends no event');
    // Once enough time has passed, the action creates a new entry.
    server.advanceTime(6 * 60_000);
    await guild.roles.setPositions([{ role: ids.r3!, position: 1 }]);
    await pause();
    assert.equal(entriesOf(ROLE_POSITION_UPDATE).length, 2);

    await guild.channels.setPositions([{ channel: ids.c1!, position: 5 }]);
    await pause();
    assert.equal(entriesOf(CHANNEL_POSITION_UPDATE).length, 1);
    // Actions that are never merged (channel delete) create a new entry and event every time.
    await guild.channels.delete(ids.c1!);
    await guild.channels.delete(ids.c2!);
    await pause();
    assert.equal(entriesOf(AuditLogEvent.ChannelDelete).length, 2);

    // audit-log.reason: A reason can be up to 512 characters. Discord counts characters, not bytes:
    // the Korean syllable below (U+AC00) is 3 bytes in UTF-8, so 512 of them (1,536 bytes) are still
    // accepted, and 513 are rejected.
    await guild.roles.edit(ids.r1!, { name: 'ok', reason: '가'.repeat(512) });
    await refuses(
        guild.roles.edit(ids.r1!, { name: 'no', reason: '가'.repeat(513) }),
        { status: 400, code: 50035 },
        'audit-log.reason too long',
    );

    // gateway.request-guild-members: The full member list is requested over the gateway and arrives
    // in chunks.
    const members = await guild.members.fetch();
    assert.equal(members.size, server.members.size);
    server.memberChunkMode = 'rate-limited';
    await assert.rejects(guild.members.fetch({ time: 2_000 }), /rate limited/iu);
    await world.close();
}

// ── components.* ──────────────────────────────────────────────────────────

type Json = Record<string, unknown>;
const V2 = MessageFlags.IsComponentsV2;
const row = (...components: Json[]): Json => ({ type: 1, components });
const button = (custom_id: string, more: Json = {}): Json => ({
    type: 2,
    style: 1,
    label: 'Button',
    custom_id,
    ...more,
});
const text = (content = 'Text'): Json => ({ type: 10, content });
const menuItem = (custom_id: string, more: Json = {}): Json => ({
    type: 26,
    label: 'Item',
    custom_id,
    ...more,
});
const overflowMenu = (...groups: Json[][]): Json => ({
    type: 25,
    groups: groups.map((components) => ({ components })),
});
const collapsible = (...components: Json[]): Json => ({
    type: 24,
    items: [{ label: 'More', components }],
});
const times = <T>(count: number, make: (index: number) => T): T[] =>
    Array.from({ length: count }, (_, index) => make(index));

async function componentRules(): Promise<void> {
    let channelId = '';
    const world = await open((server) => {
        channelId = server.addChannel({ name: 'general' }).id;
    });
    const { server, client } = world;
    const send = (components: Json[], flags: number = V2) =>
        client.rest.post(Routes.channelMessages(channelId), {
            body: { components, flags },
        }) as Promise<{ id: string; flags: number; components: Json[] }>;
    const invalid = { status: 400, code: 50035 };

    // components.v2-limits
    await refuses(send([text()], 0), invalid, 'components.v2-limits text without the flag');
    await refuses(
        send([row(overflowMenu([menuItem('a')]))], 0),
        invalid,
        'components.v2-limits overflow menu without the flag',
    );
    await send(times(5, (i) => row(button(`b${i}`))), 0);
    await refuses(
        send(times(6, (i) => row(button(`b${i}`))), 0),
        invalid,
        'components.v2-limits 6 legacy rows',
    );
    // A collapsible counts, and so does everything inside its items, but the items themselves do not.
    await send([collapsible(...times(39, () => text()))]);
    await refuses(
        send([collapsible(...times(40, () => text()))]),
        invalid,
        'components.v2-limits 41 components',
    );
    // Once set, the flag stays, so an edit does not have to send it again and cannot remove it.
    const sent = await send([text('before')]);
    for (const flags of [undefined, 0]) {
        const edited = (await client.rest.patch(Routes.channelMessage(channelId, sent.id), {
            body: { components: [text('after')], flags },
        })) as { flags: number };
        assert.equal(edited.flags & V2, V2);
    }

    // components.placement
    const select = { type: 5, custom_id: 'who' };
    await send([row(select)], 0);
    await refuses(
        send([row(button('a'), select)], 0),
        invalid,
        'components.placement button next to a select',
    );
    await refuses(
        send([row(overflowMenu([menuItem('a')]), select)]),
        invalid,
        'components.placement overflow menu next to a select',
    );
    const items = (prefix: string, count: number) =>
        times(count, (index) => menuItem(`${prefix}${index}`));
    await send([row(button('a'), overflowMenu(items('a', 4), items('b', 4)))]);
    await refuses(
        send([row(overflowMenu(items('a', 5), items('b', 4)))]),
        invalid,
        'components.placement 9 menu items',
    );

    // components.action-fields
    const url = 'https://example.com';
    await send([row(button('', { style: 5, custom_id: undefined, url }))], 0);
    await send([row(overflowMenu([menuItem('', { style: 3, custom_id: undefined, url })]))]);
    const wrongFields: Array<[string, Json]> = [
        ['button without custom_id', button('', { custom_id: undefined })],
        ['button with url', button('a', { url })],
        ['link button without url', button('', { style: 5, custom_id: undefined })],
        ['link button with custom_id', button('a', { style: 5, url })],
        ['premium button with label', { type: 2, style: 6, sku_id: '1', label: 'Buy' }],
        ['item without custom_id', overflowMenu([menuItem('', { custom_id: undefined })])],
        ['item with url', overflowMenu([menuItem('a', { url })])],
        ['link item with custom_id', overflowMenu([menuItem('a', { style: 3, url })])],
        ['link item without url', overflowMenu([menuItem('', { style: 3, custom_id: undefined })])],
    ];
    for (const [what, component] of wrongFields)
        await refuses(send([row(component)]), invalid, `components.action-fields ${what}`);

    // A refusal shows up in the final report like any other request Discord does not accept.
    assert.throws(() => server.assertOfficialContract(), /needs the IS_COMPONENTS_V2 message flag/u);

    // Thumbnail sizes come back in the response, and unknown sizes are refused.
    const thumbnail = (size: number): Json => ({
        type: 9,
        components: [text()],
        accessory: { type: 11, media: { url: 'https://example.com/a.png' }, size },
    });
    const sized = await send([thumbnail(4)]);
    assert.equal((sized.components[0]!.accessory as Json).size, 4);
    await refuses(send([thumbnail(9)]), invalid, 'unknown thumbnail size');
    await world.close();
}

/** interactions.component-values, driven through the interaction classes discord.js gives a bot. */
async function componentValues(): Promise<void> {
    let channelId = '';
    let userId = '';
    const world = await open((server) => {
        channelId = server.addChannel({ name: 'general' }).id;
        userId = server.addHuman('user').id;
    });
    const { server, client } = world;
    const user = server.actAs(userId);
    const field = (type: number, custom_id: string, more: Json = {}): Json => ({
        type: 18,
        label: custom_id,
        component: { type, custom_id, ...more },
    });
    const options = ['x', 'y'].map((value) => ({ value, label: value }));
    const modal = {
        custom_id: 'setup',
        title: 'Setup',
        components: [
            field(28, 'color'),
            field(28, 'preset', { default: 0x5865f2 }),
            field(28, 'optional', { required: false }),
            field(21, 'radio', { options }),
            field(23, 'checkbox'),
        ],
    };
    const seen: Interaction[] = [];
    client.on(Events.InteractionCreate, (interaction) => {
        seen.push(interaction);
        const opensModal = interaction.isMessageComponent() && interaction.customId === 'ban';
        void client.rest.post(Routes.interactionCallback(interaction.id, interaction.token), {
            auth: false,
            body: opensModal
                ? { type: 9, data: modal }
                : { type: 4, data: { flags: V2, components: [text('ok')] } },
        });
    });

    const message = (await client.rest.post(Routes.channelMessages(channelId), {
        body: {
            flags: V2,
            components: [
                collapsible(row(button('hidden'), overflowMenu([menuItem('kick')], [menuItem('ban')]))),
            ],
        },
    })) as { id: string };
    // Buttons inside a collapsible and items inside an overflow menu can be clicked.
    user.click(message.id, 'hidden');
    await server.settle();
    assert.ok(seen.at(-1)?.isButton());
    const opened = user.click(message.id, 'ban');
    await server.settle();
    const clicked = seen.at(-1);
    assert.ok(clicked?.isMessageComponent());
    assert.equal(clicked.componentType, 26);
    assert.equal('values' in clicked, false);

    // A person cannot submit without a required color, or with something that is not a color.
    assert.throws(() => user.submitModal(opened, { radio: 'x' }), /color is required/u);
    assert.throws(() => user.submitModal(opened, { color: 0x1000000 }), /takes a color/u);
    assert.throws(() => user.submitModal(opened, { color: 0, radio: 'z' }), /no option z/u);
    user.submitModal(opened, { color: 0x57f287, radio: 'y', checkbox: true });
    await server.settle();
    const submitted = seen.at(-1);
    assert.ok(submitted?.isModalSubmit());
    const value = (id: string) =>
        (submitted.fields.fields.get(id) as unknown as { value: unknown }).value;
    assert.deepEqual(
        ['color', 'preset', 'optional', 'radio', 'checkbox'].map(value),
        [0x57f287, 0x5865f2, null, 'y', true],
    );
    server.assertOfficialContract();
    await world.close();
}

/** A component type added to the spec must get a response shape before the spec can be re-pinned. */
function everyMessageComponentHasAResponse(): void {
    const schemas = Object.entries(loadOfficialSpec().components.schemas).filter(([name]) =>
        name.endsWith('ComponentForMessageRequest'),
    );
    assert.ok(schemas.length >= 17);
    for (const [name, schema] of schemas) {
        const { type } = schema.properties as { type: { enum: number[] } };
        const component = { type: type.enum[0], accessory: button('a') };
        assert.doesNotThrow(() => toComponentResponses([component], () => '1'), name);
    }
}

test('permissions.role-hierarchy, roles.managed', roleHierarchy);
test(
    'permissions.overwrites, permissions.implicit, permissions.timed-out-members',
    permissionComputation,
);
test('channels.overwrite-reach', overwriteReach);
test('channels.obfuscation', channelObfuscation);
test('interactions.response-deadline, uploads.size-limit', interactionDeadlines);
test('audit-log.*, gateway.request-guild-members', auditLogAndGateway);
test('components.v2-limits, components.placement, components.action-fields', componentRules);
test('interactions.component-values', componentValues);
test('every message component in the spec has a response shape', everyMessageComponentHasAResponse);
