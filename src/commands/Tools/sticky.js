import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ChannelType,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ActionRowBuilder,
    MessageFlags,
} from 'discord.js';
import { logger } from '../../utils/logger.js';
import {
    DEFAULT_DELAY_SEC,
    MIN_DELAY_SEC,
    MAX_DELAY_SEC,
    MAX_STICKIES_PER_GUILD,
    LIMITS,
    describeError,
    ensureGuildLoaded,
    getSticky,
    listGuildStickies,
    missingPermissions,
    upsertSticky,
    updateSticky,
    removeSticky,
} from '../../utils/stickyMessages.js';

const EPHEMERAL = MessageFlags.Ephemeral;
const CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

const trunc = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s) => s.replace(/\s+/g, ' ').trim();

function channelOption(o, description) {
    return o.setName('channel').setDescription(description).addChannelTypes(...CHANNEL_TYPES).setRequired(true);
}
function styleOption(o) {
    return o
        .setName('style')
        .setDescription('Plain message or embed')
        .addChoices({ name: 'Plain message', value: 'text' }, { name: 'Embed', value: 'embed' });
}
function delayOption(o) {
    return o
        .setName('delay')
        .setDescription(`Seconds of silence before it comes back (default ${DEFAULT_DELAY_SEC})`)
        .setMinValue(MIN_DELAY_SEC)
        .setMaxValue(MAX_DELAY_SEC);
}

/** Opens the text modal and waits for it. Returns the submit interaction, or null if dismissed. */
async function askText(interaction, { title, style, text, stickyTitle }) {
    const modalId = `sticky_modal_${interaction.id}`; // no ":" on purpose: the interaction router ignores it
    const max = style === 'embed' ? LIMITS.embed : LIMITS.text;

    const textInput = new TextInputBuilder()
        .setCustomId('text')
        .setLabel('Message text (emojis & markdown OK)')
        .setStyle(TextInputStyle.Paragraph)
        .setRequired(true)
        .setMaxLength(max)
        .setPlaceholder('Welcome! <:emoji:123456789012345678> 👑 Please read the rules.');
    if (text) textInput.setValue(text.slice(0, max));

    const rows = [new ActionRowBuilder().addComponents(textInput)];
    if (style === 'embed') {
        const titleInput = new TextInputBuilder()
            .setCustomId('title')
            .setLabel('Embed title (optional)')
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setMaxLength(LIMITS.title);
        if (stickyTitle) titleInput.setValue(stickyTitle.slice(0, LIMITS.title));
        rows.unshift(new ActionRowBuilder().addComponents(titleInput));
    }

    await interaction.showModal(new ModalBuilder().setCustomId(modalId).setTitle(title).addComponents(...rows));
    try {
        return await interaction.awaitModalSubmit({
            time: 10 * 60_000,
            filter: (i) => i.customId === modalId && i.user.id === interaction.user.id,
        });
    } catch {
        return null; // modal dismissed or timed out: nothing to do
    }
}

async function resolveChannel(interaction, option) {
    return interaction.guild.channels.cache.get(option.id) ?? (await interaction.guild.channels.fetch(option.id).catch(() => null));
}

async function handleSet(interaction) {
    const option = interaction.options.getChannel('channel', true);
    const style = interaction.options.getString('style') ?? 'text';
    const delaySec = interaction.options.getInteger('delay') ?? DEFAULT_DELAY_SEC;

    const channel = await resolveChannel(interaction, option);
    if (!channel?.isTextBased()) {
        return interaction.reply({ content: '❌ I can\'t see that channel.', flags: EPHEMERAL });
    }
    const missing = await missingPermissions(channel, style);
    if (missing.length) {
        return interaction.reply({ content: `❌ I need **${missing.join(', ')}** in ${channel} first.`, flags: EPHEMERAL });
    }

    const sub = await askText(interaction, { title: 'Sticky Message', style });
    if (!sub) return undefined;
    await sub.deferReply({ flags: EPHEMERAL });

    try {
        const text = sub.fields.getTextInputValue('text').trim();
        const title = style === 'embed' ? sub.fields.getTextInputValue('title').trim() || null : null;
        if (!text) return await sub.editReply({ content: '❌ The message can\'t be empty.' });

        await ensureGuildLoaded(interaction.client, interaction.guildId);
        if (!getSticky(channel.id) && listGuildStickies(interaction.guildId).length >= MAX_STICKIES_PER_GUILD) {
            return await sub.editReply({ content: `❌ This server already has ${MAX_STICKIES_PER_GUILD} sticky messages.` });
        }

        const result = await upsertSticky(interaction.client, {
            guildId: interaction.guildId,
            channelId: channel.id,
            style,
            title,
            text,
            delaySec,
        });

        const how = `It disappears when someone chats and comes back after **${delaySec}s** of silence.`;
        return await sub.editReply({
            content: result.ok
                ? `✅ Sticky message is live in ${channel}. ${how}`
                : `⚠️ Saved, but I couldn't post it right now: ${result.reason}\nIt will try again the next time someone chats in ${channel}.`,
        });
    } catch (error) {
        logger.error('sticky set failed:', error);
        return sub.editReply({ content: `❌ ${describeError(error)}` }).catch(() => {});
    }
}

async function handleEdit(interaction) {
    const option = interaction.options.getChannel('channel', true);
    await ensureGuildLoaded(interaction.client, interaction.guildId);
    const sticky = getSticky(option.id);
    if (!sticky) {
        return interaction.reply({ content: `❌ There's no sticky message in <#${option.id}>. Create one with \`/sticky set\`.`, flags: EPHEMERAL });
    }

    const style = interaction.options.getString('style') ?? sticky.style;
    const delaySec = interaction.options.getInteger('delay') ?? sticky.delaySec;

    const channel = await resolveChannel(interaction, option);
    if (channel?.isTextBased() && style !== sticky.style) {
        const missing = await missingPermissions(channel, style);
        if (missing.length) {
            return interaction.reply({ content: `❌ I need **${missing.join(', ')}** in ${channel} for that style.`, flags: EPHEMERAL });
        }
    }

    const sub = await askText(interaction, { title: 'Edit Sticky Message', style, text: sticky.text, stickyTitle: sticky.title });
    if (!sub) return undefined;
    await sub.deferReply({ flags: EPHEMERAL });

    try {
        const text = sub.fields.getTextInputValue('text').trim();
        const title = style === 'embed' ? sub.fields.getTextInputValue('title').trim() || null : null;
        if (!text) return await sub.editReply({ content: '❌ The message can\'t be empty. Nothing was changed.' });

        const live = getSticky(option.id);
        if (!live) return await sub.editReply({ content: '❌ That sticky message was removed while you were editing.' });

        const result = await updateSticky(interaction.client, live, { style, title, text, delaySec });
        const messages = {
            edited: `✅ Updated. The message in <#${option.id}> was edited in place.`,
            saved: `✅ Saved. People are chatting right now, so the new text appears when it comes back (after **${delaySec}s** of silence).`,
            posted: `✅ Saved and posted in <#${option.id}>.`,
        };
        return await sub.editReply({ content: result.ok ? messages[result.how] : `⚠️ Saved, but: ${result.reason}` });
    } catch (error) {
        logger.error('sticky edit failed:', error);
        return sub.editReply({ content: `❌ ${describeError(error)}` }).catch(() => {});
    }
}

async function handleRaid(interaction) {
    const option = interaction.options.getChannel('channel', true);
    const role = interaction.options.getRole('ping_role');
    const findRole = interaction.options.getRole('find_role');
    const alerts = interaction.options.getChannel('alert_channel');
    const requiredRoleIds = ['required_role', 'required_role_2'].map((n) => interaction.options.getRole(n)?.id)
        .filter((id) => id && id !== interaction.guildId);
    await interaction.deferReply({ flags: EPHEMERAL });
    await ensureGuildLoaded(interaction.client, interaction.guildId);
    const sticky = getSticky(option.id);
    if (!sticky) return interaction.editReply({ content: `❌ Make a sticky message in <#${option.id}> first with \`/sticky set\`, then run this again.` });

    if (!role) {
        const result = await updateSticky(interaction.client, sticky, { raid: null });
        return interaction.editReply({ content: result.ok ? `✅ Raid buttons removed from <#${option.id}>.` : `⚠️ Saved, but: ${result.reason}` });
    }
    if (role.id === interaction.guildId || findRole?.id === interaction.guildId) return interaction.editReply({ content: '❌ Pick a role other than @everyone.' });

    const alertChannelId = alerts?.id ?? option.id;
    const result = await updateSticky(interaction.client, sticky, { raid: { roleId: role.id, findRoleId: findRole?.id ?? null, alertChannelId, requiredRoleIds } });
    return interaction.editReply({
        content: result.ok
            ? `✅ Raid buttons added to the sticky in <#${option.id}>. Alerts go to <#${alertChannelId}> and ping <@&${role.id}>${findRole ? ` (raid finds ping <@&${findRole.id}>)` : ''}.${requiredRoleIds.length ? ` Only members with ${requiredRoleIds.map((id) => `<@&${id}>`).join(' **and** ')} can send them.` : ' Anyone can send them.'}`
            : `⚠️ Saved, but: ${result.reason}`,
        allowedMentions: { parse: [] },
    });
}

async function handleRemove(interaction) {
    const option = interaction.options.getChannel('channel', true);
    await interaction.deferReply({ flags: EPHEMERAL });
    await ensureGuildLoaded(interaction.client, interaction.guildId);
    const removed = await removeSticky(interaction.client, option.id);
    return interaction.editReply({
        content: removed ? `✅ Sticky message removed from <#${option.id}>.` : `❌ There's no sticky message in <#${option.id}>.`,
    });
}

async function handleList(interaction) {
    await interaction.deferReply({ flags: EPHEMERAL });
    await ensureGuildLoaded(interaction.client, interaction.guildId);
    const all = listGuildStickies(interaction.guildId);
    if (!all.length) return interaction.editReply({ content: 'No sticky messages yet. Create one with `/sticky set`.' });
    const lines = all.map(
        (s) => `<#${s.channelId}> · ${s.style === 'embed' ? 'embed' : 'plain'} · back after ${s.delaySec}s · \`${trunc(oneLine(s.text).replace(/`/g, "'"), 60)}\``,
    );
    return interaction.editReply({ content: trunc(`**Sticky messages**\n${lines.join('\n')}`, 1990) });
}

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('sticky')
        .setDescription('A message that steps aside while people chat, then comes back')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .addSubcommand((s) =>
            s
                .setName('set')
                .setDescription('Create (or replace) the sticky message in a channel')
                .addChannelOption((o) => channelOption(o, 'Channel for the sticky message'))
                .addStringOption(styleOption)
                .addIntegerOption(delayOption),
        )
        .addSubcommand((s) =>
            s
                .setName('edit')
                .setDescription('Change the text, style or delay of a sticky message')
                .addChannelOption((o) => channelOption(o, 'Channel whose sticky message you want to edit'))
                .addStringOption(styleOption)
                .addIntegerOption(delayOption),
        )
        .addSubcommand((s) =>
            s
                .setName('remove')
                .setDescription('Remove the sticky message from a channel')
                .addChannelOption((o) => channelOption(o, 'Channel to remove the sticky message from')),
        )
        .addSubcommand((s) =>
            s
                .setName('raid')
                .setDescription('Add "Being Raided" and "Raid Alert" buttons to a sticky message')
                .addChannelOption((o) => channelOption(o, 'Channel whose sticky gets the buttons'))
                .addRoleOption((o) => o.setName('ping_role').setDescription('Role to ping (leave empty to remove the buttons)'))
                .addRoleOption((o) => o.setName('find_role').setDescription('Different role for raid finds (optional)'))
                .addRoleOption((o) => o.setName('required_role').setDescription('Members need this role to press the buttons'))
                .addRoleOption((o) => o.setName('required_role_2').setDescription('Members also need this role to press the buttons'))
                .addChannelOption((o) => o.setName('alert_channel').setDescription('Where alerts are posted (default: same channel)').addChannelTypes(...CHANNEL_TYPES)),
        )
        .addSubcommand((s) => s.setName('list').setDescription('Show all sticky messages in this server')),

    async execute(interaction) {
        try {
            if (!interaction.guild) {
                return await interaction.reply({ content: '❌ This command only works in a server.', flags: EPHEMERAL });
            }
            switch (interaction.options.getSubcommand()) {
                case 'set': return await handleSet(interaction);
                case 'edit': return await handleEdit(interaction);
                case 'raid': return await handleRaid(interaction);
                case 'remove': return await handleRemove(interaction);
                case 'list': return await handleList(interaction);
                default: return await interaction.reply({ content: '❌ Unknown subcommand.', flags: EPHEMERAL });
            }
        } catch (error) {
            logger.error('sticky command failed:', error);
            const content = `❌ ${describeError(error)}`;
            try {
                if (interaction.deferred) await interaction.editReply({ content });
                else if (!interaction.replied) await interaction.reply({ content, flags: EPHEMERAL });
            } catch (secondary) {
                logger.warn('sticky could not report an error to the user:', secondary?.message ?? secondary);
            }
            return undefined;
        }
    },
};
