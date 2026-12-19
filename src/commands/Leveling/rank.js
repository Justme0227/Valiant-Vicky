import { SlashCommandBuilder } from 'discord.js';
import { buildLevelCard } from '../../utils/levelCard.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';

export default {
  data: new SlashCommandBuilder()
    .setName('rank')
    .setDescription("Check your or another user's rank and level")
    .addUserOption((option) => option.setName('user').setDescription('The user to check the rank of').setRequired(false))
    .setDMPermission(false),
  category: 'Leveling',

  async execute(interaction, config, client) {
    const target = interaction.options.getUser('user') || interaction.user;
    const member = await interaction.guild.members.fetch(target.id).catch(() => null);
    if (!member) {
      throw new TitanBotError(`User ${target.id} not in guild`, ErrorTypes.USER_INPUT, 'Could not find that member in this server.');
    }
    return interaction.reply(await buildLevelCard(client, interaction.guild, member));
  },
};
