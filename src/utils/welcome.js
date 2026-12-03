import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { ErrorTypes, replyUserError } from '../../utils/errorHandler.js';
import { openWelcomeEditor } from '../../utils/welcomeEditor.js';

/**
 * /welcome setup — opens the interactive welcome editor.
 * All options are optional shortcuts that pre-fill the editor's draft;
 * nothing is saved until "Save Changes" is pressed in the editor.
 */
export default {
    data: new SlashCommandBuilder()
        .setName('welcome')
        .setDescription('Configure the welcome system')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addSubcommand(subcommand =>
            subcommand
                .setName('setup')
                .setDescription('Open the welcome message editor')
                .addChannelOption(option =>
                    option.setName('channel')
                        .setDescription('The channel to send welcome messages to')
                        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                        .setRequired(false))
                .addStringOption(option =>
                    option.setName('message')
                        .setDescription('Intro text. Variables: {user}, {username}, {displayName}, {server}, {memberCount}')
                        .setMaxLength(1000)
                        .setRequired(false))
                .addAttachmentOption(option =>
                    option.setName('image')
                        .setDescription('Banner image for the profile card (you can also upload it in the editor)')
                        .setRequired(false))
                .addBooleanOption(option =>
                    option.setName('ping')
                        .setDescription('Whether to ping the user in the welcome message')
                        .setRequired(false))),

    async execute(interaction) {
        if (!interaction.inGuild()) {
            return interaction.reply({ content: 'This command only works in a server.', flags: MessageFlags.Ephemeral });
        }

        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
            return replyUserError(interaction, { type: ErrorTypes.PERMISSION, message: 'You need the **Manage Server** permission to use `/welcome`.' });
        }

        const subcommand = interaction.options.getSubcommand();
        if (subcommand !== 'setup') return;

        try {
            await openWelcomeEditor(interaction, {
                channel: interaction.options.getChannel('channel'),
                message: interaction.options.getString('message'),
                attachment: interaction.options.getAttachment('image'),
                ping: interaction.options.getBoolean('ping'),
            });
        } catch (error) {
            logger.error(`[Welcome] Failed to open editor for guild ${interaction.guildId}:`, error);
            await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Could not open the welcome editor. Please try again.' });
        }
    },
};

