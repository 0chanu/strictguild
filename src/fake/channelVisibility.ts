/**
 * How Discord presents guild channels the bot cannot see (channel obfuscation).
 *
 * Rules (`channels.obfuscation` in `rules/catalog.json`):
 * - For a guild channel where the bot lacks `VIEW_CHANNEL`, the gateway (the GUILD_CREATE channel list,
 *   CHANNEL_CREATE, CHANNEL_UPDATE, CHANNEL_DELETE) delivers an obfuscated channel object: the name is
 *   `___hidden___`, the only permission overwrite is an @everyone deny of `VIEW_CHANNEL`, and `flags` has
 *   `CHANNEL_OBFUSCATED` (1 << 17) set.
 * - On an obfuscated channel, only `id`, `type`, `position`, and `parent_id` can be trusted.
 * - A category is visible if at least one of its child channels is visible.
 * - `GET /guilds/{guild.id}/channels` omits channels the bot cannot see entirely.
 * - When the bot regains access, the full channel arrives via CHANNEL_UPDATE (along with any parent category
 *   that was obfuscated).
 *
 * This applies to all bots as of 2026-11-16. The old non-obfuscating behavior no longer exists, so the fake
 * server does not let you turn it off either.
 */
import { PermissionFlagsBits } from 'discord.js';

import type { RawChannel } from '../fakeDiscordGuild';

export const CHANNEL_OBFUSCATED = 1 << 17;
export const OBFUSCATED_CHANNEL_NAME = '___hidden___';

/** IDs of the channels the bot can see. A category is included if it is visible itself or any child channel is. */
export function viewableChannelIds(
    channels: readonly RawChannel[],
    hasViewPermission: (channel: RawChannel) => boolean,
): Set<string> {
    const viewable = new Set<string>();
    for (const channel of channels) {
        if (hasViewPermission(channel)) viewable.add(channel.id);
    }
    for (const channel of channels) {
        if (channel.parent_id && viewable.has(channel.id)) viewable.add(channel.parent_id);
    }
    return viewable;
}

/** The shape of a channel the bot cannot see, as sent over the gateway. */
export function obfuscateChannel(channel: RawChannel): RawChannel {
    return {
        id: channel.id,
        type: channel.type,
        guild_id: channel.guild_id,
        name: OBFUSCATED_CHANNEL_NAME,
        position: channel.position,
        parent_id: channel.parent_id,
        permission_overwrites: [
            {
                id: channel.guild_id,
                type: 0,
                allow: '0',
                deny: PermissionFlagsBits.ViewChannel.toString(),
            },
        ],
        flags: CHANNEL_OBFUSCATED,
    };
}

export function isObfuscated(channel: { flags?: number | null }): boolean {
    return ((channel.flags ?? 0) & CHANNEL_OBFUSCATED) !== 0;
}
