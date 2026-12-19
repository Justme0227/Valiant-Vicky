import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { ephemeral } from '../../utils/coins.js';
import { buildInventory, loadInventory } from '../../utils/inventoryCard.js';

const IDLE_MS = 5 * 60_000;

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('inventory')
        .setDescription('See your coins, roles, rolls and game stats (only you can see it)')
        .setDMPermission(false),

    async execute(interaction) {
        try {
            const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const customId = `inv-${sid}-page`;
            const client = interaction.client;
            const data = await loadInventory(client, interaction.guild, interaction.user.id);

            const response = await interaction.reply({
                ...buildInventory({ ...data, page: 'overview', customId }),
                flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
                withResponse: true,
            });
            const message = response?.resource?.message ?? (await interaction.fetchReply());

            const collector = message.createMessageComponentCollector({
                filter: (i) => i.customId === customId && i.user.id === interaction.user.id,
                idle: IDLE_MS,
            });
            collector.on('collect', async (i) => {
                try {
                    await i.deferUpdate();
                    const fresh = await loadInventory(client, interaction.guild, interaction.user.id);
                    await interaction.editReply(buildInventory({ ...fresh, page: i.values[0], customId }));
                } catch (error) {
                    if (error?.code === 10062 || error?.code === 40060) return;
                    logger.error('[Coins] /inventory page failed:', error);
                }
            });
            collector.on('end', () => { interaction.editReply({ components: [] }).catch(() => {}); });
        } catch (error) {
            logger.error('[Coins] /inventory failed:', error);
            const payload = ephemeral('❌ Something went wrong. Please try again.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
