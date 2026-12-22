import { MessageFlags, PermissionFlagsBits, Role, SlashCommandBuilder } from 'discord.js';
import { isBotOwner } from '../../config/bot.js';
import { MAX_LUCK, getActiveLuck, parseDuration, refreshGiveawayPanels, removeLuck, setLuck } from '../../utils/giveawayLuck.js';

const EPH = MessageFlags.Ephemeral;
const who = (o) => o.setName('target').setDescription('The member or role').setRequired(true);
const noPing = { parse: [] };

export default {
    data: new SlashCommandBuilder()
        .setName('gluck')
        .setDescription('Owner only: give members or roles better odds in giveaways')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .setDMPermission(false)
        .addSubcommand((s) => s.setName('add').setDescription('Add luck to a member or role')
            .addMentionableOption(who)
            .addIntegerOption((o) => o.setName('percent').setDescription('Extra luck in %. 100 = twice as likely to win').setRequired(true).setMinValue(1).setMaxValue(MAX_LUCK))
            .addStringOption((o) => o.setName('duration').setDescription('How long it lasts, like 30m, 12h, 3d or 1w. Leave empty for permanent').setMaxLength(20)))
        .addSubcommand((s) => s.setName('remove').setDescription('Remove the luck of a member or role').addMentionableOption(who))
        .addSubcommand((s) => s.setName('list').setDescription('See everyone who has luck')),

    async execute(interaction) {
        if (!isBotOwner(interaction.user.id)) {
            return interaction.reply({ content: '❌ Only the bot owner can use giveaway luck.', flags: EPH });
        }
        const client = interaction.client;
        const gid = interaction.guildId;
        const sub = interaction.options.getSubcommand();

        if (sub === 'list') {
            const luck = await getActiveLuck(client, gid);
            const line = (mention, e) => `${mention} · **+${e.percent}%** · ${e.expiresAt ? `ends <t:${Math.floor(e.expiresAt / 1000)}:R>` : 'permanent'}`;
            const lines = [
                ...Object.entries(luck.roles).map(([id, e]) => line(`<@&${id}>`, e)),
                ...Object.entries(luck.users).map(([id, e]) => line(`<@${id}>`, e)),
            ];
            return interaction.reply({
                content: lines.length ? `🍀 **Giveaway luck**\n${lines.join('\n')}\n-# Luck adds up if a member has several. 100% means twice the normal chance.`.slice(0, 1990) : 'Nobody has luck right now. Use `/gluck add`.',
                flags: EPH, allowedMentions: noPing,
            });
        }

        const mention = interaction.options.getMentionable('target');
        const type = mention instanceof Role ? 'role' : 'user';
        const id = mention?.id ?? mention?.user?.id;
        if (type === 'user' && (mention?.user ?? mention)?.bot) return interaction.reply({ content: '🤖 Bots can\'t win giveaways.', flags: EPH });
        const label = type === 'role' ? `<@&${id}>` : `<@${id}>`;

        if (sub === 'remove') {
            const had = await removeLuck(client, gid, { type, id });
            await interaction.reply({ content: had ? `✅ ${label} has no luck anymore.` : `${label} didn't have any luck.`, flags: EPH, allowedMentions: noPing });
            return had ? refreshGiveawayPanels(client, interaction.guild) : undefined;
        }

        const percent = interaction.options.getInteger('percent');
        const durationText = interaction.options.getString('duration');
        let expiresAt = null;
        if (durationText) {
            const ms = parseDuration(durationText);
            if (!ms) return interaction.reply({ content: '❌ I couldn\'t read that duration. Use something like `30m`, `12h`, `3d` or `1w`.', flags: EPH });
            expiresAt = Date.now() + ms;
        }
        await setLuck(client, gid, { type, id, percent, expiresAt });
        await interaction.reply({
            content: `🍀 ${label} now has **+${percent}%** luck in giveaways (${percent >= 100 ? `${Math.round((1 + percent / 100) * 100) / 100}× the normal chance` : `${percent}% more likely to win`}), ${expiresAt ? `until <t:${Math.floor(expiresAt / 1000)}:f> (<t:${Math.floor(expiresAt / 1000)}:R>)` : '**permanently**'}.`,
            flags: EPH, allowedMentions: noPing,
        });
        return refreshGiveawayPanels(client, interaction.guild);
    },
};
