import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { RichEmbed } from '../../utils/richEmbed.js';
import { getUser } from '../../utils/coins.js';
import { getChessLeaderboard, rankTitle } from '../../utils/chessElo.js';
import { openChessGuide } from '../../utils/chessGuide.js';

const GOLD = 0xf1c40f;

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('chess')
        .setDescription('Chess: learn to play, see your Elo rating and the leaderboard (play with /duel game: Chess)')
        .setDMPermission(false)
        .addSubcommand((s) => s.setName('guide').setDescription('A short guide that teaches you chess from zero'))
        .addSubcommand((s) => s
            .setName('rating')
            .setDescription('Show a chess Elo rating')
            .addUserOption((o) => o.setName('user').setDescription('Whose rating (default: you)')))
        .addSubcommand((s) => s.setName('leaderboard').setDescription('The best chess players in this server')),

    async execute(interaction) {
        try {
            const sub = interaction.options.getSubcommand();
            if (sub === 'guide') return await openChessGuide(interaction);

            if (sub === 'rating') {
                const user = interaction.options.getUser('user') ?? interaction.user;
                if (user.bot) return await interaction.reply({ content: '❌ Bots don\'t play chess.', flags: MessageFlags.Ephemeral });
                const { chess: c } = await getUser(interaction.client, interaction.guildId, user.id);
                const embed = new RichEmbed()
                    .setColor(GOLD)
                    .setTitle(`♟️ ${user.username}'s chess rating`)
                    .setThumbnail(user.displayAvatarURL())
                    .setDescription(c.games ? `**${c.elo}** Elo · ${rankTitle(c.elo)}` : `**${c.elo}** Elo · ${rankTitle(c.elo)}\n*No rated games yet. Challenge someone with \`/duel game: Chess\`!*`)
                    .addFields(
                        { name: '🎮 Games', value: String(c.games), inline: true },
                        { name: '🏆 Wins', value: String(c.wins), inline: true },
                        { name: '💔 Losses', value: String(c.losses), inline: true },
                        { name: '🤝 Draws', value: String(c.draws), inline: true },
                        { name: '⭐ Peak', value: String(c.peak), inline: true },
                    );
                return await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
            }

            await interaction.deferReply();
            const rows = await getChessLeaderboard(interaction.client, interaction.guildId);
            const medals = ['🥇', '🥈', '🥉'];
            const lines = rows.slice(0, 15).map((r, n) => `${medals[n] ?? `\`${String(n + 1).padStart(2, '0')}\``} <@${r.userId}> · **${r.elo}** · ${r.wins}W ${r.losses}L ${r.draws}D`);
            const embed = new RichEmbed()
                .setColor(GOLD)
                .setTitle('♟️ Chess leaderboard')
                .setDescription(lines.length ? lines.join('\n') : 'Nobody has played a rated game yet. Start one with `/duel game: Chess`!');
            return await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
        } catch (error) {
            logger.error('[Chess] /chess failed:', error);
            const payload = { content: '❌ Something went wrong. Please try again.', flags: MessageFlags.Ephemeral };
            return (interaction.deferred ? interaction.editReply({ content: payload.content }) : interaction.replied ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
