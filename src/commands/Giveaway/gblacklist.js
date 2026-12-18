import { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } from 'discord.js';
import { getGuildGiveaways } from '../../utils/giveaways.js';
import { updateGiveaway } from '../../services/giveawayService.js';
import { RichEmbed } from '../../utils/richEmbed.js';

async function refresh(interaction, g, id) {
    try {
        const { createGiveawayEmbed, createGiveawayButtons } = await import('../../services/giveawayService.js');
        const ch = await interaction.guild.channels.fetch(g.channelId).catch(() => null);
        const msg = await ch?.messages?.fetch(id).catch(() => null);
        if (msg && !(g.ended || g.isEnded)) await msg.edit({ embeds: [createGiveawayEmbed(g, 'active')], components: [createGiveawayButtons(false, g)] });
    } catch { /* cosmetic only */ }
}

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export default {
    data: new SlashCommandBuilder()
        .setName('gblacklist')
        .setDescription('Block members from ONE giveaway (other giveaways are not affected).')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addSubcommand((s) => s.setName('add').setDescription('Blacklist a member from one giveaway.')
            .addStringOption((o) => o.setName('giveaway').setDescription('Pick the giveaway.').setRequired(true).setAutocomplete(true))
            .addUserOption((o) => o.setName('user').setDescription('Member to block from this giveaway.').setRequired(true)))
        .addSubcommand((s) => s.setName('remove').setDescription('Remove a member from one giveaway\'s blacklist.')
            .addStringOption((o) => o.setName('giveaway').setDescription('Pick the giveaway.').setRequired(true).setAutocomplete(true))
            .addUserOption((o) => o.setName('user').setDescription('Member to allow again.').setRequired(true)))
        .addSubcommand((s) => s.setName('list').setDescription('Show the blacklist of one giveaway.')
            .addStringOption((o) => o.setName('giveaway').setDescription('Pick the giveaway.').setRequired(true).setAutocomplete(true))),

    async autocomplete(interaction, client) {
        const focused = String(interaction.options.getFocused() || '').toLowerCase();
        const list = await getGuildGiveaways(client, interaction.guildId).catch(() => []);
        const choices = list
            .slice()
            .sort((a, b) => (a.ended ? 1 : 0) - (b.ended ? 1 : 0) || (b.endTime ?? 0) - (a.endTime ?? 0))
            .filter((g) => !focused || (g.prize || '').toLowerCase().includes(focused) || g.messageId.includes(focused))
            .slice(0, 25)
            .map((g) => ({ name: clip(`${g.ended || g.isEnded ? '[ended] ' : ''}${g.prize || 'Giveaway'} (${g.messageId})`, 100), value: g.messageId }));
        await interaction.respond(choices);
    },

    async execute(interaction) {
        const ephemeral = MessageFlags.Ephemeral;
        const sub = interaction.options.getSubcommand();
        const id = interaction.options.getString('giveaway').trim();
        const client = interaction.client;
        const found = (await getGuildGiveaways(client, interaction.guildId)).find((g) => g.messageId === id);
        if (!found) return interaction.reply({ content: 'I could not find that giveaway. Pick one from the list that appears when you type.', flags: ephemeral });
        const name = found.prize || 'this giveaway';

        if (sub === 'list') {
            const ids = found.blacklist ?? [];
            const embed = new RichEmbed().setTitle(`🚫 Blacklist for ${clip(name, 200)}`).setColor(0xed4245)
                .setDescription(ids.length ? ids.map((u) => `<@${u}>`).join('\n').slice(0, 4000) : 'Nobody is blacklisted from this giveaway.');
            return interaction.reply({ embeds: [embed], flags: ephemeral, allowedMentions: { parse: [] } });
        }

        const user = interaction.options.getUser('user');
        let note = '';
        if (sub === 'add') {
            const out = await updateGiveaway(client, interaction.guildId, id, (g) => {
                g.blacklist = [...new Set([...(g.blacklist ?? []), user.id])];
                const had = (g.participants ?? []).includes(user.id);
                g.participants = (g.participants ?? []).filter((p) => p !== user.id);
                note = had ? ' They were also removed from the entries.' : '';
            });
            if (!out) return interaction.reply({ content: 'That giveaway no longer exists.', flags: ephemeral });
            await refresh(interaction, out, id);
            return interaction.reply({ content: `🚫 ${user} can no longer enter **${clip(name, 100)}**.${note} Other giveaways are not affected.`, flags: ephemeral, allowedMentions: { parse: [] } });
        }

        const out = await updateGiveaway(client, interaction.guildId, id, (g) => {
            if (!(g.blacklist ?? []).includes(user.id)) { note = 'none'; return false; }
            g.blacklist = g.blacklist.filter((u) => u !== user.id);
        });
        if (!out) return interaction.reply({ content: 'That giveaway no longer exists.', flags: ephemeral });
        if (note === 'none') return interaction.reply({ content: `${user} was not blacklisted from that giveaway.`, flags: ephemeral, allowedMentions: { parse: [] } });
        await refresh(interaction, out, id);
        return interaction.reply({ content: `✅ ${user} can enter **${clip(name, 100)}** again.`, flags: ephemeral, allowedMentions: { parse: [] } });
    },
};
