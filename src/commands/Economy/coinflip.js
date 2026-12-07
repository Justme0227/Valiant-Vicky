import { SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import {
    COIN,
    COLORS,
    coinEmbed,
    ephemeral,
    fmt,
    gameBlocker,
    getUser,
    parseAmount,
    trackGamble,
    updateUser,
} from '../../utils/coins.js';

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('coinflip')
        .setDescription('Flip a coin: double your bet or lose it')
        .setDMPermission(false)
        .addStringOption((o) => o
            .setName('amount')
            .setDescription('How many coins to bet (a number, "half" or "all")')
            .setRequired(true))
        .addStringOption((o) => o
            .setName('side')
            .setDescription('Heads or tails')
            .setRequired(true)
            .addChoices({ name: 'Heads', value: 'heads' }, { name: 'Tails', value: 'tails' })),

    async execute(interaction) {
        const client = interaction.client;
        const guildId = interaction.guildId;
        const userId = interaction.user.id;

        try {
            const blocked = gameBlocker(interaction);
            if (blocked) return interaction.reply(blocked);

            const side = interaction.options.getString('side');
            const current = await getUser(client, guildId, userId);
            const bet = parseAmount(interaction.options.getString('amount'), current.coins);

            if (bet === null) return interaction.reply(ephemeral('❌ Type a number like `100`, `2k`, `half` or `all`.'));
            if (bet < 1) return interaction.reply(ephemeral(current.coins < 1 ? `${COIN} You have no coins. Play \`/trivia\` or \`/memory\` to earn some!` : '❌ You must bet at least 1 coin.'));

            const landed = Math.random() < 0.5 ? 'heads' : 'tails';
            const won = landed === side;

            const result = await updateUser(client, guildId, userId, (d) => {
                if (bet > d.coins) return { noSave: true, tooMuch: true };
                d.coins += won ? bet : -bet;
                if (won) d.stats.flipsWon++; else d.stats.flipsLost++;
                trackGamble(d, bet, won ? bet : -bet);
                return {};
            });
            if (result.tooMuch) return interaction.reply(ephemeral(`❌ You only have ${COIN} **${fmt(result.data.coins)}** coins.`));

            const face = (s) => (s === 'heads' ? '👑 Heads' : '🦅 Tails');
            const title = `${COIN} ${face(landed)}`;
            const embed = coinEmbed({
                title,
                description: `You called **${face(side)}**, it landed **${face(landed)}**.\n\n${won ? `🎉 You win ${COIN} **${fmt(bet)}** coins!` : `💸 You lose ${COIN} **${fmt(bet)}** coins.`}`,
                color: won ? COLORS.win : COLORS.lose,
                balance: result.data.coins,
            });
            return interaction.reply({ embeds: [embed] });
        } catch (error) {
            logger.error('[Coins] /coinflip failed:', error);
            const payload = ephemeral('❌ Something went wrong. Your coins were not changed.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
