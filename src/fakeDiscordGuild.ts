/**
 * A single fake Discord guild for tests.
 *
 * It drives a real discord.js `Client`: REST requests are intercepted through `rest.makeRequest` and applied to
 * the guild state, and every change is fed back, as Discord would, as gateway packets (CHANNEL_DELETE, etc.)
 * into discord.js's own packet handlers. People (raiders, admins) act through `actAs(userId)`; the bot acts
 * through the REST requests its code sends. Both paths write audit log entries and go through the same
 * permission and role hierarchy rules.
 *
 * The Discord rules this server follows come from two places:
 * - Request and response shapes: Discord's official OpenAPI spec (`official/openapi.json`).
 * - Behavioral rules (role ordering, the 3-second response deadline, channel obfuscation, etc.):
 *   `rules/catalog.json`. Each rule cites the section of the official docs it is based on and the place in
 *   this file that enforces it.
 * `npm run drift` reports when Discord has changed.
 */
import path from 'node:path';

import { AuditLogEvent, ChannelType, PermissionFlagsBits, type Client } from 'discord.js';

import { findMergeTarget, mergeInto } from './fake/auditLogMerging';
import { obfuscateChannel, viewableChannelIds } from './fake/channelVisibility';
import { toComponentResponses } from './fake/componentResponses';
import { IS_COMPONENTS_V2, messageComponentProblems } from './fake/componentRules';
import { ComponentType, SELECT_TYPES, walkComponents } from './fake/componentTree';
import { submittedValue, type ModalFieldValue } from './fake/modalValues';
import { InteractionLedger, type InteractionFinding } from './fake/interactionLedger';
import { DiscordRestContract, type ContractIssue } from './spec/restContract';

// discord.js's table of gateway dispatch handlers. Packets are fed through it instead of a real connection.
// It is an internal path not listed in the package's exports, so it is loaded by its file path inside the
// installed discord.js.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PacketHandlers = require(
    path.join(path.dirname(require.resolve('discord.js')), 'client', 'websocket', 'handlers'),
) as Record<string, (client: Client, packet: { t: string; d: unknown }, shard: FakeShard) => void>;

const DISCORD_EPOCH = 1_420_070_400_000n;
const ALL_PERMISSIONS = Object.values(PermissionFlagsBits).reduce((acc, bit) => acc | bit, 0n);

let snowflakeIncrement = 0n;

/** A Discord snowflake for the current time, so `createdTimestamp` matches when the event actually happened. */
export function snowflakeAt(timestamp = Date.now()): string {
    snowflakeIncrement = (snowflakeIncrement + 1n) & 0xfffn;
    return (
        ((BigInt(timestamp) - DISCORD_EPOCH) << 22n) |
        (1n << 17n) |
        snowflakeIncrement
    ).toString();
}

interface FakeShard {
    id: number;
    status: number;
    ping: number;
    checkReady(): void;
    send(payload: { op: number; d: Record<string, unknown> }): void;
}

/** How Discord answers Request Guild Members (gateway opcode 8). */
export type MemberChunkMode = 'ok' | 'rate-limited' | 'rate-limited-once' | 'silent';

export interface RawUser {
    id: string;
    username: string;
    discriminator: string;
    global_name: string | null;
    avatar: null;
    bot?: boolean;
    public_flags: number;
    flags: number;
    primary_guild: null;
}

export interface RawRole {
    id: string;
    name: string;
    color: number;
    colors: { primary_color: number; secondary_color: null; tertiary_color: null };
    hoist: boolean;
    position: number;
    permissions: string;
    managed: boolean;
    mentionable: boolean;
    icon: null;
    unicode_emoji: null;
    flags: number;
    tags?: { bot_id?: string };
}

export interface RawOverwrite {
    id: string;
    type: 0 | 1;
    allow: string;
    deny: string;
}

export interface RawChannel {
    id: string;
    type: number;
    guild_id: string;
    name: string;
    position: number;
    parent_id: string | null;
    permission_overwrites: RawOverwrite[];
    topic?: string | null;
    nsfw?: boolean;
    rate_limit_per_user?: number;
    bitrate?: number;
    user_limit?: number;
    last_message_id?: null;
    flags: number;
}

export interface RawMember {
    user: RawUser;
    roles: string[];
    nick: string | null;
    avatar: null;
    banner: null;
    joined_at: string;
    premium_since: null;
    deaf: boolean;
    mute: boolean;
    flags: number;
    pending: boolean;
    communication_disabled_until: string | null;
}

export interface RawAuditEntry {
    id: string;
    guild_id: string;
    action_type: AuditLogEvent;
    user_id: string;
    target_id: string | null;
    changes?: Array<{ key: string; old_value?: unknown; new_value?: unknown }>;
    options?: Record<string, unknown>;
    reason?: string | null;
}

export interface RawWebhook {
    id: string;
    type: 1;
    guild_id: string;
    channel_id: string;
    name: string;
    avatar: null;
    token: string;
    application_id: null;
    user: RawUser;
}

export interface SentMessage {
    id: string;
    channelId: string;
    body: Record<string, unknown>;
    at: number;
    /** Edits made by the bot, oldest first. The last one is what the message currently shows. */
    edits: Array<{ body: Record<string, unknown>; at: number }>;
}

/**
 * One command, button press, or modal submission by a user. Tracks the bot's responses and the message they
 * produced.
 */
export interface InteractionRecord {
    id: string;
    token: string;
    userId: string;
    channelId: string;
    type: number;
    callbacks: Array<{ type: number; data: Record<string, unknown> | undefined }>;
    /** The message this interaction's response shows (for a button update, the original message with the button). */
    messageId: string | null;
    sourceMessageId: string | null;
    modal: Record<string, unknown> | null;
    followupIds: string[];
}

export interface RestCall {
    method: string;
    path: string;
    status: number;
    body: unknown;
    reason: string | null;
    at: number;
}

class FakeDiscordError extends Error {
    constructor(
        readonly status: number,
        readonly code: number,
        message: string,
    ) {
        super(message);
    }
}

const Missing = {
    channel: () => new FakeDiscordError(404, 10003, 'Unknown Channel'),
    member: () => new FakeDiscordError(404, 10007, 'Unknown Member'),
    role: () => new FakeDiscordError(404, 10011, 'Unknown Role'),
    user: () => new FakeDiscordError(404, 10013, 'Unknown User'),
    webhook: () => new FakeDiscordError(404, 10015, 'Unknown Webhook'),
    ban: () => new FakeDiscordError(404, 10026, 'Unknown Ban'),
    message: () => new FakeDiscordError(404, 10008, 'Unknown Message'),
};

const missingPermissions = () => new FakeDiscordError(403, 50013, 'Missing Permissions');
const missingAccess = () => new FakeDiscordError(403, 50001, 'Missing Access');

/** Default upload limit per file: 20 MiB, per the official docs. */
const DEFAULT_UPLOAD_LIMIT_BYTES = 20 * 1024 * 1024;
/** Maximum length of `X-Audit-Log-Reason`, in characters. */
const AUDIT_REASON_MAX_LENGTH = 512;
/** A timeout can end at most 28 days from now. */
const TIMEOUT_MAX_MS = 28 * 24 * 60 * 60 * 1000;

function findByCustomId(components: unknown, customId: string): Record<string, unknown> | null {
    for (const component of walkComponents(components)) {
        if (component.custom_id === customId) return component;
    }
    return null;
}

/** A message's flags after an edit. IS_COMPONENTS_V2 cannot be removed once a message has it. */
function flagsOf(before: Record<string, unknown>, edit: Record<string, unknown>): number {
    const old = Number(before.flags ?? 0);
    return Number(edit.flags ?? old) | (old & IS_COMPONENTS_V2);
}

function applyEdit(
    before: Record<string, unknown>,
    edit: Record<string, unknown>,
): Record<string, unknown> {
    const after = { ...before, ...edit };
    return 'flags' in edit ? { ...after, flags: flagsOf(before, edit) } : after;
}

/** The permissions a timed-out member keeps. */
const TIMED_OUT_PERMISSIONS =
    PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory;

function toBits(perms: readonly bigint[] | bigint): bigint {
    return typeof perms === 'bigint' ? perms : perms.reduce((acc, bit) => acc | bit, 0n);
}

function parseBody(init: RequestInit | undefined): Record<string, unknown> {
    const body = init?.body;
    if (!body) return {};
    if (typeof body === 'string') return JSON.parse(body) as Record<string, unknown>;
    // The undici FormData used by discord.js may be a different class from the global FormData.
    if (typeof (body as { get?: unknown }).get === 'function') {
        const payload = (body as FormData).get('payload_json');
        return typeof payload === 'string' ? (JSON.parse(payload) as Record<string, unknown>) : {};
    }
    if (body instanceof Uint8Array) {
        return JSON.parse(Buffer.from(body).toString('utf8')) as Record<string, unknown>;
    }
    return {};
}

function readHeader(init: RequestInit | undefined, name: string): string | null {
    const headers = init?.headers;
    if (!headers) return null;
    if (headers instanceof Headers) return headers.get(name);
    if (Array.isArray(headers)) {
        const found = headers.find(([key]) => key.toLowerCase() === name.toLowerCase());
        return found?.[1] ?? null;
    }
    const record = headers as Record<string, string>;
    const key = Object.keys(record).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? (record[key] ?? null) : null;
}

export interface FakeGuildOptions {
    name?: string;
    ownerName?: string;
    botName?: string;
    preferredLocale?: string;
}

export class FakeDiscordGuild {
    readonly guildId = snowflakeAt();
    readonly name: string;
    readonly preferredLocale: string;
    readonly users = new Map<string, RawUser>();
    readonly roles = new Map<string, RawRole>();
    readonly channels = new Map<string, RawChannel>();
    readonly members = new Map<string, RawMember>();
    readonly bans = new Map<string, { user: RawUser; reason: string | null }>();
    readonly webhooks = new Map<string, RawWebhook>();
    readonly auditLog: RawAuditEntry[] = [];
    readonly messages: SentMessage[] = [];
    readonly restCalls: RestCall[] = [];
    readonly unhandledRoutes: string[] = [];
    /** Discord's official spec. Both the bot's requests and this fake server's responses are checked against it. */
    private readonly contract = new DiscordRestContract();
    /** Where the bot's requests violated the official spec. Real Discord would have rejected them. */
    readonly requestContractIssues: Array<ContractIssue & { at: number }> = [];
    /** Where this fake server's responses violated the official spec, i.e. the fake drifted from the real thing. */
    readonly responseContractIssues: Array<ContractIssue & { at: number }> = [];
    readonly botUser: RawUser;
    readonly ownerId: string;
    private client: Client | null = null;
    private readonly shard: FakeShard = {
        id: 0,
        status: 0,
        ping: 30,
        checkReady: () => undefined,
        send: (payload) => this.handleGatewaySend(payload),
    };
    /** Delay (ms) before answering a bot REST request. Simulates a slow Discord, or requests racing a shutdown. */
    restDelayMs: (method: string, path: string) => number = () => 0;
    /** How Request Guild Members (opcode 8) is answered. Set by scenarios. */
    memberChunkMode: MemberChunkMode = 'ok';
    /** The retry-after (seconds) Discord reports in 'rate-limited' mode. */
    memberChunkRetryAfterSeconds = 30;
    readonly gatewayRequests: Array<{ op: number; d: Record<string, unknown> }> = [];
    readonly interactions = new Map<string, InteractionRecord>();
    /** Messages created by interaction responses (including ephemeral ones). Message ID → current body. */
    readonly views = new Map<string, Record<string, unknown>>();
    private inFlightRest = 0;
    private lastRestActivity = Date.now();
    private pendingDispatches = 0;
    systemChannelId: string | null = null;
    /**
     * Time (ms) scenarios have skipped ahead. Lets slow rules like the 15-minute token expiry be reproduced
     * without waiting.
     */
    private timeOffsetMs = 0;
    /** Tracks each interaction's initial-response deadline, token lifetime, and pre-response requests. */
    readonly interactionLedger = new InteractionLedger(() => this.now());
    /**
     * Channels the bot could see as of the last check. Kept so channels that become visible again get a full
     * CHANNEL_UPDATE.
     */
    private viewableByBot = new Set<string>();
    /** When each audit log entry was created (for the merge window). */
    private readonly auditEntryTimes = new Map<string, number>();

    constructor(options: FakeGuildOptions = {}) {
        this.name = options.name ?? 'Test Server';
        this.preferredLocale = options.preferredLocale ?? 'en-US';
        this.botUser = this.addUser({ username: options.botName ?? 'test-bot', bot: true });
        const owner = this.addUser({ username: options.ownerName ?? 'owner' });
        this.ownerId = owner.id;
        // The @everyone role ID is the same as the guild ID.
        this.roles.set(
            this.guildId,
            this.rawRole(this.guildId, '@everyone', 0, [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.ReadMessageHistory,
                PermissionFlagsBits.Connect,
                PermissionFlagsBits.Speak,
            ]),
        );
        this.addMember(owner.id, []);
    }

    // ── Guild setup ───────────────────────────────────────────

    addUser(params: { username: string; bot?: boolean; verifiedBot?: boolean }): RawUser {
        const id = snowflakeAt();
        const flags = params.verifiedBot ? 1 << 16 : 0;
        const user: RawUser = {
            id,
            username: params.username,
            discriminator: '0',
            global_name: params.username,
            avatar: null,
            ...(params.bot ? { bot: true } : {}),
            public_flags: flags,
            flags,
            primary_guild: null,
        };
        this.users.set(id, user);
        return user;
    }

    addRole(params: {
        name: string;
        permissions?: readonly bigint[] | bigint;
        managed?: boolean;
        botId?: string;
        color?: number;
        hoist?: boolean;
        mentionable?: boolean;
    }): RawRole {
        const role = this.rawRole(
            snowflakeAt(),
            params.name,
            this.nextRolePosition(),
            params.permissions ?? [],
            params,
        );
        this.roles.set(role.id, role);
        return role;
    }

    addChannel(params: {
        name: string;
        type?: ChannelType;
        parentId?: string | null;
        overwrites?: RawOverwrite[];
        topic?: string | null;
        rateLimitPerUser?: number;
        nsfw?: boolean;
    }): RawChannel {
        const channel = this.rawChannel(snowflakeAt(), params);
        this.channels.set(channel.id, channel);
        return channel;
    }

    addMember(userId: string, roleIds: string[]): RawMember {
        const user = this.requireUser(userId);
        const member: RawMember = {
            user,
            roles: [...roleIds],
            nick: null,
            avatar: null,
            banner: null,
            joined_at: new Date().toISOString(),
            premium_since: null,
            deaf: false,
            mute: false,
            flags: 0,
            pending: false,
            communication_disabled_until: null,
        };
        this.members.set(userId, member);
        return member;
    }

    /** Creates a human user and adds them to the guild. */
    addHuman(username: string, roleIds: string[] = []): RawUser {
        const user = this.addUser({ username });
        this.addMember(user.id, roleIds);
        return user;
    }

    /** Puts the bot in the guild, along with its managed integration role. */
    installBot(permissions: readonly bigint[] | bigint): RawRole {
        const role = this.addRole({
            name: this.botUser.username,
            permissions,
            managed: true,
            botId: this.botUser.id,
        });
        this.addMember(this.botUser.id, [role.id]);
        return role;
    }

    // ── Client connection ─────────────────────────────────────

    /** The fake server's current time. Scenarios can move it forward with `advanceTime`. */
    now(): number {
        return Date.now() + this.timeOffsetMs;
    }

    /**
     * Moves only the server's clock forward (for interaction token expiry, the audit log merge window, etc.).
     * The bot's timers are unaffected.
     */
    advanceTime(ms: number): void {
        this.timeOffsetMs += ms;
    }

    attach(client: Client): void {
        this.client = client;
        this.viewableByBot = this.computeViewableByBot();
        const rest = client.rest as unknown as {
            options: { makeRequest: (url: string, init: RequestInit) => Promise<Response> };
            setToken(token: string): unknown;
        };
        rest.options.makeRequest = (url, init) => this.handleRest(url, init);
        rest.setToken('fake-token');
        client.token = 'fake-token';
        PacketHandlers.READY(
            client,
            {
                t: 'READY',
                d: {
                    v: 10,
                    user: this.botUser,
                    guilds: [this.rawGuild()],
                    session_id: 'fake-session',
                    resume_gateway_url: 'wss://fake',
                    application: { id: this.botUser.id, flags: 0 },
                },
            },
            this.shard,
        );
        const mutable = client as unknown as { readyTimestamp: number | null };
        mutable.readyTimestamp = Date.now();
        (client.ws as unknown as { status: number }).status = 0;
        (client.ws as unknown as { shards: Map<number, FakeShard> }).shards.set(0, this.shard);
    }

    /** Handles what the bot sends over the gateway. Only Request Guild Members (opcode 8) is simulated for now. */
    private handleGatewaySend(payload: { op: number; d: Record<string, unknown> }): void {
        this.gatewayRequests.push(payload);
        if (payload.op !== 8 || payload.d.guild_id !== this.guildId) return;
        const nonce = payload.d.nonce;
        if (this.memberChunkMode === 'silent') return;
        if (this.memberChunkMode === 'rate-limited-once') {
            this.memberChunkMode = 'ok';
            setImmediate(() => {
                this.client?.emit('raw', {
                    t: 'RATE_LIMITED',
                    d: {
                        opcode: 8,
                        retry_after: this.memberChunkRetryAfterSeconds,
                        meta: { guild_id: this.guildId, nonce },
                    },
                });
            });
            return;
        }
        if (this.memberChunkMode === 'rate-limited') {
            setImmediate(() => {
                this.client?.emit('raw', {
                    t: 'RATE_LIMITED',
                    d: {
                        opcode: 8,
                        retry_after: this.memberChunkRetryAfterSeconds,
                        meta: { guild_id: this.guildId, nonce },
                    },
                });
            });
            return;
        }
        const wanted = Array.isArray(payload.d.user_ids)
            ? new Set(payload.d.user_ids as string[])
            : null;
        const members = [...this.members.values()].filter((m) => !wanted || wanted.has(m.user.id));
        this.dispatch('GUILD_MEMBERS_CHUNK', {
            guild_id: this.guildId,
            members: members.map((member) => ({ ...member })),
            chunk_index: 0,
            chunk_count: 1,
            not_found: [],
            nonce,
        });
    }

    /** Stops sending events to a client that has shut down (just as if its connection had dropped). */
    detach(client: Client): void {
        if (this.client === client) this.client = null;
    }

    get guild() {
        const guild = this.client?.guilds.cache.get(this.guildId);
        if (!guild) throw new Error('fake guild is not attached');
        return guild;
    }

    // ── Human actions (done in the Discord app) ───────────────

    actAs(userId: string) {
        return {
            deleteChannel: (channelId: string, reason?: string) =>
                this.deleteChannel(userId, channelId, reason ?? null),
            createChannel: (params: {
                name: string;
                type?: ChannelType;
                parentId?: string | null;
                permission_overwrites?: RawOverwrite[];
            }) => this.createChannel(userId, params, null),
            deleteRole: (roleId: string) => this.deleteRole(userId, roleId, null),
            createRole: (params: { name: string; permissions?: readonly bigint[] | bigint }) =>
                this.createRole(userId, params, null),
            setRolePermissions: (roleId: string, permissions: readonly bigint[] | bigint) =>
                this.editRole(
                    userId,
                    roleId,
                    { permissions: toBits(permissions).toString() },
                    null,
                ),
            addMemberRole: (targetId: string, roleId: string) =>
                this.changeMemberRoles(userId, targetId, [roleId], [], null),
            createWebhook: (channelId: string, name: string) =>
                this.createWebhook(userId, channelId, name),
            addBot: (botUserId: string, permissions: readonly bigint[] | bigint = []) =>
                this.addBotMember(userId, botUserId, permissions),
            ban: (targetId: string) => this.banMember(userId, targetId, null),
            kick: (targetId: string) => this.kickMember(userId, targetId, null),
            /** Runs a slash command. */
            slash: (name: string, channelId: string, options: unknown[] = []) => {
                const resolved = this.resolvedFor(userId, channelId, options);
                return this.dispatchInteraction(userId, channelId, 2, {
                    id: snowflakeAt(),
                    name,
                    type: 1,
                    options,
                    ...(resolved ? { resolved } : {}),
                });
            },
            /** Clicks a button or select menu on a message (an interaction response or a channel message). */
            click: (messageId: string, customId: string, values?: string[]) =>
                this.clickComponent(userId, messageId, customId, values),
            /**
             * Fills in and submits the most recently shown modal. Values map custom_id → text, the list of
             * selected values, a radio option, a color number, or true/false for a checkbox.
             */
            submitModal: (from: InteractionRecord, fields: Record<string, ModalFieldValue>) =>
                this.submitModal(userId, from, fields),
        };
    }

    // ── Inspection ────────────────────────────────────────────

    channelByName(name: string): RawChannel | undefined {
        return [...this.channels.values()].find((channel) => channel.name === name);
    }

    roleByName(name: string): RawRole | undefined {
        return [...this.roles.values()].find((role) => role.name === name);
    }

    messagesIn(channelId: string): SentMessage[] {
        return this.messages.filter((message) => message.channelId === channelId);
    }

    botCalls(): RestCall[] {
        return this.restCalls;
    }

    /**
     * Waits until all gateway event handling and bot REST requests have finished and things stay quiet for
     * `quietMs`.
     */
    async settle(
        drain: () => Promise<void> = () => new Promise((resolve) => setImmediate(resolve)),
        quietMs = 400,
        timeoutMs = 60_000,
    ): Promise<void> {
        const startedAt = Date.now();
        for (;;) {
            await drain();
            const quietFor = Date.now() - this.lastRestActivity;
            if (this.inFlightRest === 0 && this.pendingDispatches === 0 && quietFor >= quietMs) {
                await drain();
                if (this.inFlightRest === 0 && this.pendingDispatches === 0) return;
            }
            if (Date.now() - startedAt > timeoutMs) {
                throw new Error(`fake guild did not settle within ${timeoutMs}ms`);
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
    }

    // ── Interactions (commands, buttons, modals) ──────────────

    private rawInteractionMember(userId: string): Record<string, unknown> {
        const member = this.members.get(userId);
        if (!member) throw Missing.member();
        return { ...member, permissions: this.basePermissions(userId).toString() };
    }

    /**
     * The `resolved` data Discord attaches to a slash command for its user, role, channel and mentionable
     * options (Interaction Object › Resolved Data Structure): full users and roles, partial members without
     * `user`, `deaf` and `mute` but with their `permissions` in the channel, and partial channels with the
     * invoking user's `permissions` there. Channels are never obfuscated here.
     */
    private resolvedFor(
        userId: string,
        channelId: string,
        options: unknown[],
    ): Record<string, Record<string, unknown>> | undefined {
        const users: Record<string, unknown> = {};
        const members: Record<string, unknown> = {};
        const roles: Record<string, unknown> = {};
        const channels: Record<string, unknown> = {};
        const addUser = (id: string): boolean => {
            const user = this.users.get(id);
            if (!user) return false;
            users[id] = user;
            const member = this.members.get(id);
            if (member) {
                const { user: _user, deaf: _deaf, mute: _mute, ...partial } = member;
                members[id] = {
                    ...partial,
                    permissions: this.channelPermissions(id, channelId).toString(),
                };
            }
            return true;
        };
        const addRole = (id: string): boolean => {
            const role = this.roles.get(id);
            if (!role) return false;
            roles[id] = role;
            return true;
        };
        const visit = (list: unknown[]): void => {
            for (const raw of list) {
                const option = raw as { type?: number; value?: unknown; options?: unknown[] };
                if (Array.isArray(option.options)) visit(option.options);
                if (typeof option.value !== 'string') continue;
                const id = option.value;
                if (option.type === 6) addUser(id);
                else if (option.type === 8) addRole(id);
                else if (option.type === 9) {
                    if (!addUser(id)) addRole(id);
                } else if (option.type === 7) {
                    const channel = this.channels.get(id);
                    if (!channel) continue;
                    channels[id] = {
                        id,
                        name: channel.name,
                        type: channel.type,
                        permissions: this.channelPermissions(userId, id).toString(),
                    };
                }
            }
        };
        visit(options);
        const resolved: Record<string, Record<string, unknown>> = {};
        if (Object.keys(users).length) resolved.users = users;
        if (Object.keys(members).length) resolved.members = members;
        if (Object.keys(roles).length) resolved.roles = roles;
        if (Object.keys(channels).length) resolved.channels = channels;
        return Object.keys(resolved).length ? resolved : undefined;
    }

    private dispatchInteraction(
        userId: string,
        channelId: string,
        type: number,
        data: Record<string, unknown>,
        extra: { message?: Record<string, unknown>; sourceMessageId?: string | null } = {},
    ): InteractionRecord {
        const channel = this.channels.get(channelId);
        if (!channel) throw Missing.channel();
        const record: InteractionRecord = {
            id: snowflakeAt(),
            token: `fake-interaction-token-${snowflakeAt()}`,
            userId,
            channelId,
            type,
            callbacks: [],
            messageId: null,
            sourceMessageId: extra.sourceMessageId ?? null,
            modal: null,
            followupIds: [],
        };
        this.interactions.set(record.token, record);
        const label =
            type === 2
                ? `/${String(data.name)}`
                : `${type === 5 ? 'modal' : 'component'} ${String(data.custom_id)}`;
        this.interactionLedger.open(record.token, label);
        this.dispatchFor(record.token, 'INTERACTION_CREATE', {
            id: record.id,
            application_id: this.botUser.id,
            type,
            data,
            guild_id: this.guildId,
            guild: { id: this.guildId, locale: this.preferredLocale, features: [] },
            channel: { ...channel },
            channel_id: channelId,
            member: this.rawInteractionMember(userId),
            token: record.token,
            version: 1,
            app_permissions: this.channelPermissions(this.botUser.id, channelId).toString(),
            locale: this.userLocale.get(userId) ?? this.preferredLocale,
            guild_locale: this.preferredLocale,
            entitlements: [],
            authorizing_integration_owners: { '0': this.guildId },
            context: 0,
            attachment_size_limit: DEFAULT_UPLOAD_LIMIT_BYTES,
            ...(extra.message ? { message: extra.message } : {}),
        });
        return record;
    }

    /** Each user's Discord client locale. Users without one fall back to the guild locale. */
    readonly userLocale = new Map<string, string>();

    /** Finds a component by custom_id in a message (interaction response messages included). */
    findComponent(messageId: string, customId: string): Record<string, unknown> | null {
        const body = this.views.get(messageId) ?? this.messageBody(messageId);
        return findByCustomId(body?.components, customId);
    }

    private messageBody(messageId: string): Record<string, unknown> | null {
        const message = this.messages.find((m) => m.id === messageId);
        return message ? this.currentBody(message) : null;
    }

    private clickComponent(
        userId: string,
        messageId: string,
        customId: string,
        values?: string[],
    ): InteractionRecord {
        const component = this.findComponent(messageId, customId);
        if (!component) throw new Error(`fake discord: no component ${customId} on ${messageId}`);
        if (component.disabled) throw new Error(`fake discord: ${customId} is disabled`);
        const body = this.views.get(messageId) ?? this.messageBody(messageId) ?? {};
        const channelId =
            this.messages.find((m) => m.id === messageId)?.channelId ??
            this.viewChannels.get(messageId) ??
            null;
        if (!channelId) throw new Error(`fake discord: unknown message channel ${messageId}`);
        const message = this.rawMessage(messageId, channelId, body) as Record<string, unknown>;
        const componentType = Number(component.type);
        const data: Record<string, unknown> = {
            // Discord assigns an id to components sent without one, so read it from the message it returns.
            id: findByCustomId(message.components, customId)?.id,
            custom_id: customId,
            component_type: componentType,
        };
        if (SELECT_TYPES.has(componentType)) data.values = values ?? [];
        if (componentType === ComponentType.ChannelSelect && values?.length) {
            data.resolved = {
                channels: Object.fromEntries(
                    values.map((id) => [id, { ...this.channels.get(id), permissions: '0' }]),
                ),
            };
        }
        return this.dispatchInteraction(userId, channelId, 3, data, {
            message,
            sourceMessageId: messageId,
        });
    }

    private readonly viewChannels = new Map<string, string>();

    private submitModal(
        userId: string,
        from: InteractionRecord,
        fields: Record<string, ModalFieldValue>,
    ): InteractionRecord {
        const modal = from.modal;
        if (!modal) throw new Error('fake discord: no modal was shown');
        const resolvedChannels: Record<string, unknown> = {};
        const components = ((modal.components as Array<Record<string, unknown>>) ?? []).map(
            (label) => {
                const child = label.component as Record<string, unknown>;
                const customId = String(child.custom_id);
                const answer = submittedValue(child, fields[customId]);
                const submitted: Record<string, unknown> = {
                    type: child.type,
                    id: child.id ?? 0,
                    custom_id: customId,
                    ...answer,
                };
                if (Number(child.type) === ComponentType.ChannelSelect && 'values' in answer) {
                    for (const id of answer.values)
                        resolvedChannels[id] = { ...this.channels.get(id), permissions: '0' };
                }
                return { type: label.type, id: label.id ?? 0, component: submitted };
            },
        );
        const channelId = this.viewChannels.get(from.sourceMessageId ?? '') ?? null;
        const sourceChannel =
            channelId ??
            this.messages.find((m) => m.id === from.sourceMessageId)?.channelId ??
            from.channelId;
        if (!sourceChannel) throw new Error('fake discord: no channel for modal submit');
        const sourceBody = from.sourceMessageId
            ? (this.views.get(from.sourceMessageId) ?? this.messageBody(from.sourceMessageId))
            : null;
        return this.dispatchInteraction(
            userId,
            sourceChannel,
            5,
            {
                custom_id: modal.custom_id,
                components,
                ...(Object.keys(resolvedChannels).length
                    ? { resolved: { channels: resolvedChannels } }
                    : {}),
            },
            from.sourceMessageId && sourceBody
                ? {
                      message: this.rawMessage(
                          from.sourceMessageId,
                          sourceChannel,
                          sourceBody,
                      ) as Record<string, unknown>,
                      sourceMessageId: from.sourceMessageId,
                  }
                : {},
        );
    }

    private interactionCallback(
        token: string,
        body: { type?: number; data?: Record<string, unknown> },
        withResponse: boolean,
    ): unknown {
        const record = this.interactions.get(token);
        const acknowledged = record ? this.interactionLedger.acknowledge(token) : 'unknown';
        // An initial response after 3 seconds is rejected as an unknown interaction: the token is already invalid.
        if (!record || acknowledged === 'unknown' || acknowledged === 'late') {
            throw new FakeDiscordError(404, 10062, 'Unknown interaction');
        }
        if (acknowledged === 'duplicate' || record.callbacks.length) {
            throw new FakeDiscordError(400, 40060, 'Interaction has already been acknowledged.');
        }
        const type = Number(body.type);
        record.callbacks.push({ type, data: body.data });
        const channelId = this.viewChannelOf(record);
        if (type === 4 || type === 5) {
            const id = snowflakeAt();
            record.messageId = id;
            this.views.set(
                id,
                type === 4
                    ? { ...(body.data ?? {}) }
                    : { components: [], flags: body.data?.flags ?? 0 },
            );
            if (channelId) this.viewChannels.set(id, channelId);
        } else if (type === 6 || type === 7) {
            record.messageId = record.sourceMessageId;
            if (type === 7 && record.sourceMessageId)
                this.updateView(record.sourceMessageId, body.data ?? {});
        } else if (type === 9) {
            record.modal = body.data ?? null;
        }
        if (!withResponse) return undefined;
        return {
            interaction: {
                id: record.id,
                type: record.type,
                response_message_id: record.messageId,
                response_message_loading: type === 5,
                response_message_ephemeral: false,
            },
            resource: record.messageId
                ? {
                      type,
                      message: this.rawMessage(
                          record.messageId,
                          channelId ?? record.channelId,
                          this.views.get(record.messageId) ?? {},
                      ),
                  }
                : { type },
        };
    }

    private viewChannelOf(record: InteractionRecord): string | null {
        if (record.sourceMessageId) {
            const fromSource =
                this.viewChannels.get(record.sourceMessageId) ??
                this.messages.find((m) => m.id === record.sourceMessageId)?.channelId;
            if (fromSource) return fromSource;
        }
        return record.channelId;
    }

    private updateView(messageId: string, body: Record<string, unknown>): void {
        const message = this.messages.find((m) => m.id === messageId);
        if (message) {
            message.edits.push({ body, at: Date.now() });
            return;
        }
        this.views.set(messageId, applyEdit(this.views.get(messageId) ?? {}, body));
    }

    /** What the interaction currently shows (the latest state of its response message). */
    viewOf(record: InteractionRecord): Record<string, unknown> | null {
        if (!record.messageId) return null;
        return this.views.get(record.messageId) ?? this.messageBody(record.messageId);
    }

    // ── Permission computation ────────────────────────────────

    basePermissions(userId: string): bigint {
        if (userId === this.ownerId) return ALL_PERMISSIONS;
        const member = this.members.get(userId);
        if (!member) return 0n;
        let perms = BigInt(this.roles.get(this.guildId)?.permissions ?? '0');
        for (const roleId of member.roles)
            perms |= BigInt(this.roles.get(roleId)?.permissions ?? '0');
        if (perms & PermissionFlagsBits.Administrator) return ALL_PERMISSIONS;
        // A timed-out member keeps only View Channel and Read Message History. The owner and admins are exempt.
        return this.isTimedOut(userId) ? perms & TIMED_OUT_PERMISSIONS : perms;
    }

    isTimedOut(userId: string): boolean {
        const until = this.members.get(userId)?.communication_disabled_until;
        return typeof until === 'string' && Date.parse(until) > this.now();
    }

    channelPermissions(userId: string, channelId: string): bigint {
        const base = this.basePermissions(userId);
        if (base === ALL_PERMISSIONS) return ALL_PERMISSIONS;
        const channel = this.channels.get(channelId);
        const member = this.members.get(userId);
        if (!channel || !member) return base;
        let perms = base;
        const everyone = channel.permission_overwrites.find((o) => o.id === this.guildId);
        if (everyone) perms = (perms & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
        let allow = 0n;
        let deny = 0n;
        for (const overwrite of channel.permission_overwrites) {
            if (overwrite.type === 0 && member.roles.includes(overwrite.id)) {
                allow |= BigInt(overwrite.allow);
                deny |= BigInt(overwrite.deny);
            }
        }
        perms = (perms & ~deny) | allow;
        const own = channel.permission_overwrites.find((o) => o.type === 1 && o.id === userId);
        if (own) perms = (perms & ~BigInt(own.deny)) | BigInt(own.allow);
        return this.isTimedOut(userId) ? perms & TIMED_OUT_PERMISSIONS : perms;
    }

    highestRolePosition(userId: string): number {
        const member = this.members.get(userId);
        if (!member) return 0;
        return Math.max(0, ...member.roles.map((id) => this.roles.get(id)?.position ?? 0));
    }

    private requirePermission(userId: string, perm: bigint, channelId?: string): void {
        const perms = channelId
            ? this.channelPermissions(userId, channelId)
            : this.basePermissions(userId);
        // Without View Channel, every other permission in that channel counts as missing (Missing Access).
        if (
            channelId &&
            this.channels.has(channelId) &&
            !(perms & PermissionFlagsBits.ViewChannel)
        ) {
            throw missingAccess();
        }
        if ((perms & perm) !== perm) throw missingPermissions();
    }

    private requireAbove(actorId: string, targetUserId: string): void {
        if (actorId === this.ownerId) return;
        if (targetUserId === this.ownerId) throw missingPermissions();
        if (this.highestRolePosition(actorId) <= this.highestRolePosition(targetUserId)) {
            throw missingPermissions();
        }
    }

    private requireRoleBelow(actorId: string, role: RawRole): void {
        if (actorId === this.ownerId) return;
        if (role.position >= this.highestRolePosition(actorId)) throw missingPermissions();
    }

    // ── State changes (shared by humans and the bot) ──────────

    private deleteChannel(actorId: string, channelId: string, reason: string | null): RawChannel {
        const channel = this.channels.get(channelId);
        if (!channel) throw Missing.channel();
        this.requirePermission(actorId, PermissionFlagsBits.ManageChannels, channelId);
        const wasViewable = this.botCanView(channelId);
        this.channels.delete(channelId);
        if (channel.type === ChannelType.GuildCategory) {
            // When a category is deleted, Discord moves its child channels out of it.
            for (const child of this.channels.values()) {
                if (child.parent_id === channelId) {
                    child.parent_id = null;
                    this.dispatchChannel('CHANNEL_UPDATE', child);
                }
            }
        }
        if (this.systemChannelId === channelId) this.systemChannelId = null;
        this.audit(actorId, AuditLogEvent.ChannelDelete, channelId, reason, [
            { key: 'name', old_value: channel.name },
            { key: 'type', old_value: channel.type },
        ]);
        this.dispatchChannel('CHANNEL_DELETE', channel, wasViewable);
        this.syncChannelVisibility();
        return channel;
    }

    private createChannel(
        actorId: string,
        params: {
            name: string;
            type?: ChannelType;
            parentId?: string | null;
            parent_id?: string | null;
            permission_overwrites?: RawOverwrite[];
            topic?: string | null;
            position?: number;
            nsfw?: boolean;
            rate_limit_per_user?: number;
            bitrate?: number;
            user_limit?: number;
        },
        reason: string | null,
    ): RawChannel {
        this.requirePermission(actorId, PermissionFlagsBits.ManageChannels);
        const parentId = params.parentId ?? params.parent_id ?? null;
        if (parentId && !this.channels.has(parentId)) {
            throw new FakeDiscordError(400, 50035, 'Invalid Form Body: parent_id');
        }
        this.requireOverwritesWithinReach(actorId, params.permission_overwrites ?? [], {
            parentId,
            creating: true,
        });
        const channel = this.rawChannel(snowflakeAt(), {
            name: params.name,
            type: params.type,
            parentId,
            overwrites: params.permission_overwrites,
            topic: params.topic ?? null,
            rateLimitPerUser: params.rate_limit_per_user,
            nsfw: params.nsfw,
        });
        if (typeof params.position === 'number') channel.position = params.position;
        if (typeof params.bitrate === 'number') channel.bitrate = params.bitrate;
        if (typeof params.user_limit === 'number') channel.user_limit = params.user_limit;
        this.channels.set(channel.id, channel);
        this.audit(actorId, AuditLogEvent.ChannelCreate, channel.id, reason, [
            { key: 'name', new_value: channel.name },
            { key: 'type', new_value: channel.type },
        ]);
        this.dispatchChannel('CHANNEL_CREATE', channel);
        this.syncChannelVisibility(channel.id);
        return channel;
    }

    private editChannel(
        actorId: string,
        channelId: string,
        patch: Record<string, unknown>,
        reason: string | null,
    ): RawChannel {
        const channel = this.channels.get(channelId);
        if (!channel) throw Missing.channel();
        this.requirePermission(actorId, PermissionFlagsBits.ManageChannels, channelId);
        if (Array.isArray(patch.permission_overwrites)) {
            // Changing overwrites requires Manage Roles, and the actor can only allow or deny permissions they hold.
            const next = (patch.permission_overwrites as RawOverwrite[]).map((o) => ({
                id: o.id,
                type: o.type,
                allow: String(o.allow ?? '0'),
                deny: String(o.deny ?? '0'),
            }));
            const touched = this.changedOverwriteBits(channel.permission_overwrites, next);
            if (touched.some((bits) => bits !== 0n)) {
                this.requirePermission(actorId, PermissionFlagsBits.ManageRoles, channelId);
                this.requireOverwriteBitsWithinReach(actorId, touched, {
                    channelId,
                    parentId: channel.parent_id,
                });
            }
        }
        const changes: RawAuditEntry['changes'] = [];
        for (const key of [
            'name',
            'topic',
            'position',
            'parent_id',
            'nsfw',
            'rate_limit_per_user',
        ] as const) {
            if (key in patch) {
                changes.push({ key, old_value: channel[key], new_value: patch[key] });
                (channel as unknown as Record<string, unknown>)[key] = patch[key];
            }
        }
        if (Array.isArray(patch.permission_overwrites)) {
            channel.permission_overwrites = (patch.permission_overwrites as RawOverwrite[]).map(
                (o) => ({
                    id: o.id,
                    type: o.type,
                    allow: String(o.allow ?? '0'),
                    deny: String(o.deny ?? '0'),
                }),
            );
        }
        this.audit(actorId, AuditLogEvent.ChannelUpdate, channelId, reason, changes);
        this.dispatchChannel('CHANNEL_UPDATE', channel);
        this.syncChannelVisibility(channelId);
        return channel;
    }

    /**
     * Changes channel positions and categories in bulk (`PATCH /guilds/{id}/channels`). The audit log gets a
     * single CHANNEL_POSITION_UPDATE (16) entry rather than one per channel, and follow-up changes merge into it.
     */
    private setChannelPositions(actorId: string, items: Array<Record<string, unknown>>): void {
        this.requirePermission(actorId, PermissionFlagsBits.ManageChannels);
        const moved: RawChannel[] = [];
        for (const item of items) {
            const channel = this.channels.get(String(item.id));
            if (!channel) throw Missing.channel();
            let changed = false;
            if (typeof item.position === 'number' && channel.position !== item.position) {
                channel.position = item.position;
                changed = true;
            }
            if ('parent_id' in item) {
                const parentId = (item.parent_id as string | null | undefined) ?? null;
                if (parentId && !this.channels.has(parentId)) {
                    throw new FakeDiscordError(400, 50035, 'Invalid Form Body: parent_id');
                }
                if (channel.parent_id !== parentId) {
                    channel.parent_id = parentId;
                    changed = true;
                }
            }
            if (item.lock_permissions === true && channel.parent_id) {
                const parent = this.channels.get(channel.parent_id);
                if (parent) {
                    channel.permission_overwrites = parent.permission_overwrites.map((o) => ({
                        ...o,
                    }));
                    changed = true;
                }
            }
            if (changed) moved.push(channel);
        }
        for (const channel of moved) this.dispatchChannel('CHANNEL_UPDATE', channel);
        if (moved.length) {
            this.audit(actorId, 16 as AuditLogEvent, null, null, [], {
                count: String(moved.length),
            });
        }
        this.syncChannelVisibility();
    }

    /**
     * Checks that the actor may put these permissions in channel overwrites (rule `channels.overwrite-reach`).
     * The actor can only allow or deny permissions they hold at the guild level (or in the parent category).
     * Admins and the guild owner are unrestricted, and so is an actor with a `MANAGE_ROLES` allow overwrite on
     * an existing channel. Only admins can put `MANAGE_ROLES` in overwrites when creating a channel.
     */
    private requireOverwritesWithinReach(
        actorId: string,
        overwrites: ReadonlyArray<{ allow?: string | number; deny?: string | number }>,
        where: { channelId?: string; parentId?: string | null; creating?: boolean },
    ): void {
        this.requireOverwriteBitsWithinReach(
            actorId,
            overwrites.map(
                (overwrite) => BigInt(overwrite.allow ?? 0) | BigInt(overwrite.deny ?? 0),
            ),
            where,
        );
    }

    private requireOverwriteBitsWithinReach(
        actorId: string,
        touchedBits: readonly bigint[],
        where: { channelId?: string; parentId?: string | null; creating?: boolean },
    ): void {
        if (!touchedBits.some((bits) => bits !== 0n)) return;
        const base = this.basePermissions(actorId);
        if (base === ALL_PERMISSIONS) return;
        if (where.channelId && this.hasManageRolesOverwrite(actorId, where.channelId)) return;
        let reach = base;
        if (where.parentId) reach |= this.channelPermissions(actorId, where.parentId);
        for (const touched of touchedBits) {
            if ((touched & reach) !== touched) throw missingPermissions();
            if (where.creating && touched & PermissionFlagsBits.ManageRoles) {
                throw missingPermissions();
            }
        }
    }

    /**
     * The permission bits that actually change when an overwrite list is replaced, per overwrite target.
     * Values left unchanged are not checked.
     */
    private changedOverwriteBits(
        before: readonly RawOverwrite[],
        after: readonly RawOverwrite[],
    ): bigint[] {
        const ids = new Set([...before, ...after].map((overwrite) => overwrite.id));
        return [...ids].map((id) => {
            const old = before.find((overwrite) => overwrite.id === id);
            const next = after.find((overwrite) => overwrite.id === id);
            return (
                (BigInt(old?.allow ?? 0) ^ BigInt(next?.allow ?? 0)) |
                (BigInt(old?.deny ?? 0) ^ BigInt(next?.deny ?? 0))
            );
        });
    }

    private hasManageRolesOverwrite(userId: string, channelId: string): boolean {
        const channel = this.channels.get(channelId);
        const member = this.members.get(userId);
        if (!channel || !member) return false;
        return channel.permission_overwrites.some(
            (overwrite) =>
                Boolean(BigInt(overwrite.allow) & PermissionFlagsBits.ManageRoles) &&
                ((overwrite.type === 1 && overwrite.id === userId) ||
                    (overwrite.type === 0 &&
                        (overwrite.id === this.guildId || member.roles.includes(overwrite.id)))),
        );
    }

    private setChannelOverwrite(
        actorId: string,
        channelId: string,
        overwrite: RawOverwrite | null,
        overwriteId: string,
        reason: string | null,
    ): void {
        const channel = this.channels.get(channelId);
        if (!channel) throw Missing.channel();
        this.requirePermission(actorId, PermissionFlagsBits.ManageRoles, channelId);
        const nextOverwrites = channel.permission_overwrites.filter((o) => o.id !== overwriteId);
        if (overwrite) nextOverwrites.push(overwrite);
        this.requireOverwriteBitsWithinReach(
            actorId,
            this.changedOverwriteBits(channel.permission_overwrites, nextOverwrites),
            { channelId, parentId: channel.parent_id },
        );
        channel.permission_overwrites = nextOverwrites;
        const previous = this.channels.get(channelId);
        const kind = overwrite?.type ?? 0;
        this.audit(
            actorId,
            overwrite ? AuditLogEvent.ChannelOverwriteUpdate : AuditLogEvent.ChannelOverwriteDelete,
            channelId,
            reason,
            [],
            { id: overwriteId, type: String(kind) },
        );
        void previous;
        this.dispatchChannel('CHANNEL_UPDATE', channel);
        this.syncChannelVisibility(channelId);
    }

    private createRole(
        actorId: string,
        params: {
            name?: string;
            permissions?: readonly bigint[] | bigint | string;
            color?: number;
            hoist?: boolean;
            mentionable?: boolean;
        },
        reason: string | null,
    ): RawRole {
        this.requirePermission(actorId, PermissionFlagsBits.ManageRoles);
        const permissions =
            typeof params.permissions === 'string'
                ? BigInt(params.permissions)
                : toBits(params.permissions ?? []);
        // Discord does not let you create a role with permissions you do not have yourself (admins excepted).
        const actorPerms = this.basePermissions(actorId);
        if ((permissions & actorPerms) !== permissions) throw missingPermissions();
        for (const role of this.roles.values()) {
            if (role.id !== this.guildId) role.position += 1;
        }
        const colors = (params as { colors?: { primary_color?: number | null } }).colors;
        const role = this.rawRole(snowflakeAt(), params.name ?? 'new role', 1, permissions, {
            ...params,
            color: colors?.primary_color ?? params.color,
        });
        this.roles.set(role.id, role);
        this.audit(actorId, AuditLogEvent.RoleCreate, role.id, reason, [
            { key: 'name', new_value: role.name },
            { key: 'permissions', new_value: role.permissions },
        ]);
        this.dispatch('GUILD_ROLE_CREATE', { guild_id: this.guildId, role: { ...role } });
        this.dispatchShiftedRoles(role.id);
        return role;
    }

    private editRole(
        actorId: string,
        roleId: string,
        patch: Record<string, unknown>,
        reason: string | null,
    ): RawRole {
        const role = this.roles.get(roleId);
        if (!role) throw Missing.role();
        this.requirePermission(actorId, PermissionFlagsBits.ManageRoles);
        this.requireRoleBelow(actorId, role);
        const changes: RawAuditEntry['changes'] = [];
        if (typeof patch.permissions === 'string' || typeof patch.permissions === 'number') {
            const next = BigInt(patch.permissions);
            const actorPerms = this.basePermissions(actorId);
            const added = next & ~BigInt(role.permissions);
            if ((added & actorPerms) !== added) throw missingPermissions();
            changes.push({
                key: 'permissions',
                old_value: role.permissions,
                new_value: next.toString(),
            });
            role.permissions = next.toString();
        }
        const colors = patch.colors as { primary_color?: number | null } | undefined;
        if (colors && typeof colors.primary_color === 'number')
            patch = { ...patch, color: colors.primary_color };
        for (const key of ['name', 'color', 'hoist', 'mentionable'] as const) {
            if (key in patch) {
                changes.push({ key, old_value: role[key], new_value: patch[key] });
                (role as unknown as Record<string, unknown>)[key] = patch[key];
            }
        }
        role.colors = { primary_color: role.color, secondary_color: null, tertiary_color: null };
        this.audit(actorId, AuditLogEvent.RoleUpdate, roleId, reason, changes);
        this.dispatch('GUILD_ROLE_UPDATE', { guild_id: this.guildId, role: { ...role } });
        this.syncChannelVisibility();
        return role;
    }

    private setRolePositions(
        actorId: string,
        positions: Array<{ id: string; position: number }>,
    ): RawRole[] {
        this.requirePermission(actorId, PermissionFlagsBits.ManageRoles);
        const ceiling = actorId === this.ownerId ? Infinity : this.highestRolePosition(actorId);
        for (const { id } of positions) if (!this.roles.has(id)) throw Missing.role();
        const order = (list: RawRole[]) =>
            list
                .filter((role) => role.id !== this.guildId)
                .sort((a, b) => a.position - b.position)
                .map((role) => role.id);
        const before = order([...this.roles.values()]);
        const protectedBefore = before.filter((id) => this.roles.get(id)!.position >= ceiling);
        const next = new Map(positions.map(({ id, position }) => [id, position]));
        const draft = [...this.roles.values()].map((role) => ({
            ...role,
            position: next.get(role.id) ?? role.position,
        }));
        // If two roles land on the same position, the one that was higher before stays on top
        // (Discord sorts ties by ID).
        const after = draft
            .filter((role) => role.id !== this.guildId)
            .sort(
                (a, b) =>
                    a.position - b.position ||
                    this.roles.get(a.id)!.position - this.roles.get(b.id)!.position,
            )
            .map((role) => role.id);
        // Reject reordering roles above the actor's highest role, or moving another role up among them.
        const lowestProtected = after.findIndex((id) => protectedBefore.includes(id));
        const protectedAfter = lowestProtected === -1 ? [] : after.slice(lowestProtected);
        if (protectedBefore.join() !== protectedAfter.join()) throw missingPermissions();
        const touched = new Set<string>();
        after.forEach((id, index) => {
            const role = this.roles.get(id)!;
            if (role.position !== index + 1) {
                role.position = index + 1;
                touched.add(id);
            }
        });
        for (const id of touched) {
            const role = this.roles.get(id);
            if (role)
                this.dispatch('GUILD_ROLE_UPDATE', { guild_id: this.guildId, role: { ...role } });
        }
        void before;
        if (touched.size) {
            // A role reorder is logged as a single ROLE_POSITION_UPDATE (33) entry; follow-up changes merge into it.
            this.audit(actorId, 33 as AuditLogEvent, null, null, [], {
                count: String(touched.size),
            });
        }
        return [...this.roles.values()];
    }

    private deleteRole(actorId: string, roleId: string, reason: string | null): void {
        const role = this.roles.get(roleId);
        if (!role || roleId === this.guildId) throw Missing.role();
        this.requirePermission(actorId, PermissionFlagsBits.ManageRoles);
        this.requireRoleBelow(actorId, role);
        if (role.managed) throw new FakeDiscordError(400, 50028, 'Invalid Role');
        this.roles.delete(roleId);
        for (const member of this.members.values()) {
            member.roles = member.roles.filter((id) => id !== roleId);
        }
        for (const channel of this.channels.values()) {
            channel.permission_overwrites = channel.permission_overwrites.filter(
                (o) => o.id !== roleId,
            );
        }
        for (const other of this.roles.values()) {
            if (other.position > role.position) other.position -= 1;
        }
        this.audit(actorId, AuditLogEvent.RoleDelete, roleId, reason, [
            { key: 'name', old_value: role.name },
            { key: 'permissions', old_value: role.permissions },
        ]);
        this.dispatch('GUILD_ROLE_DELETE', { guild_id: this.guildId, role_id: roleId });
        this.dispatchShiftedRoles(null);
        this.syncChannelVisibility();
    }

    private changeMemberRoles(
        actorId: string,
        targetId: string,
        add: string[],
        remove: string[],
        reason: string | null,
    ): RawMember {
        const member = this.members.get(targetId);
        if (!member) throw Missing.member();
        this.requirePermission(actorId, PermissionFlagsBits.ManageRoles);
        for (const roleId of [...add, ...remove]) {
            const role = this.roles.get(roleId);
            if (!role) throw Missing.role();
            if (role.managed) throw missingPermissions();
            this.requireRoleBelow(actorId, role);
        }
        const before = new Set(member.roles);
        member.roles = [...new Set([...member.roles.filter((id) => !remove.includes(id)), ...add])];
        const added = member.roles.filter((id) => !before.has(id));
        const removed = [...before].filter((id) => !member.roles.includes(id));
        const changes: NonNullable<RawAuditEntry['changes']> = [];
        if (added.length) {
            changes.push({
                key: '$add',
                new_value: added.map((id) => ({ id, name: this.roles.get(id)?.name ?? id })),
            });
        }
        if (removed.length) {
            changes.push({
                key: '$remove',
                new_value: removed.map((id) => ({ id, name: this.roles.get(id)?.name ?? id })),
            });
        }
        if (changes.length) {
            this.audit(actorId, AuditLogEvent.MemberRoleUpdate, targetId, reason, changes);
            this.dispatch('GUILD_MEMBER_UPDATE', {
                guild_id: this.guildId,
                ...member,
                user: member.user,
            });
            if (targetId === this.botUser.id) this.syncChannelVisibility();
        }
        return member;
    }

    private banMember(actorId: string, targetId: string, reason: string | null): void {
        this.requirePermission(actorId, PermissionFlagsBits.BanMembers);
        const user = this.users.get(targetId);
        if (!user) throw Missing.user();
        if (this.members.has(targetId)) this.requireAbove(actorId, targetId);
        this.bans.set(targetId, { user, reason });
        const wasMember = this.members.delete(targetId);
        this.audit(actorId, AuditLogEvent.MemberBanAdd, targetId, reason);
        if (wasMember) this.dispatch('GUILD_MEMBER_REMOVE', { guild_id: this.guildId, user });
        this.dispatch('GUILD_BAN_ADD', { guild_id: this.guildId, user });
    }

    private kickMember(actorId: string, targetId: string, reason: string | null): void {
        this.requirePermission(actorId, PermissionFlagsBits.KickMembers);
        const member = this.members.get(targetId);
        if (!member) throw Missing.member();
        this.requireAbove(actorId, targetId);
        this.members.delete(targetId);
        this.audit(actorId, AuditLogEvent.MemberKick, targetId, reason);
        this.dispatch('GUILD_MEMBER_REMOVE', { guild_id: this.guildId, user: member.user });
    }

    private createWebhook(actorId: string, channelId: string, name: string): RawWebhook {
        if (!this.channels.has(channelId)) throw Missing.channel();
        this.requirePermission(actorId, PermissionFlagsBits.ManageWebhooks, channelId);
        const webhook: RawWebhook = {
            id: snowflakeAt(),
            type: 1,
            guild_id: this.guildId,
            channel_id: channelId,
            name,
            avatar: null,
            token: 'fake-webhook-token',
            application_id: null,
            user: this.requireUser(actorId),
        };
        this.webhooks.set(webhook.id, webhook);
        this.audit(actorId, AuditLogEvent.WebhookCreate, webhook.id, null, [
            { key: 'name', new_value: name },
            { key: 'channel_id', new_value: channelId },
        ]);
        this.dispatch('WEBHOOKS_UPDATE', { guild_id: this.guildId, channel_id: channelId });
        return webhook;
    }

    private deleteWebhook(actorId: string, webhookId: string, reason: string | null): void {
        const webhook = this.webhooks.get(webhookId);
        if (!webhook) throw Missing.webhook();
        this.requirePermission(actorId, PermissionFlagsBits.ManageWebhooks, webhook.channel_id);
        this.webhooks.delete(webhookId);
        this.audit(actorId, AuditLogEvent.WebhookDelete, webhookId, reason);
        this.dispatch('WEBHOOKS_UPDATE', {
            guild_id: this.guildId,
            channel_id: webhook.channel_id,
        });
    }

    private addBotMember(
        actorId: string,
        botUserId: string,
        permissions: readonly bigint[] | bigint,
    ): RawMember {
        this.requirePermission(actorId, PermissionFlagsBits.ManageGuild);
        const bot = this.requireUser(botUserId);
        const role = this.rawRole(snowflakeAt(), bot.username, 1, permissions, {
            managed: true,
            botId: bot.id,
        });
        for (const other of this.roles.values()) {
            if (other.id !== this.guildId) other.position += 1;
        }
        this.roles.set(role.id, role);
        this.dispatch('GUILD_ROLE_CREATE', { guild_id: this.guildId, role: { ...role } });
        const member = this.addMember(botUserId, [role.id]);
        this.audit(actorId, AuditLogEvent.BotAdd, botUserId, null);
        this.dispatch('GUILD_MEMBER_ADD', { guild_id: this.guildId, ...member });
        return member;
    }

    // ── Bot REST ──────────────────────────────────────────────

    private async handleRest(url: string, init: RequestInit): Promise<Response> {
        this.inFlightRest += 1;
        this.lastRestActivity = Date.now();
        const method = (init?.method ?? 'GET').toUpperCase();
        const parsed = new URL(url);
        const path = parsed.pathname.replace(/^\/api\/v\d+/, '');
        const rawReason = readHeader(init, 'X-Audit-Log-Reason');
        const reason = rawReason ? decodeURIComponent(rawReason) : null;
        let body: unknown = undefined;
        try {
            body = parseBody(init);
        } catch {
            body = {};
        }
        // Like a real network, answer on a later tick (or after the configured delay).
        const delayMs = this.restDelayMs(method, path);
        await new Promise((resolve) =>
            delayMs > 0 ? setTimeout(resolve, delayMs) : setImmediate(resolve),
        );
        // If this request was sent while handling an interaction, record whether it came before the initial response.
        const callbackToken = /^\/interactions\/[^/]+\/([^/]+)\/callback$/u.exec(path)?.[1] ?? null;
        const matched = this.contract.match(method, path);
        this.interactionLedger.noteRequest(
            `${method} ${matched?.template ?? path}`,
            callbackToken ? decodeURIComponent(callbackToken) : null,
        );
        try {
            if (reason !== null && [...reason].length > AUDIT_REASON_MAX_LENGTH) {
                throw new FakeDiscordError(
                    400,
                    50035,
                    `Invalid Form Body: X-Audit-Log-Reason must be ${AUDIT_REASON_MAX_LENGTH} or fewer in length`,
                );
            }
            // Like real Discord, reject requests whose shape does not match the spec instead of processing them.
            const requestIssues = this.contract.checkRequest(
                method,
                path,
                parsed.searchParams,
                body,
            );
            // Then the component rules the spec does not express.
            if (!requestIssues.length && matched) {
                const operation = `${method} ${matched.template}`;
                const sent = this.sentMessage(operation, path, body);
                const problems = sent
                    ? messageComponentProblems(sent.body.components, flagsOf(sent.before, sent.body))
                    : [];
                for (const detail of problems)
                    requestIssues.push({ kind: 'request-body', operation, detail });
            }
            if (requestIssues.length) {
                const at = Date.now();
                for (const issue of requestIssues)
                    this.requestContractIssues.push({ ...issue, at });
                const unknown = requestIssues.some((issue) => issue.kind === 'unknown-operation');
                throw unknown
                    ? new FakeDiscordError(404, 0, '404: Not Found')
                    : new FakeDiscordError(
                          400,
                          50035,
                          `Invalid Form Body: ${requestIssues.map((issue) => issue.detail).join(' | ')}`,
                      );
            }
            const result = this.route(
                method,
                path,
                parsed.searchParams,
                body as Record<string, unknown>,
                reason,
            );
            // Use the success status the official spec defines (e.g. 201 for channel creation).
            const status = this.contract.successStatus(method, path, result !== undefined);
            this.noteResponse(method, path, status, result);
            this.restCalls.push({ method, path, status, body, reason, at: Date.now() });
            return status === 204
                ? new Response(null, { status })
                : new Response(JSON.stringify(result), {
                      status,
                      headers: { 'content-type': 'application/json' },
                  });
        } catch (error) {
            const fake =
                error instanceof FakeDiscordError
                    ? error
                    : new FakeDiscordError(
                          500,
                          0,
                          error instanceof Error ? error.message : String(error),
                      );
            this.restCalls.push({
                method,
                path,
                status: fake.status,
                body,
                reason,
                at: Date.now(),
            });
            this.noteResponse(method, path, fake.status, {
                message: fake.message,
                code: fake.code,
            });
            return new Response(JSON.stringify({ message: fake.message, code: fake.code }), {
                status: fake.status,
                headers: { 'content-type': 'application/json' },
            });
        } finally {
            this.inFlightRest -= 1;
            this.lastRestActivity = Date.now();
        }
    }

    /**
     * The message a request creates or edits, and what that message looked like before (empty when it is new).
     * Null when the request does not write a message or the message does not exist.
     */
    private sentMessage(
        operation: string,
        path: string,
        body: unknown,
    ): { body: Record<string, unknown>; before: Record<string, unknown> } | null {
        const sent = (body ?? {}) as Record<string, unknown>;
        const seg = path.split('/').slice(1).map(decodeURIComponent);
        const edit = (messageId: string | null | undefined, edited: Record<string, unknown>) => {
            const before = messageId
                ? (this.views.get(messageId) ?? this.messageBody(messageId))
                : null;
            return before ? { body: edited, before } : null;
        };
        switch (operation) {
            case 'POST /channels/{channel_id}/messages':
            case 'POST /webhooks/{webhook_id}/{webhook_token}':
                return { body: sent, before: {} };
            case 'PATCH /channels/{channel_id}/messages/{message_id}':
                return edit(seg[3], sent);
            case 'PATCH /webhooks/{webhook_id}/{webhook_token}/messages/@original':
                return edit(this.interactions.get(seg[2]!)?.messageId, sent);
            case 'POST /interactions/{interaction_id}/{interaction_token}/callback': {
                const data = (sent.data ?? {}) as Record<string, unknown>;
                if (Number(sent.type) === 4) return { body: data, before: {} };
                if (Number(sent.type) === 7)
                    return edit(this.interactions.get(seg[2]!)?.sourceMessageId, data);
                return null;
            }
            default:
                return null;
        }
    }

    /**
     * Asserts that both the bot's requests and this fake server's responses conformed to Discord's official
     * spec. Call it at the end of a simulation.
     * - Request violations: real Discord would have rejected these for their shape. Fix the bot code.
     * - Response violations: the fake server answered in a shape real Discord would not. Fix the fake server.
     */
    assertOfficialContract(): void {
        const summarize = (issues: readonly ContractIssue[]): string[] => {
            const counts = new Map<string, number>();
            for (const issue of issues) {
                const key = `${issue.kind} ${issue.operation}: ${issue.detail.slice(0, 600)}`;
                counts.set(key, (counts.get(key) ?? 0) + 1);
            }
            return [...counts].map(([key, count]) => `  x${count} ${key}`);
        };
        const lines = [
            ...(this.requestContractIssues.length
                ? [
                      'The bot sent requests the official Discord spec does not accept:',
                      ...summarize(this.requestContractIssues),
                  ]
                : []),
            ...(this.responseContractIssues.length
                ? [
                      'The fake Discord server answered in a shape the official spec does not allow:',
                      ...summarize(this.responseContractIssues),
                  ]
                : []),
            ...(this.unhandledRoutes.length
                ? [
                      'The fake Discord server does not implement these routes yet:',
                      ...[...new Set(this.unhandledRoutes)].map((route) => `  ${route}`),
                  ]
                : []),
            ...(this.failedInteractions().length
                ? [
                      'People saw "interaction failed" (no first response within 3 seconds, or an expired token):',
                      ...this.failedInteractions().map(
                          (finding) =>
                              `  ${finding.kind} ${finding.interaction}: ${finding.detail}`,
                      ),
                  ]
                : []),
        ];
        if (lines.length) throw new Error(`Discord contract check failed\n${lines.join('\n')}`);
    }

    /**
     * Cases where the user saw "This interaction failed": no initial response, a response after 3 seconds, or
     * an expired token.
     */
    failedInteractions(): InteractionFinding[] {
        return this.interactionLedger
            .findings()
            .filter((finding) => finding.kind !== 'request-before-response');
    }

    /**
     * Interactions where the bot sent other requests before its initial response. On real Discord each request
     * takes time, so these can blow the 3-second deadline. Identical cases (same user action, same request list)
     * are listed once.
     */
    requestsBeforeResponse(): InteractionFinding[] {
        const seen = new Set<string>();
        return this.interactionLedger.findings().filter((finding) => {
            if (finding.kind !== 'request-before-response') return false;
            const key = `${finding.interaction} ${finding.detail}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    }

    /**
     * Bot requests Discord refused (401, 403, 429). Discord temporarily bans an IP that makes more than 10,000
     * of these in 10 minutes, so a bot should check permissions first rather than send requests that will be
     * refused.
     */
    refusedCalls(): RestCall[] {
        return this.restCalls.filter((call) => [401, 403, 429].includes(call.status));
    }

    /** Checks a response from this fake server against the official spec's response shape. */
    private noteResponse(method: string, path: string, status: number, body: unknown): void {
        const at = Date.now();
        // Round-trip through JSON to check the shape actually sent over the wire (no undefined fields).
        const sent = body === undefined ? undefined : (JSON.parse(JSON.stringify(body)) as unknown);
        for (const issue of this.contract.checkResponse(method, path, status, sent)) {
            this.responseContractIssues.push({ ...issue, at });
        }
    }

    private route(
        method: string,
        path: string,
        query: URLSearchParams,
        body: Record<string, unknown>,
        reason: string | null,
    ): unknown {
        const bot = this.botUser.id;
        const g = this.guildId;
        const seg = path
            .split('/')
            .filter(Boolean)
            .map((part) => decodeURIComponent(part));
        const is = (pattern: string) => {
            const parts = pattern.split('/').filter(Boolean);
            if (parts.length !== seg.length) return false;
            return parts.every((part, i) => part.startsWith(':') || part === seg[i]);
        };
        const guildRoute = seg[0] === 'guilds' && seg[1] === g;
        if (seg[0] === 'guilds' && seg[1] !== g)
            throw new FakeDiscordError(404, 10004, 'Unknown Guild');

        if (method === 'GET' && is('/users/@me')) return this.botUser;
        if (method === 'GET' && is('/users/:id')) return this.requireUser(seg[1]!);
        if (method === 'POST' && is('/users/@me/channels')) {
            const recipient = this.requireUser(String(body.recipient_id));
            return {
                id: this.dmChannelFor(recipient.id),
                type: ChannelType.DM,
                flags: 0,
                last_message_id: null,
                recipients: [recipient],
            };
        }
        // No slash commands are registered for the bot, globally or in the test guild.
        if (method === 'GET' && is('/applications/:a/commands')) return [];
        if (method === 'GET' && is('/applications/:a/guilds/:g/commands')) return [];
        if (guildRoute && method === 'GET' && is('/guilds/:g/auto-moderation/rules')) {
            this.requirePermission(bot, PermissionFlagsBits.ManageGuild);
            return [];
        }
        if (guildRoute && method === 'GET' && is('/guilds/:g')) return this.restGuild();
        if (guildRoute && method === 'GET' && is('/guilds/:g/members/:u')) {
            const member = this.members.get(seg[3]!);
            if (!member) throw Missing.member();
            return member;
        }
        if (guildRoute && method === 'GET' && is('/guilds/:g/members'))
            return [...this.members.values()];
        if (guildRoute && method === 'GET' && is('/guilds/:g/channels')) {
            // Channels the bot cannot see are left out of the list entirely.
            return [...this.channels.values()].filter((channel) => this.botCanView(channel.id));
        }
        if (guildRoute && method === 'GET' && is('/guilds/:g/roles'))
            return [...this.roles.values()];
        if (guildRoute && method === 'GET' && is('/guilds/:g/audit-logs')) {
            this.requirePermission(bot, PermissionFlagsBits.ViewAuditLog);
            const type = query.get('action_type');
            const limit = Number(query.get('limit') ?? 50);
            const before = query.get('before');
            const entries = this.auditLog
                .filter((entry) => (type ? entry.action_type === Number(type) : true))
                .filter((entry) => (before ? BigInt(entry.id) < BigInt(before) : true))
                .slice(0, limit);
            const userIds = new Set(entries.map((entry) => entry.user_id));
            return {
                audit_log_entries: entries,
                users: [...userIds].map((id) => this.users.get(id)).filter(Boolean),
                integrations: [],
                webhooks: [...this.webhooks.values()],
                guild_scheduled_events: [],
                threads: [],
                application_commands: [],
                auto_moderation_rules: [],
            };
        }
        if (guildRoute && method === 'POST' && is('/guilds/:g/channels')) {
            return this.createChannel(bot, body as never, reason);
        }
        if (guildRoute && method === 'PATCH' && is('/guilds/:g/channels')) {
            this.setChannelPositions(bot, body as unknown as Array<Record<string, unknown>>);
            return undefined;
        }
        if (guildRoute && method === 'POST' && is('/guilds/:g/roles')) {
            return this.createRole(bot, body as never, reason);
        }
        if (guildRoute && method === 'PATCH' && is('/guilds/:g/roles')) {
            return this.setRolePositions(
                bot,
                body as unknown as Array<{ id: string; position: number }>,
            );
        }
        if (guildRoute && method === 'PATCH' && is('/guilds/:g/roles/:r')) {
            return this.editRole(bot, seg[3]!, body, reason);
        }
        if (guildRoute && method === 'DELETE' && is('/guilds/:g/roles/:r')) {
            this.deleteRole(bot, seg[3]!, reason);
            return undefined;
        }
        if (guildRoute && method === 'PUT' && is('/guilds/:g/members/:u/roles/:r')) {
            this.changeMemberRoles(bot, seg[3]!, [seg[5]!], [], reason);
            return undefined;
        }
        if (guildRoute && method === 'DELETE' && is('/guilds/:g/members/:u/roles/:r')) {
            this.changeMemberRoles(bot, seg[3]!, [], [seg[5]!], reason);
            return undefined;
        }
        if (guildRoute && method === 'PATCH' && is('/guilds/:g/members/:u')) {
            const member = this.members.get(seg[3]!);
            if (!member) throw Missing.member();
            if (Array.isArray(body.roles)) {
                const next = (body.roles as string[]).map(String);
                const add = next.filter((id) => !member.roles.includes(id));
                const remove = member.roles.filter((id) => !next.includes(id));
                this.changeMemberRoles(bot, member.user.id, add, remove, reason);
            }
            if ('communication_disabled_until' in body) {
                this.requirePermission(bot, PermissionFlagsBits.ModerateMembers);
                this.requireAbove(bot, member.user.id);
                const until = (body.communication_disabled_until as string | null) ?? null;
                if (until !== null) {
                    // The guild owner and admins cannot be timed out.
                    if (this.basePermissions(member.user.id) === ALL_PERMISSIONS) {
                        throw missingPermissions();
                    }
                    if (Date.parse(until) - this.now() > TIMEOUT_MAX_MS) {
                        throw new FakeDiscordError(
                            400,
                            50035,
                            'Invalid Form Body: communication_disabled_until must be within 28 days',
                        );
                    }
                }
                member.communication_disabled_until = until;
                this.dispatch('GUILD_MEMBER_UPDATE', { guild_id: g, ...member });
            }
            return member;
        }
        if (guildRoute && method === 'PUT' && is('/guilds/:g/bans/:u')) {
            this.banMember(bot, seg[3]!, reason);
            return undefined;
        }
        if (guildRoute && method === 'GET' && is('/guilds/:g/bans/:u')) {
            const ban = this.bans.get(seg[3]!);
            if (!ban) throw Missing.ban();
            return { user: ban.user, reason: ban.reason };
        }
        if (guildRoute && method === 'DELETE' && is('/guilds/:g/members/:u')) {
            this.kickMember(bot, seg[3]!, reason);
            return undefined;
        }
        if (guildRoute && method === 'GET' && is('/guilds/:g/webhooks'))
            return [...this.webhooks.values()];
        if (method === 'GET' && is('/channels/:c')) {
            const channel = this.channels.get(seg[1]!);
            if (!channel) throw Missing.channel();
            if (!this.computeViewableByBot().has(channel.id)) throw missingAccess();
            return channel;
        }
        if (method === 'PATCH' && is('/channels/:c'))
            return this.editChannel(bot, seg[1]!, body, reason);
        if (method === 'DELETE' && is('/channels/:c'))
            return this.deleteChannel(bot, seg[1]!, reason);
        if (method === 'PUT' && is('/channels/:c/permissions/:o')) {
            this.setChannelOverwrite(
                bot,
                seg[1]!,
                {
                    id: seg[3]!,
                    type: Number(body.type) === 1 ? 1 : 0,
                    allow: String(body.allow ?? '0'),
                    deny: String(body.deny ?? '0'),
                },
                seg[3]!,
                reason,
            );
            return undefined;
        }
        if (method === 'DELETE' && is('/channels/:c/permissions/:o')) {
            this.setChannelOverwrite(bot, seg[1]!, null, seg[3]!, reason);
            return undefined;
        }
        if (method === 'GET' && is('/channels/:c/webhooks')) {
            return [...this.webhooks.values()].filter((webhook) => webhook.channel_id === seg[1]);
        }
        if (method === 'GET' && is('/channels/:c/messages')) return [];
        if (method === 'POST' && is('/channels/:c/messages'))
            return this.postMessage(seg[1]!, body);
        if (method === 'PATCH' && is('/channels/:c/messages/:m')) {
            const message = this.messages.find((m) => m.id === seg[3] && m.channelId === seg[1]);
            if (!message || !this.channels.has(seg[1]!)) throw Missing.message();
            this.requirePermission(bot, PermissionFlagsBits.ViewChannel, seg[1]!);
            message.edits.push({ body, at: Date.now() });
            return this.rawMessage(message.id, message.channelId, this.currentBody(message));
        }
        if (method === 'GET' && is('/channels/:c/messages/:m')) {
            const message = this.messages.find((m) => m.id === seg[3] && m.channelId === seg[1]);
            if (!message) throw Missing.message();
            return this.rawMessage(message.id, message.channelId, this.currentBody(message));
        }
        if (method === 'POST' && is('/interactions/:i/:t/callback')) {
            return this.interactionCallback(
                seg[2]!,
                body as { type?: number; data?: Record<string, unknown> },
                query.get('with_response') === 'true',
            );
        }
        if (seg[0] === 'webhooks' && seg[1] === this.botUser.id && seg[2]) {
            const record = this.interactions.get(seg[2]);
            const usable = record
                ? this.interactionLedger.useToken(
                      seg[2],
                      `${method} ${path.replace(seg[2], '{token}')}`,
                  )
                : 'unknown';
            if (!record || usable === 'unknown' || usable === 'invalidated') {
                throw new FakeDiscordError(404, 10015, 'Unknown Webhook');
            }
            // An interaction token past its 15 minutes.
            if (usable === 'expired') {
                throw new FakeDiscordError(401, 50027, 'Invalid Webhook Token');
            }
            if (method === 'PATCH' && is('/webhooks/:a/:t/messages/@original')) {
                if (!record.messageId) throw Missing.message();
                this.updateView(record.messageId, body);
                return this.rawMessage(
                    record.messageId,
                    this.viewChannels.get(record.messageId) ?? record.channelId,
                    this.views.get(record.messageId) ?? this.messageBody(record.messageId) ?? {},
                );
            }
            if (method === 'GET' && is('/webhooks/:a/:t/messages/@original')) {
                if (!record.messageId) throw Missing.message();
                return this.rawMessage(
                    record.messageId,
                    this.viewChannels.get(record.messageId) ?? record.channelId,
                    this.views.get(record.messageId) ?? this.messageBody(record.messageId) ?? {},
                );
            }
            if (method === 'DELETE' && is('/webhooks/:a/:t/messages/@original')) {
                if (record.messageId) this.views.delete(record.messageId);
                return undefined;
            }
            if (method === 'POST' && is('/webhooks/:a/:t')) {
                const id = snowflakeAt();
                record.followupIds.push(id);
                this.views.set(id, { ...body });
                const channelId = this.viewChannelOf(record);
                if (channelId) this.viewChannels.set(id, channelId);
                return this.rawMessage(id, channelId ?? record.channelId, body);
            }
        }
        if (method === 'GET' && is('/webhooks/:w')) {
            const webhook = this.webhooks.get(seg[1]!);
            if (!webhook) throw Missing.webhook();
            return webhook;
        }
        if (method === 'DELETE' && is('/webhooks/:w')) {
            this.deleteWebhook(bot, seg[1]!, reason);
            return undefined;
        }

        this.unhandledRoutes.push(`${method} ${path}`);
        throw new FakeDiscordError(404, 0, `fake discord: unhandled route ${method} ${path}`);
    }

    /** DM channel ID → recipient user ID. As on real Discord, DM channels have snowflake IDs too. */
    private readonly dmChannels = new Map<string, string>();

    private dmChannelFor(userId: string): string {
        for (const [channelId, recipientId] of this.dmChannels) {
            if (recipientId === userId) return channelId;
        }
        const channelId = snowflakeAt();
        this.dmChannels.set(channelId, userId);
        return channelId;
    }

    /** Messages the bot sent by DM to the given user. */
    directMessagesTo(userId: string): SentMessage[] {
        return this.messages.filter((message) => this.dmChannels.get(message.channelId) === userId);
    }

    private postMessage(channelId: string, body: Record<string, unknown>): unknown {
        const bot = this.botUser.id;
        const isDm = this.dmChannels.has(channelId);
        if (!isDm) {
            const channel = this.channels.get(channelId);
            if (!channel) throw Missing.channel();
            this.requirePermission(
                bot,
                PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages,
                channelId,
            );
        }
        const id = snowflakeAt();
        this.messages.push({ id, channelId, body, at: Date.now(), edits: [] });
        return this.rawMessage(id, channelId, body);
    }

    /** The message as it currently looks (with all edits applied). */
    currentBody(message: SentMessage): Record<string, unknown> {
        return message.edits.reduce((acc, edit) => applyEdit(acc, edit.body), message.body);
    }

    private rawMessage(id: string, channelId: string, body: Record<string, unknown>): unknown {
        const isDm = this.dmChannels.has(channelId);
        return {
            id,
            channel_id: channelId,
            ...(isDm ? {} : { guild_id: this.guildId }),
            author: this.botUser,
            content: typeof body.content === 'string' ? body.content : '',
            components: toComponentResponses(body.components, snowflakeAt),
            embeds: [],
            attachments: [],
            flags: body.flags ?? 0,
            timestamp: new Date().toISOString(),
            edited_timestamp: null,
            tts: false,
            mention_everyone: false,
            mentions: [],
            mention_roles: [],
            pinned: false,
            type: 0,
        };
    }

    // ── Internals ─────────────────────────────────────────────

    private audit(
        actorId: string,
        action: AuditLogEvent,
        targetId: string | null,
        reason: string | null,
        changes: RawAuditEntry['changes'] = [],
        options?: Record<string, unknown>,
    ): RawAuditEntry {
        // Mergeable actions (position changes, message deletes, etc.) bump the first entry's count instead of
        // creating a new entry, and emit no event.
        const merged = findMergeTarget(
            this.auditLog,
            { action_type: action, user_id: actorId, target_id: targetId, options },
            (existing) => this.auditEntryTimes.get(existing.id) ?? 0,
            this.now(),
        );
        if (merged) {
            mergeInto(merged, Number(options?.count ?? 1));
            return merged;
        }
        const entry: RawAuditEntry = {
            id: snowflakeAt(),
            guild_id: this.guildId,
            action_type: action,
            user_id: actorId,
            target_id: targetId,
            changes,
            reason,
            ...(options ? { options } : {}),
        };
        this.auditEntryTimes.set(entry.id, this.now());
        this.auditLog.unshift(entry);
        // With the GUILD_MODERATION intent and View Audit Log permission, Discord sends this event for every entry.
        if (this.basePermissions(this.botUser.id) & PermissionFlagsBits.ViewAuditLog) {
            this.dispatch('GUILD_AUDIT_LOG_ENTRY_CREATE', { ...entry });
        }
        return entry;
    }

    private dispatch(type: string, data: unknown): void {
        this.dispatchFor(null, type, data);
    }

    /**
     * When `interactionToken` is given, requests sent while handling this event are attributed to that
     * interaction.
     */
    private dispatchFor(interactionToken: string | null, type: string, data: unknown): void {
        const client = this.client;
        if (!client) return;
        const handler = PacketHandlers[type];
        if (!handler) return;
        this.pendingDispatches += 1;
        // Gateway events arrive separately from the REST response, a little later.
        setImmediate(() => {
            try {
                const deliver = () => handler(client, { t: type, d: data }, this.shard);
                if (interactionToken) this.interactionLedger.deliver(interactionToken, deliver);
                else deliver();
            } finally {
                this.pendingDispatches -= 1;
                this.lastRestActivity = Date.now();
            }
        });
    }

    // ── Channel obfuscation ───────────────────────────────────

    private computeViewableByBot(): Set<string> {
        const bot = this.botUser.id;
        return viewableChannelIds([...this.channels.values()], (channel) =>
            Boolean(this.channelPermissions(bot, channel.id) & PermissionFlagsBits.ViewChannel),
        );
    }

    /**
     * Whether the bot can see the channel. Since 2026-11-16, Discord obfuscates channels a bot cannot see, for
     * every bot.
     */
    private botCanView(channelId: string): boolean {
        return this.computeViewableByBot().has(channelId);
    }

    /** The channel as sent over the gateway: obfuscated if the bot cannot see it. */
    private gatewayChannel(channel: RawChannel, viewable?: Set<string>): RawChannel {
        const visible = (viewable ?? this.computeViewableByBot()).has(channel.id);
        return visible ? { ...channel } : obfuscateChannel(channel);
    }

    private dispatchChannel(
        type: 'CHANNEL_CREATE' | 'CHANNEL_UPDATE' | 'CHANNEL_DELETE',
        channel: RawChannel,
        /** For a deleted channel, whether the bot could see it just before it was deleted. */
        wasViewable?: boolean,
    ): void {
        // Delete events for a channel the bot could not see are obfuscated too (no name or permissions).
        if (type === 'CHANNEL_DELETE') {
            this.dispatch(type, wasViewable === false ? obfuscateChannel(channel) : { ...channel });
            return;
        }
        this.dispatch(type, this.gatewayChannel(channel));
    }

    /**
     * Call after permissions change. Channels the bot can newly see get their full data via CHANNEL_UPDATE
     * (along with any parent category that was obfuscated). `alreadySent` names a channel whose
     * CHANNEL_UPDATE was just sent.
     */
    private syncChannelVisibility(alreadySent: string | null = null): void {
        const next = this.computeViewableByBot();
        for (const id of next) {
            if (this.viewableByBot.has(id) || id === alreadySent) continue;
            const channel = this.channels.get(id);
            if (channel) this.dispatch('CHANNEL_UPDATE', { ...channel });
        }
        this.viewableByBot = next;
    }

    private dispatchShiftedRoles(skipId: string | null): void {
        for (const role of this.roles.values()) {
            if (role.id === skipId || role.id === this.guildId) continue;
            this.dispatch('GUILD_ROLE_UPDATE', { guild_id: this.guildId, role: { ...role } });
        }
    }

    private normalizeRolePositions(priority: Set<string>): void {
        const sorted = [...this.roles.values()]
            .filter((role) => role.id !== this.guildId)
            .sort((a, b) => a.position - b.position || (priority.has(a.id) ? -1 : 1));
        sorted.forEach((role, index) => {
            const next = index + 1;
            if (role.position !== next) {
                role.position = next;
                priority.add(role.id);
            }
        });
    }

    private nextRolePosition(): number {
        return Math.max(0, ...[...this.roles.values()].map((role) => role.position)) + 1;
    }

    private requireUser(userId: string): RawUser {
        const user = this.users.get(userId);
        if (!user) throw Missing.user();
        return user;
    }

    private rawRole(
        id: string,
        name: string,
        position: number,
        permissions: readonly bigint[] | bigint,
        extra: {
            managed?: boolean;
            botId?: string;
            color?: number;
            hoist?: boolean;
            mentionable?: boolean;
        } = {},
    ): RawRole {
        return {
            id,
            name,
            color: extra.color ?? 0,
            colors: {
                primary_color: extra.color ?? 0,
                secondary_color: null,
                tertiary_color: null,
            },
            hoist: extra.hoist ?? false,
            position,
            permissions: toBits(permissions).toString(),
            managed: extra.managed ?? false,
            mentionable: extra.mentionable ?? false,
            icon: null,
            unicode_emoji: null,
            flags: 0,
            ...(extra.botId ? { tags: { bot_id: extra.botId } } : {}),
        };
    }

    private rawChannel(
        id: string,
        params: {
            name: string;
            type?: ChannelType;
            parentId?: string | null;
            overwrites?: RawOverwrite[];
            topic?: string | null;
            rateLimitPerUser?: number;
            nsfw?: boolean;
        },
    ): RawChannel {
        const type = params.type ?? ChannelType.GuildText;
        const siblings = [...this.channels.values()].filter((channel) => channel.type === type);
        const channel: RawChannel = {
            id,
            type,
            guild_id: this.guildId,
            name: params.name,
            position: siblings.length,
            parent_id: params.parentId ?? null,
            permission_overwrites: (params.overwrites ?? []).map((o) => ({
                id: o.id,
                type: o.type,
                allow: String(o.allow ?? '0'),
                deny: String(o.deny ?? '0'),
            })),
            flags: 0,
        };
        if (type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement) {
            channel.topic = params.topic ?? null;
            channel.nsfw = params.nsfw ?? false;
            channel.rate_limit_per_user = params.rateLimitPerUser ?? 0;
            channel.last_message_id = null;
        }
        if (type === ChannelType.GuildVoice) {
            channel.bitrate = 64_000;
            channel.user_limit = 0;
        }
        return channel;
    }

    /** The guild as returned by `GET /guilds/{id}`, with every `GuildResponse` field from the official spec set. */
    private restGuild(): Record<string, unknown> {
        return {
            id: this.guildId,
            name: this.name,
            icon: null,
            description: null,
            home_header: null,
            splash: null,
            discovery_splash: null,
            features: [],
            banner: null,
            owner_id: this.ownerId,
            application_id: null,
            region: 'deprecated',
            afk_channel_id: null,
            afk_timeout: 300,
            system_channel_id: this.systemChannelId,
            system_channel_flags: 0,
            widget_enabled: false,
            widget_channel_id: null,
            verification_level: 1,
            roles: [...this.roles.values()].map((role) => ({ ...role })),
            default_message_notifications: 0,
            mfa_level: 0,
            explicit_content_filter: 0,
            max_presences: null,
            max_members: 25_000_000,
            max_stage_video_channel_users: 50,
            max_video_channel_users: 25,
            vanity_url_code: null,
            premium_tier: 0,
            premium_subscription_count: 0,
            preferred_locale: this.preferredLocale,
            rules_channel_id: null,
            safety_alerts_channel_id: null,
            public_updates_channel_id: null,
            premium_progress_bar_enabled: false,
            nsfw: false,
            nsfw_level: 0,
            emojis: [],
            stickers: [],
            incidents_data: null,
        };
    }

    /**
     * The guild as sent in the gateway `GUILD_CREATE`: the REST guild plus connection-time data such as
     * channels and members.
     */
    private rawGuild(): Record<string, unknown> {
        return {
            ...this.restGuild(),
            channels: ((viewable) =>
                [...this.channels.values()].map((channel) =>
                    this.gatewayChannel(channel, viewable),
                ))(this.computeViewableByBot()),
            members: [...this.members.values()].map((member) => ({ ...member })),
            member_count: this.members.size,
            unavailable: false,
            large: false,
            joined_at: new Date().toISOString(),
            presences: [],
            voice_states: [],
            threads: [],
            stage_instances: [],
            guild_scheduled_events: [],
            soundboard_sounds: [],
        };
    }
}
