/**
 * A small moderation bot used by the example test next to it. Nothing here knows about strictguild:
 * it is ordinary discord.js code, the kind you (or your AI coding agent) would write for a real bot.
 */
import {
    Client,
    Events,
    GatewayIntentBits,
    MessageFlags,
    type ChatInputCommandInteraction,
} from 'discord.js';

export function createBot(): Client {
    const client = new Client({
        intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
    });
    client.on(Events.InteractionCreate, async (interaction) => {
        if (!interaction.isChatInputCommand()) return;
        if (interaction.commandName === 'ping') await interaction.reply('pong');
        if (interaction.commandName === 'kick') await kick(interaction);
    });
    return client;
}

async function kick(interaction: ChatInputCommandInteraction): Promise<void> {
    const member = interaction.options.getMember('user');
    const reason = interaction.options.getString('reason') ?? undefined;
    if (!member || !('kickable' in member)) {
        await interaction.reply({ content: 'That user is not in this server.', flags: MessageFlags.Ephemeral });
        return;
    }
    // Discord refuses to kick anyone whose highest role is not below the bot's highest role.
    // Checking first avoids a 403, and Discord bans IPs that send too many refused requests.
    if (!member.kickable) {
        await interaction.reply({
            content: `I can't kick ${member.user.username}: their role is not below mine.`,
            flags: MessageFlags.Ephemeral,
        });
        return;
    }
    await member.kick(reason);
    await interaction.reply(`Kicked ${member.user.username}.`);
}
