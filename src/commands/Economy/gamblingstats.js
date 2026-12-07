import { SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { COIN, COLORS, coinEmbed, ephemeral, fmt, getUser } from '../../utils/coins.js';

const pct = (won, lost, push = 0) => {
    const games = won + lost + push;
    return games ? `${Math.round((won / games) * 100)}%` : '–';
};
const signed = (n) => `${n >= 0 ? '+' : '−'}${fmt(Math.abs(n))}`;

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('gamblingstats')
        .setDescription('See how somebody has been doing at the games')
        .setDMPermission(false)
        .addUserOption((o) => o.setName('user').setDescription('Whose stats to see (default: you)')),

    async execute(interaction) {
        try {
            const target = interaction.options.getUser('user') ?? interaction.user;
            const data = await getUser(interaction.client, interaction.guildId, target.id);
            const s = data.stats;

            const embed = coinEmbed({
                title: `📊 ${target.username}'s stats`,
                color: s.profit >= 0 ? COLORS.win : COLORS.lose,
                balance: data.coins,
                fields: [
                    { name: '🎲 Coinflip', value: `✅ ${s.flipsWon} won · ❌ ${s.flipsLost} lost\n📈 ${pct(s.flipsWon, s.flipsLost)} win rate`, inline: true },
                    { name: '💣 Mines', value: `✅ ${s.minesWon} won · ❌ ${s.minesLost} lost\n📈 ${pct(s.minesWon, s.minesLost)} win rate`, inline: true },
                    { name: '🃏 Blackjack', value: `✅ ${s.bjWon} won · ❌ ${s.bjLost} lost · 🤝 ${s.bjPush} push\n📈 ${pct(s.bjWon, s.bjLost, s.bjPush)} win rate`, inline: true },
                    { name: '🧠 Trivia', value: `✅ ${s.triviaCorrect} right · ❌ ${s.triviaWrong} wrong\n📈 ${pct(s.triviaCorrect, s.triviaWrong)} correct`, inline: true },
                    { name: '🧩 Memory', value: `🏆 ${s.memoryWins} won · 💀 ${s.memoryLosses} lost\n📈 ${pct(s.memoryWins, s.memoryLosses)} win rate`, inline: true },
                    { name: '💰 Gambling total', value: `🎰 Wagered: ${COIN} **${fmt(s.wagered)}**\n${s.profit >= 0 ? '📈' : '📉'} Net: ${COIN} **${signed(s.profit)}**\n🏅 Biggest win: ${COIN} **${fmt(s.biggestWin)}**`, inline: false },
                ],
            });
            embed.setThumbnail?.(target.displayAvatarURL());
            return await interaction.reply({ embeds: [embed], allowedMentions: { parse: [] } });
        } catch (error) {
            logger.error('[Coins] /gamblingstats failed:', error);
            const payload = ephemeral('❌ Something went wrong. Please try again.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
