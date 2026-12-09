import { SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import {
    COIN,
    COLORS,
    coinEmbed,
    ephemeral,
    fmt,
    getUser,
    parseAmount,
    updateUser,
} from '../../utils/coins.js';

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('pay')
        .setDescription('Give some of your coins to another member')
        .setDMPermission(false)
        .addUserOption((o) => o.setName('user').setDescription('Who gets the coins').setRequired(true))
        .addStringOption((o) => o
            .setName('amount')
            .setDescription('How many coins to give (a number, "half" or "all")')
            .setRequired(true)),

    async execute(interaction) {
        const client = interaction.client;
        const guildId = interaction.guildId;
        const sender = interaction.user;

        try {
            const target = interaction.options.getUser('user');
            if (!target) return interaction.reply(ephemeral('❌ Mention who you want to pay, like `?pay @user 100`.'));
            if (target.bot) return interaction.reply(ephemeral('❌ Bots can’t hold coins.'));
            if (target.id === sender.id) return interaction.reply(ephemeral('❌ You can’t pay yourself.'));

            const current = await getUser(client, guildId, sender.id);
            const amount = parseAmount(interaction.options.getString('amount'), current.coins);
            if (amount === null) return interaction.reply(ephemeral('❌ Type a number like `100`, `2k`, `half` or `all`.'));
            if (amount < 1) return interaction.reply(ephemeral(current.coins < 1 ? `${COIN} You have no coins to give.` : '❌ You must give at least 1 coin.'));

            // Take the coins from the sender first (so they can never be spent twice)...
            const taken = await updateUser(client, guildId, sender.id, (d) => {
                if (amount > d.coins) return { noSave: true, tooMuch: true };
                d.coins -= amount;
                return {};
            });
            if (taken.tooMuch) return interaction.reply(ephemeral(`❌ You only have ${COIN} **${fmt(taken.data.coins)}** coins.`));

            // ...then give them to the receiver. If that fails, the sender gets the coins back.
            try {
                await updateUser(client, guildId, target.id, (d) => { d.coins += amount; });
            } catch (error) {
                await updateUser(client, guildId, sender.id, (d) => { d.coins += amount; }).catch(() => {});
                throw error;
            }

            const embed = coinEmbed({
                title: '🤝 Coins sent',
                description: `${sender} gave ${COIN} **${fmt(amount)}** coins to ${target}.`,
                color: COLORS.win,
                balance: taken.data.coins,
            });
            return interaction.reply({ embeds: [embed], allowedMentions: { users: [target.id] } });
        } catch (error) {
            logger.error('[Coins] /pay failed:', error);
            const payload = ephemeral('❌ Something went wrong. Your coins were not changed.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
