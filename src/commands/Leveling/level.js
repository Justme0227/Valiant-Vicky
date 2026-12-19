import { SlashCommandBuilder } from 'discord.js';
import { buildLevelCard } from '../../utils/levelCard.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';

export default {
    data: new SlashCommandBuilder()
        .setName('level')
        .setDescription('Check your level and XP, or another member\'s')
        .addUserOption((o) => o.setName('user').setDescription('Member to check (default: you)').setRequired(false))
        .setDMPermission(false),
    category: 'Leveling',

    async execute(interaction, config, client) {
        const target = interaction.options.getUser('user') || interaction.user;
        const member = await interaction.guild.members.fetch(target.id).catch(() => null);
        if (!member) {
            throw new TitanBotError(`User ${target.id} not in guild`, ErrorTypes.USER_INPUT, 'Could not find that member in this server.');
        }
        const card = await buildLevelCard(client, interaction.guild, member);
        return interaction.reply(card);
    },
};
