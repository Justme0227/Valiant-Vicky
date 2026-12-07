import { SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import {
    COIN,
    COLORS,
    addCoins,
    coinEmbed,
    coins,
    ephemeral,
    fmt,
    getLeaderboard,
    getUser,
    isAdmin,
} from '../../utils/coins.js';

const MEDALS = ['🥇', '🥈', '🥉'];

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('coins')
        .setDescription('Check coins, see the leaderboard')
        .setDMPermission(false)
        .addSubcommand((s) => s
            .setName('balance')
            .setDescription('Check your coins or someone else\'s')
            .addUserOption((o) => o.setName('user').setDescription('Whose balance to check')))
        .addSubcommand((s) => s
            .setName('leaderboard')
            .setDescription('See the richest players in the server'))
        .addSubcommand((s) => s
            .setName('add')
            .setDescription('Admin: give coins to a member')
            .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
            .addIntegerOption((o) => o.setName('amount').setDescription('How many coins').setRequired(true).setMinValue(1).setMaxValue(1_000_000_000)))
        .addSubcommand((s) => s
            .setName('remove')
            .setDescription('Admin: take coins from a member')
            .addUserOption((o) => o.setName('user').setDescription('Member').setRequired(true))
            .addIntegerOption((o) => o.setName('amount').setDescription('How many coins').setRequired(true).setMinValue(1).setMaxValue(1_000_000_000))),

    async execute(interaction) {
        const client = interaction.client;
        const guildId = interaction.guildId;
        const sub = interaction.options.getSubcommand();

        try {
            if (sub === 'balance') {
                const target = interaction.options.getUser('user') ?? interaction.user;
                if (target.bot) return interaction.reply(ephemeral('🤖 Bots don\'t have coins.'));

                const [user, board] = await Promise.all([
                    getUser(client, guildId, target.id),
                    getLeaderboard(client, guildId).catch(() => []),
                ]);
                const rank = board.findIndex((r) => r.userId === target.id) + 1;

                const embed = coinEmbed({
                    title: `${COIN} ${target.username}'s Balance`,
                    description: coins(user.coins),
                    color: COLORS.info,
                    balance: user.coins,
                    fields: [
                        { name: 'Rank', value: rank ? `#${rank} of ${board.length}` : 'Unranked', inline: true },
                        { name: 'Coinflips', value: `${fmt(user.stats.flipsWon)}W / ${fmt(user.stats.flipsLost)}L`, inline: true },
                        { name: 'Trivia', value: `${fmt(user.stats.triviaCorrect)} correct`, inline: true },
                    ],
                }).setThumbnail(target.displayAvatarURL());
                return interaction.reply({ embeds: [embed] });
            }

            if (sub === 'leaderboard') {
                const board = await getLeaderboard(client, guildId);
                const top = board.slice(0, 10);
                const rank = board.findIndex((r) => r.userId === interaction.user.id) + 1;
                const myCoins = board.find((r) => r.userId === interaction.user.id)?.coins ?? (await getUser(client, guildId, interaction.user.id)).coins;
                const lines = top.map((r, i) => `${MEDALS[i] ?? `**#${i + 1}**`} <@${r.userId}> ${COIN} **${fmt(r.coins)}**`);

                const embed = coinEmbed({
                    title: `${COIN} Coin Leaderboard`,
                    description: lines.length ? lines.join('\n') : 'Nobody has coins yet. Play `/trivia`, `/memory` or `/coinflip`!',
                    color: COLORS.info,
                }).setFooter({ text: `${rank ? `Your rank: #${rank}` : 'Not ranked yet'} • 🪙 Balance: ${fmt(myCoins)} coins` });
                return interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
            }

            // Admin only: add / remove
            if (!isAdmin(interaction)) return interaction.reply(ephemeral('❌ You need the **Manage Server** permission for that.'));
            const target = interaction.options.getUser('user');
            const amount = interaction.options.getInteger('amount');
            if (target.bot) return interaction.reply(ephemeral('🤖 Bots don\'t have coins.'));

            const balance = await addCoins(client, guildId, target.id, sub === 'add' ? amount : -amount);
            return interaction.reply({
                embeds: [coinEmbed({
                    title: sub === 'add' ? 'Coins added' : 'Coins removed',
                    description: `${sub === 'add' ? 'Gave' : 'Took'} ${coins(amount)} ${sub === 'add' ? 'to' : 'from'} ${target}.`,
                    color: sub === 'add' ? COLORS.win : COLORS.lose,
                    balance,
                })],
                allowedMentions: { parse: [] },
            });
        } catch (error) {
            logger.error('[Coins] /coins failed:', error);
            const payload = ephemeral('❌ Something went wrong. Please try again.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
