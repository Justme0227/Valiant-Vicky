import { getColor } from '../../config/bot.js';
import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, ActionRowBuilder, StringSelectMenuBuilder, StringSelectMenuOptionBuilder, RoleSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, ButtonBuilder, ButtonStyle, MessageFlags, ComponentType, EmbedBuilder, LabelBuilder, FileUploadBuilder, CheckboxBuilder, TextDisplayBuilder } from 'discord.js';
import { createEmbed, successEmbed, infoEmbed, warningEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { createError, TitanBotError, ErrorTypes, replyUserError } from '../../utils/errorHandler.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createReactionRoleMessage, hasDangerousPermissions, getAllReactionRoleMessages, deleteReactionRoleMessage } from '../../services/reactionRoleService.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import {
    getReactionRolePanelStatus,
    formatPanelStatusField,
} from '../../utils/panelStatus.js';
import { startDashboardSession } from '../../utils/dashboardSession.js';
import { getReactionRoleKey } from '../../utils/database/keys.js';
import { keepImage, pinImages } from '../../utils/imageStore.js';
import { createEmojiContext, resolveEmojis, sampleEmojiNames } from '../../utils/emojiResolver.js';

const DASHBOARD_EPHEMERAL = MessageFlags.Ephemeral;
const SELECT_OPTION_LABEL_LIMIT = 100;
const SELECT_OPTION_DESCRIPTION_LIMIT = 100;
const MAX_LAYERS = 10;
const DEFAULT_ROLE_EMOJI = '🎭';

function truncateText(value, maxLength) {
    const text = String(value ?? '');
    return text.length > maxLength ? text.substring(0, maxLength) : text;
}

/* ------------------------------------------------------------------ */
/* Panel design (embed layers, role list, dropdown)                    */
/* ------------------------------------------------------------------ */

function emptyLayer(overrides = {}) {
    return { title: '', description: '', color: null, footer: '', thumbnail: '', image: '', ...overrides };
}

function normaliseDesign(design = {}) {
    const embeds = Array.isArray(design.embeds) && design.embeds.length
        ? design.embeds.slice(0, MAX_LAYERS).map(l => emptyLayer(l))
        : [emptyLayer({ title: 'Reaction Roles', description: 'Select your roles using the menu below.' })];
    return {
        embeds,
        showRoleList: design.showRoleList !== false,
        showAllButtons: design.showAllButtons !== false,
        roleListTitle: design.roleListTitle || 'Available Roles',
        roleListFormat: design.roleListFormat || '• {role}',
        placeholder: design.placeholder || 'Select your roles',
        roleOptions: design.roleOptions && typeof design.roleOptions === 'object' ? { ...design.roleOptions } : {},
    };
}

/** Builds a design from an old panel message that was created before the designer existed. */
function deriveDesign(discordMsg, fallbackEmbed = null) {
    const source = discordMsg?.embeds?.length ? discordMsg.embeds : (fallbackEmbed ? [fallbackEmbed] : []);
    if (!source.length) return normaliseDesign();
    return normaliseDesign({
        embeds: source.map(e => emptyLayer({
            title: e.title ?? '',
            description: e.description ?? '',
            color: e.color ?? null,
            footer: e.footer?.text ?? '',
            thumbnail: e.thumbnail?.url ?? '',
            image: e.image?.url ?? '',
        })),
        showRoleList: source.some(e => e.fields?.some(f => f.name === 'Available Roles')),
    });
}

async function loadDesign(client, guildId, panelData, discordMsg, fallbackEmbed = null) {
    if (panelData.design) return normaliseDesign(panelData.design);
    try {
        if (typeof client.db?.get === 'function') {
            const stored = await client.db.get(getReactionRoleKey(guildId, panelData.messageId));
            if (stored?.design) {
                panelData.design = stored.design;
                return normaliseDesign(stored.design);
            }
        }
    } catch {
        // fall through to deriving from the message
    }
    return deriveDesign(discordMsg, fallbackEmbed);
}

/** Saves panelData (roles + design) without losing anything else the service stored. */
async function persistPanel(client, guildId, panelData) {
    const key = getReactionRoleKey(guildId, panelData.messageId);
    let stored = null;
    try {
        if (typeof client.db?.get === 'function') stored = await client.db.get(key);
    } catch {
        stored = null;
    }
    const base = stored && typeof stored === 'object' && Array.isArray(stored.roles) ? stored : {};
    const merged = { ...base, ...panelData };
    await client.db.set(key, merged);
    Object.assign(panelData, merged);
}

/** Turns what the user typed into a select-menu emoji. Returns undefined for "not an emoji". */
function parseOptionEmoji(raw, ctx) {
    const value = String(raw ?? '').trim();
    if (!value) return null;
    const { text } = resolveEmojis(value, ctx);
    const custom = text.match(/^<(a?):([A-Za-z0-9_~]{2,32}):(\d{17,21})>$/);
    if (custom) return { id: custom[3], name: custom[2], animated: custom[1] === 'a', text };
    if (!/\s/.test(text) && text.length <= 16 && /^(\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]️?⃣)/u.test(text)) {
        return { name: text, text };
    }
    return undefined;
}

function roleOptionFor(design, role, ctx) {
    const opt = design.roleOptions[role.id] || {};
    let emoji = null;
    if (opt.emoji !== 'none') {
        emoji = parseOptionEmoji(opt.emoji || DEFAULT_ROLE_EMOJI, ctx) || parseOptionEmoji(DEFAULT_ROLE_EMOJI, ctx);
    }
    return {
        label: truncateText(opt.label || role.name, SELECT_OPTION_LABEL_LIMIT),
        description: truncateText(opt.description || `Add/remove the ${role.name} role`, SELECT_OPTION_DESCRIPTION_LIMIT),
        emoji,
    };
}

function layerHasContent(layer) {
    return Boolean(layer.title || layer.description || layer.image || layer.thumbnail || layer.footer);
}

/**
 * Builds the public panel message from the design.
 * @returns {{ embeds: EmbedBuilder[], components: ActionRowBuilder[], warnings: string[], chars: number }}
 */
async function buildPanelPayload(guild, panelData, design, { disabled = false } = {}) {
    const ctx = await createEmojiContext(guild.client, guild);
    const warnings = [];
    let chars = 0;
    const res = (text, where, customAllowed = true) => {
        const r = resolveEmojis(text, ctx, { where, customAllowed });
        warnings.push(...r.warnings);
        return r.text;
    };

    const roles = (panelData.roles || []).map(id => guild.roles.cache.get(id)).filter(Boolean);

    const embeds = design.embeds.map((layer, i) => {
        const where = `layer ${i + 1}`;
        const embed = new EmbedBuilder().setColor(layer.color ?? getColor('info'));
        if (layer.title) {
            const t = truncateText(res(layer.title, where), 256);
            embed.setTitle(t);
            chars += t.length;
        }
        if (layer.description) {
            const d = truncateText(res(layer.description, where), 4096);
            embed.setDescription(d);
            chars += d.length;
        }
        if (layer.footer) {
            const f = truncateText(res(layer.footer, `${where} footer`, false), 2048);
            embed.setFooter({ text: f });
            chars += f.length;
        }
        if (layer.thumbnail) embed.setThumbnail(layer.thumbnail);
        if (layer.image) embed.setImage(layer.image);
        return embed;
    });

    if (design.showRoleList && roles.length) {
        const lines = roles.map(role => {
            const opt = roleOptionFor(design, role, ctx);
            return design.roleListFormat
                .replaceAll('{role}', role.toString())
                .replaceAll('{name}', role.name)
                .replaceAll('{emoji}', opt.emoji?.text ?? '');
        });
        const name = truncateText(res(design.roleListTitle, 'role list title'), 256) || 'Available Roles';
        let value = res(lines.join('\n'), 'role list');
        if (value.length > 1024) value = `${value.slice(0, 1020)}…`;
        if (!value.trim()) value = '​';
        embeds[embeds.length - 1].addFields({ name, value });
        chars += name.length + value.length;
    }

    // Discord rejects completely empty embeds.
    embeds.forEach((embed, i) => {
        const hasField = embed.data.fields?.length;
        if (!layerHasContent(design.embeds[i]) && !hasField) embed.setDescription('​');
    });

    const components = [];
    if (roles.length) {
        components.push(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
                .setCustomId('reaction_roles')
                .setPlaceholder(truncateText(design.placeholder, 150) || 'Select your roles')
                .setMinValues(0)
                .setMaxValues(roles.length)
                .setDisabled(disabled)
                .addOptions(roles.map(role => {
                    const opt = roleOptionFor(design, role, ctx);
                    const o = { label: opt.label, description: opt.description, value: role.id };
                    if (opt.emoji) o.emoji = opt.emoji.id ? { id: opt.emoji.id, name: opt.emoji.name, animated: opt.emoji.animated } : { name: opt.emoji.name };
                    return o;
                })),
        ));
        if (design.showAllButtons) {
            components.push(new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId('rr_all_add').setLabel('Get All Roles').setEmoji('✅').setStyle(ButtonStyle.Success).setDisabled(disabled),
                new ButtonBuilder().setCustomId('rr_all_remove').setLabel('Remove All Roles').setEmoji('❌').setStyle(ButtonStyle.Danger).setDisabled(disabled),
            ));
        }
    }

    const { files, missing } = await pinImages(guild.client, embeds);
    if (missing.length) warnings.push('Some images could not be loaded. Upload them again with **Images**.');

    return { embeds, files, missing, components, warnings: [...new Set(warnings)], chars };
}

/* ------------------------------------------------------------------ */

export default {
    data: new SlashCommandBuilder()
        .setName('reactroles')
        .setDescription('Manage reaction role assignments')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addSubcommand(subcommand =>
            subcommand
                .setName('setup')
                .setDescription('Set up a new reaction role panel')
                .addChannelOption(option =>
                    option.setName('channel')
                        .setDescription('The channel to send the reaction role message to')
                        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                        .setRequired(true)
                )
                .addStringOption(option =>
                    option.setName('title')
                        .setDescription('Title for the reaction role panel')
                        .setRequired(true)
                )
                .addStringOption(option =>
                    option.setName('description')
                        .setDescription('Description for the reaction role panel')
                        .setRequired(true)
                )
                .addRoleOption(option =>
                    option.setName('role1')
                        .setDescription('First role to add')
                        .setRequired(true)
                )
                .addRoleOption(option =>
                    option.setName('role2')
                        .setDescription('Second role to add')
                        .setRequired(false)
                )
                .addRoleOption(option =>
                    option.setName('role3')
                        .setDescription('Third role to add')
                        .setRequired(false)
                )
                .addRoleOption(option =>
                    option.setName('role4')
                        .setDescription('Fourth role to add')
                        .setRequired(false)
                )
                .addRoleOption(option =>
                    option.setName('role5')
                        .setDescription('Fifth role to add')
                        .setRequired(false)
                )
        )
        .addSubcommand(subcommand =>
            subcommand
                .setName('dashboard')
                .setDescription('Manage and configure your reaction role panels')
                .addStringOption(option =>
                    option
                        .setName('panel')
                        .setDescription('Select a reaction role panel to manage')
                        .setRequired(false)
                        .setAutocomplete(true)
                )
        ),

    async execute(interaction) {
        const subcommand = interaction.options.getSubcommand();

        if (subcommand === 'setup') {
            await handleSetup(interaction);
        } else if (subcommand === 'dashboard') {
            const selectedPanelId = interaction.options.getString('panel');
            await handleDashboard(interaction, selectedPanelId);
        }
    },

    async autocomplete(interaction) {
        if (interaction.commandName !== 'reactroles') return;
        if (interaction.options.getSubcommand() !== 'dashboard') return;

        // Autocomplete must respond within 3s. Build choices from stored panel data and
        // cached channels/messages only — no network fetches — to avoid DiscordAPIError 10062.
        try {
            const guildId = interaction.guild.id;
            const client = interaction.client;
            const guild = interaction.guild;

            let panels;
            try {
                panels = await getAllReactionRoleMessages(client, guildId);
            } catch {
                await interaction.respond([]).catch(() => {});
                return;
            }

            if (!panels?.length) {
                await interaction.respond([]).catch(() => {});
                return;
            }

            const choices = [];
            for (const panel of panels) {
                if (!panel.messageId || !panel.channelId) continue;

                const channel = guild.channels.cache.get(panel.channelId);
                if (!channel) continue;

                const cachedTitle = panel.design?.embeds?.[0]?.title || channel.messages?.cache?.get(panel.messageId)?.embeds?.[0]?.title;
                const roleCount = Array.isArray(panel.roles) ? panel.roles.length : 0;
                const label = cachedTitle
                    ? `${cachedTitle} (#${channel.name})`
                    : `#${channel.name} · ${roleCount} role${roleCount === 1 ? '' : 's'}`;

                choices.push({ name: label.substring(0, 100), value: panel.messageId });
                if (choices.length >= 25) break;
            }

            await interaction.respond(choices).catch(() => {});
        } catch {
            await interaction.respond([]).catch(() => {});
        }
    }
};

async function handleSetup(interaction) {
    const deferSuccess = await InteractionHelper.safeDefer(interaction);
    if (!deferSuccess) return;

    logger.info(`Reaction role setup initiated by ${interaction.user.tag} in guild ${interaction.guild.name}`);

    const channel = interaction.options.getChannel('channel');
    const title = interaction.options.getString('title');
    const description = interaction.options.getString('description');

    if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement) {
        throw createError(
            `Invalid channel type: ${channel.type}`,
            ErrorTypes.VALIDATION,
            'Please select a text or announcement channel.',
            { channelType: channel.type }
        );
    }

    if (!interaction.guild.members.me.permissions.has(PermissionFlagsBits.ManageRoles)) {
        throw createError(
            'Bot missing ManageRoles permission',
            ErrorTypes.PERMISSION,
            'I need the "Manage Roles" permission to set up reaction roles.',
            { permission: 'ManageRoles' }
        );
    }

    if (!channel.permissionsFor(interaction.guild.members.me).has(PermissionFlagsBits.SendMessages)) {
        throw createError(
            `Bot cannot send messages in ${channel.name}`,
            ErrorTypes.PERMISSION,
            `I don't have permission to send messages in ${channel}.`,
            { channelId: channel.id }
        );
    }

    const existingPanels = await getAllReactionRoleMessages(interaction.client, interaction.guildId);
    if (existingPanels && existingPanels.length >= 5) {
        throw createError(
            'Panel limit reached',
            ErrorTypes.VALIDATION,
            'Your guild has reached the maximum of 5 reaction role panels. Delete an existing panel to create a new one.',
            { maxPanels: 5, currentPanels: existingPanels.length }
        );
    }

    const roles = [];
    const roleValidationErrors = [];
    const seenRoleIds = new Set();

    for (let i = 1; i <= 5; i++) {
        const role = interaction.options.getRole(`role${i}`);
        if (role) {
            if (seenRoleIds.has(role.id)) {
                roleValidationErrors.push(`**${role.name}** - This role was selected more than once`);
                continue;
            }

            if (role.position >= interaction.guild.members.me.roles.highest.position) {
                roleValidationErrors.push(`**${role.name}** - My bot's role is positioned lower than this role in your server's role hierarchy and cannot assign it`);
                continue;
            }

            if (hasDangerousPermissions(role)) {
                roleValidationErrors.push(`**${role.name}** - This role has dangerous permissions (Administrator, Manage Server, etc.)`);
                continue;
            }

            if (role.managed) {
                roleValidationErrors.push(`**${role.name}** - This is a managed role (integration/bot role)`);
                continue;
            }

            if (role.id === interaction.guild.id) {
                roleValidationErrors.push(`**${role.name}** - Cannot use the @everyone role`);
                continue;
            }

            seenRoleIds.add(role.id);
            roles.push(role);
        }
    }

    if (roleValidationErrors.length > 0) {
        const errorMsg = `The following roles cannot be added:\n${roleValidationErrors.join('\n')}`;

        if (roles.length === 0) {
            throw createError(
                'No valid roles provided',
                ErrorTypes.VALIDATION,
                errorMsg,
                { errors: roleValidationErrors }
            );
        }

        await interaction.followUp({
            embeds: [warningEmbed('Role Validation Warning', errorMsg)],
            flags: MessageFlags.Ephemeral
        });
    }

    if (roles.length < 1) {
        throw createError(
            'No roles provided',
            ErrorTypes.VALIDATION,
            'You must provide at least one valid role.',
            {}
        );
    }

    const roleIds = roles.map(role => role.id);
    const design = normaliseDesign({
        embeds: [emptyLayer({ title, description, footer: 'Select roles from the dropdown menu below' })],
    });
    const payload = await buildPanelPayload(interaction.guild, { roles: roleIds }, design);

    const message = await channel.send({
        embeds: payload.embeds,
        files: payload.files,
        components: payload.components
    });

    try {
        await createReactionRoleMessage(
            interaction.client,
            interaction.guildId,
            channel.id,
            message.id,
            roleIds
        );
    } catch (saveError) {
        // The panel is already posted but its data failed to persist, so the dropdown
        // would not work. Remove the orphaned message before surfacing the error.
        await message.delete().catch(() => {});
        throw saveError;
    }

    try {
        await persistPanel(interaction.client, interaction.guildId, {
            channelId: channel.id,
            messageId: message.id,
            roles: roleIds,
            design,
        });
    } catch (designError) {
        logger.warn('Could not save reaction role panel design:', designError.message);
    }

    logger.info(`Reaction role message created: ${message.id} with ${roles.length} roles by ${interaction.user.tag}`);

    try {
        await logEvent({
            client: interaction.client,
            guildId: interaction.guildId,
            eventType: EVENT_TYPES.REACTION_ROLE_CREATE,
            data: {
                description: `Reaction role panel created by ${interaction.user.tag}`,
                userId: interaction.user.id,
                channelId: channel.id,
                fields: [
                    {
                        name: 'Title',
                        value: title,
                        inline: false
                    },
                    {
                        name: 'Channel',
                        value: channel.toString(),
                        inline: true
                    },
                    {
                        name: 'Roles',
                        value: `${roles.length} roles`,
                        inline: true
                    },
                    {
                        name: 'Role List',
                        value: roles.map(r => r.toString()).join(','),
                        inline: false
                    },
                    {
                        name: 'Message Link',
                        value: message.url,
                        inline: false
                    }
                ]
            }
        });
    } catch (logError) {
        logger.warn('Failed to log reaction role creation:', logError);
    }

    await InteractionHelper.safeEditReply(interaction, {
        embeds: [successEmbed('Success', `✅ Reaction role panel created in ${channel}!\n\n${message.url}\n\nUse \`/reactroles dashboard\` → **Design Panel** to add embed layers, images, dropdown emojis and edit the Available Roles list.`)]
    });
}

async function fetchPanelDiscordMessage(guild, panelData) {
    try {
        const channel = guild.channels.cache.get(panelData.channelId);
        if (!channel) return null;
        return await channel.messages.fetch(panelData.messageId).catch(() => null);
    } catch {
        return null;
    }
}

async function rebuildLivePanelMessage(guild, panelData) {
    try {
        const channel = guild.channels.cache.get(panelData.channelId);
        if (!channel) return;
        const msg = await channel.messages.fetch(panelData.messageId).catch(() => null);
        if (!msg) return;

        const design = await loadDesign(guild.client, guild.id, panelData, msg);
        const payload = await buildPanelPayload(guild, panelData, design);
        if (!payload.components.length) return;

        await msg.edit({ embeds: payload.embeds, files: payload.files, attachments: [], components: payload.components });
    } catch (error) {
        logger.warn('Could not rebuild live reaction role panel:', error.message);
    }
}

/** Re-attaches images on posted panels that still only link to them (done once per panel). */
export async function repairReactionRoleImages(client, guild) {
    for (const panel of await getAllReactionRoleMessages(client, guild.id)) {
        const layers = panel.design?.embeds ?? [];
        if (!layers.some((l) => l.image || l.thumbnail)) continue;
        const done = `imgfix:${panel.messageId}`;
        if (await client.db.get(done)) continue;
        const msg = await guild.channels.cache.get(panel.channelId)?.messages.fetch(panel.messageId).catch(() => null);
        if (!msg) continue;
        const payload = await buildPanelPayload(guild, panel, normaliseDesign(panel.design));
        if (payload.missing.length || !payload.components.length || !payload.files.length) continue;
        await msg.edit({ embeds: payload.embeds, files: payload.files, attachments: [], components: payload.components });
        await client.db.set(done, true);
    }
}

async function showPanelDashboard(interaction, panelData, discordMsg, guildId, guild, client, panelStatus = null) {
    if (!panelStatus && client) {
        panelStatus = await getReactionRolePanelStatus(client, guild, panelData);
        if (panelStatus.recoveredId) {
            await migrateReactionRoleMessageId(client, guildId, panelData, panelStatus.recoveredId);
            discordMsg = panelStatus.message || discordMsg;
        }
    }

    const payload = buildReactionRoleDashboardPayload(panelData, discordMsg, guildId, guild, panelStatus);
    await InteractionHelper.safeEditReply(interaction, { ...payload, flags: DASHBOARD_EPHEMERAL });
}

function buildReactionRoleDashboardPayload(panelData, discordMsg, guildId, guild, panelStatus = null) {
    const channel = guild.channels.cache.get(panelData.channelId);
    const title = panelData.design?.embeds?.[0]?.title || discordMsg?.embeds?.[0]?.title || 'Untitled Panel';
    const roleList =
        panelData.roles.length > 0
            ? panelData.roles.map(id => `<@&${id}>`).join(',')
            : '`None`';

    const showRepost = panelStatus?.exists === false && panelStatus?.reason === 'panel_deleted';

    const embed = new EmbedBuilder()
        .setTitle('Reaction Roles Dashboard')
        .setDescription(
            `**Title:** ${title}\n\nSelect an option below to modify a setting.${discordMsg ? `\n[Click Here to View Panel](${discordMsg.url})` : ''}`,
        )
        .setColor(getColor('info'))
        .addFields(
            { name: 'Panel Status', value: formatPanelStatusField(panelStatus), inline: false },
            { name: 'Channel', value: channel ? `<#${channel.id}>` : '`Not found`', inline: true },
            { name: 'Roles', value: `\`${panelData.roles.length} / 25\``, inline: true },
            { name: '​', value: '​', inline: true },
            { name: 'Role List', value: roleList, inline: false },
        )
        .setFooter({ text: 'Dashboard closes after 10 minutes of inactivity' })
        .setTimestamp();

    const buttons = [];

    if (showRepost) {
        buttons.push(
            new ButtonBuilder()
                .setCustomId(`rr_repost_${guildId}`)
                .setLabel('Repost Panel')
                .setStyle(ButtonStyle.Primary)
                .setEmoji('📌'),
        );
    }

    buttons.push(
        new ButtonBuilder()
            .setCustomId(`rr_design_${guildId}`)
            .setLabel('Design Panel')
            .setStyle(ButtonStyle.Primary)
            .setEmoji('🎨'),
        new ButtonBuilder()
            .setCustomId(`rr_delete_${guildId}`)
            .setLabel('Delete Panel')
            .setStyle(ButtonStyle.Danger)
            .setEmoji('🗑️'),
    );

    const optionsSelect = new StringSelectMenuBuilder()
        .setCustomId(`rr_opts_${guildId}`)
        .setPlaceholder('Select an action...')
        .addOptions(
            new StringSelectMenuOptionBuilder()
                .setLabel('Add Roles')
                .setDescription('Add one or more roles to this panel (up to 25 total)')
                .setValue('add_role')
                .setEmoji('➕'),
            ...(panelData.roles.length > 0
                ? [
                      new StringSelectMenuOptionBuilder()
                          .setLabel('Remove Roles')
                          .setDescription('Remove one or more roles from this panel')
                          .setValue('remove_role')
                          .setEmoji('➖'),
                  ]
                : []),
        );

    return {
        embeds: [embed],
        components: [
            new ActionRowBuilder().addComponents(buttons),
            new ActionRowBuilder().addComponents(optionsSelect),
        ],
    };
}

async function migrateReactionRoleMessageId(client, guildId, panelData, newMessageId) {
    if (!newMessageId || panelData.messageId === newMessageId) return;
    const oldKey = getReactionRoleKey(guildId, panelData.messageId);
    panelData.messageId = newMessageId;
    await client.db.set(getReactionRoleKey(guildId, newMessageId), panelData);
    await client.db.delete(oldKey).catch(() => {});
}

async function repostReactionRolePanel(guild, panelData, client, guildId, fallbackEmbed = null) {
    const channel = await guild.channels.fetch(panelData.channelId).catch(() => null);
    if (!channel) {
        throw createError(
            'Panel channel missing',
            ErrorTypes.CONFIGURATION,
            'The configured panel channel no longer exists.',
        );
    }

    const roleObjects = panelData.roles.map(id => guild.roles.cache.get(id)).filter(Boolean);
    if (roleObjects.length === 0) {
        throw createError(
            'No valid roles',
            ErrorTypes.VALIDATION,
            'This panel has no valid roles left to repost.',
        );
    }

    const design = await loadDesign(client, guildId, panelData, null, fallbackEmbed);
    panelData.design = design;
    const payload = await buildPanelPayload(guild, panelData, design);

    const sent = await channel.send({ embeds: payload.embeds, files: payload.files, components: payload.components });
    await migrateReactionRoleMessageId(client, guildId, panelData, sent.id);
    return sent;
}

async function handleDashboard(interaction, selectedPanelId) {
    const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: DASHBOARD_EPHEMERAL });
    if (!deferSuccess) return;

    const client = interaction.client;
    const guildId = interaction.guild.id;
    const guild = interaction.guild;

    const panels = await getAllReactionRoleMessages(client, guildId);
    if (!panels?.length) {
        throw createError(
            'No panels',
            ErrorTypes.CONFIGURATION,
            'No reaction role panels found. Use `/reactroles setup` first.',
        );
    }

    let panelData = selectedPanelId ? panels.find(p => p.messageId === selectedPanelId) : null;
    if (!panelData) {
        if (panels.length === 1) {
            panelData = panels[0];
        } else {
            throw createError(
                'Panel required',
                ErrorTypes.VALIDATION,
                'Multiple panels exist. Choose one using the **panel** option.',
            );
        }
    }

    let panelStatus = await getReactionRolePanelStatus(client, guild, panelData);
    if (panelStatus.recoveredId) {
        await migrateReactionRoleMessageId(client, guildId, panelData, panelStatus.recoveredId);
        panelStatus = await getReactionRolePanelStatus(client, guild, panelData);
    }

    const discordMsg = panelStatus.message || (await fetchPanelDiscordMessage(guild, panelData));
    const payload = buildReactionRoleDashboardPayload(panelData, discordMsg, guildId, guild, panelStatus);

    await startDashboardSession({
        interaction,
        ...payload,
        flags: DASHBOARD_EPHEMERAL,
        selectMenuId: `rr_opts_${guildId}`,
        buttonMatcher: (customId) =>
            customId === `rr_design_${guildId}` ||
            customId === `rr_delete_${guildId}` ||
            customId === `rr_repost_${guildId}`,
        onSelect: async (selectInteraction) => {
            const selectedOption = selectInteraction.values[0];
            if (selectedOption === 'add_role') {
                await handleAddRole(selectInteraction, interaction, panelData, guildId, guild, client);
            } else if (selectedOption === 'remove_role') {
                await handleRemoveRole(selectInteraction, interaction, panelData, panels, guildId, guild, client);
            }
        },
        onButton: async (btnInteraction) => {
            if (btnInteraction.customId === `rr_repost_${guildId}`) {
                await btnInteraction.deferUpdate();
                const fallbackEmbed = discordMsg?.embeds?.[0];
                const newMsg = await repostReactionRolePanel(
                    guild,
                    panelData,
                    client,
                    guildId,
                    fallbackEmbed,
                );
                await btnInteraction.followUp({
                    embeds: [successEmbed('Panel Reposted', `Reaction role panel restored in ${newMsg.channel}.`)],
                    flags: MessageFlags.Ephemeral,
                });
                await showPanelDashboard(
                    interaction,
                    panelData,
                    newMsg,
                    guildId,
                    guild,
                    client,
                    { exists: true, message: newMsg },
                );
                return;
            }

            if (btnInteraction.customId === `rr_design_${guildId}`) {
                await openPanelDesigner(btnInteraction, interaction, panelData, guildId, guild, client);
                return;
            }

            if (btnInteraction.customId === `rr_delete_${guildId}`) {
                await handleDeletePanel(btnInteraction, interaction, panelData, panels, guildId, guild, client);
            }
        },
    });
}

/* ------------------------------------------------------------------ */
/* Panel designer                                                      */
/* ------------------------------------------------------------------ */

const isUrl = (v) => /^https?:\/\/\S+$/i.test(v);
const ignorable = (e) => e?.code === 10062 || e?.code === 40060;

function textInput(id, { style = TextInputStyle.Short, value = '', max = 100, placeholder = '', required = false } = {}) {
    const input = new TextInputBuilder()
        .setCustomId(id)
        .setStyle(style)
        .setRequired(required)
        .setMaxLength(max);
    if (value) input.setValue(String(value).slice(0, max));
    if (placeholder) input.setPlaceholder(placeholder.slice(0, 100));
    return input;
}

function label(text, component, description = '') {
    const l = new LabelBuilder().setLabel(text);
    if (description) l.setDescription(description);
    if (component instanceof CheckboxBuilder) l.setCheckboxComponent(component);
    else l.setTextInputComponent(component);
    return l;
}

async function openPanelDesigner(btn, rootInteraction, panelData, guildId, guild, client) {
    // Answer Discord straight away (it only waits 3 seconds), then load everything.
    await btn.deferReply({ flags: MessageFlags.Ephemeral });
    const liveMsg = await fetchPanelDiscordMessage(guild, panelData);
    const draft = normaliseDesign(structuredClone(await loadDesign(client, guildId, panelData, liveMsg)));
    const ctx = await createEmojiContext(client, guild);
    const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const id = (action) => `rrd_${sid}_${action}`;
    let active = 0;
    let notice = '';
    let modalCount = 0;

    const roles = () => panelData.roles.map(rid => guild.roles.cache.get(rid)).filter(Boolean);

    const view = () => {
        const layer = draft.embeds[active];
        const short = (t, n = 120) => (t ? truncateText(t.replace(/\n/g, ' '), n) + (t.length > n ? '…' : '') : '*empty*');
        const roleLines = roles().map(r => {
            const o = roleOptionFor(draft, r, ctx);
            return `${o.emoji?.text ?? '▫️'} **${o.label}**`;
        });

        const embed = new EmbedBuilder()
            .setTitle('🎨 Reaction Role Panel Designer')
            .setColor(getColor('info'))
            .setDescription(
                `Editing **Layer ${active + 1} of ${draft.embeds.length}**. Pick another layer or add one with the first menu.\n` +
                'Changes are only applied when you press **Save & Apply**.' +
                (notice ? `\n\n${notice}` : ''),
            )
            .addFields(
                { name: 'Title', value: short(layer.title, 200), inline: false },
                { name: 'Description', value: short(layer.description), inline: false },
                { name: 'Small image', value: layer.thumbnail ? '✅ set' : '—', inline: true },
                { name: 'Large image', value: layer.image ? '✅ set' : '—', inline: true },
                { name: 'Color', value: layer.color != null ? `#${layer.color.toString(16).padStart(6, '0')}` : 'default', inline: true },
                { name: 'Get All / Remove All buttons', value: draft.showAllButtons ? '✅ Shown' : '❌ Hidden', inline: false },
                { name: 'Available Roles list', value: draft.showRoleList ? `✅ Shown as **${truncateText(draft.roleListTitle, 100)}** (on the last layer)` : '❌ Hidden', inline: false },
                { name: 'Dropdown', value: truncateText(`Placeholder: *${draft.placeholder}*\n${roleLines.join('\n') || 'No roles'}`, 1024), inline: false },
            )
            .setFooter({ text: 'Closes after 10 minutes of inactivity' });

        const layerSelect = new StringSelectMenuBuilder()
            .setCustomId(id('layer'))
            .setPlaceholder('Choose an embed layer to edit')
            .addOptions(draft.embeds.map((l, i) => ({
                label: truncateText(`Layer ${i + 1}: ${l.title || l.description || '(empty)'}`, 100),
                value: `l_${i}`,
                default: i === active,
            })));
        if (draft.embeds.length < MAX_LAYERS) {
            layerSelect.addOptions({ label: '➕ Add another embed layer', value: 'add', description: `Up to ${MAX_LAYERS} layers` });
        }

        const rows = [new ActionRowBuilder().addComponents(layerSelect)];

        const roleList = roles().slice(0, 25);
        if (roleList.length) {
            rows.push(new ActionRowBuilder().addComponents(
                new StringSelectMenuBuilder()
                    .setCustomId(id('role'))
                    .setPlaceholder('Pick a dropdown option to change its emoji / text')
                    .addOptions(roleList.map(r => {
                        const o = roleOptionFor(draft, r, ctx);
                        const opt = { label: o.label, value: r.id, description: truncateText(`Role: ${r.name}`, 100) };
                        if (o.emoji) opt.emoji = o.emoji.id ? { id: o.emoji.id, name: o.emoji.name, animated: o.emoji.animated } : { name: o.emoji.name };
                        return opt;
                    })),
            ));
        }

        rows.push(new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(id('text')).setLabel('Edit Text').setEmoji('📝').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId(id('images')).setLabel('Images').setEmoji('🖼️').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId(id('rolelist')).setLabel('Roles List & Buttons').setEmoji('📋').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(id('dropdown')).setLabel('Dropdown Text').setEmoji('🔽').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(id('remove')).setLabel('Remove Layer').setEmoji('🗑️').setStyle(ButtonStyle.Danger).setDisabled(draft.embeds.length <= 1),
        ));
        rows.push(new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(id('preview')).setLabel('Preview').setEmoji('👁️').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(id('emojihelp')).setLabel('Emoji Help').setEmoji('😀').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(id('save')).setLabel('Save & Apply').setEmoji('✅').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(id('close')).setLabel('Close').setEmoji('✖️').setStyle(ButtonStyle.Secondary),
        ));

        return { embeds: [embed], components: rows };
    };

    const message = await btn.editReply(view());

    const askModal = async (i, title, labels) => {
        const modalId = id(`m${++modalCount}`);
        const modal = new ModalBuilder().setCustomId(modalId).setTitle(title).addLabelComponents(...labels);
        await i.showModal(modal);
        return i.awaitModalSubmit({
            filter: m => m.customId === modalId && m.user.id === i.user.id,
            time: 300_000,
        }).catch(() => null);
    };

    const collector = message.createMessageComponentCollector({
        filter: i => i.user.id === btn.user.id && i.customId.startsWith(`rrd_${sid}_`),
        idle: 600_000,
    });

    collector.on('collect', async (i) => {
        const action = i.customId.slice(`rrd_${sid}_`.length);
        try {
            if (action === 'layer') {
                const value = i.values[0];
                if (value === 'add') {
                    draft.embeds.push(emptyLayer({ description: 'New layer, press **Edit Text** to change me.' }));
                    active = draft.embeds.length - 1;
                    notice = `➕ Added layer ${active + 1}.`;
                } else {
                    active = Number(value.slice(2)) || 0;
                    notice = '';
                }
                await i.update(view());
                return;
            }

            if (action === 'role') {
                const role = guild.roles.cache.get(i.values[0]);
                if (!role) {
                    notice = '⚠️ That role no longer exists.';
                    await i.update(view());
                    return;
                }
                const current = draft.roleOptions[role.id] || {};
                const submitted = await askModal(i, truncateText(`Dropdown option: ${role.name}`, 45), [
                    label('Emoji', textInput('emoji', { value: current.emoji ?? DEFAULT_ROLE_EMOJI, max: 100, placeholder: '😀 or :name: or <:name:id> or none' }),
                        'Paste an emoji, type :emoji_name: (server emojis work) or "none"'),
                    label('Label', textInput('label', { value: current.label || role.name, max: 100, required: true })),
                    label('Description', textInput('description', { value: current.description || `Add/remove the ${role.name} role`, max: 100 }),
                        'Small grey text under the label. Blank = default'),
                ]);
                if (!submitted) return;

                const rawEmoji = submitted.fields.getTextInputValue('emoji').trim();
                const next = {
                    label: submitted.fields.getTextInputValue('label').trim(),
                    description: submitted.fields.getTextInputValue('description').trim(),
                    emoji: current.emoji,
                };
                if (!rawEmoji || rawEmoji.toLowerCase() === 'none') {
                    next.emoji = 'none';
                    notice = `✅ Updated **${role.name}** (no emoji).`;
                } else {
                    const parsed = parseOptionEmoji(rawEmoji, ctx);
                    if (parsed) {
                        next.emoji = parsed.text;
                        notice = `✅ Updated **${role.name}** ${parsed.text}`;
                    } else {
                        notice = `⚠️ I couldn't find the emoji \`${truncateText(rawEmoji, 50)}\`. Text was saved, emoji kept as before. The bot must be in the server that owns a custom emoji.`;
                    }
                }
                draft.roleOptions[role.id] = next;
                await submitted.update(view());
                return;
            }

            if (action === 'text') {
                const layer = draft.embeds[active];
                const submitted = await askModal(i, `Layer ${active + 1}: Text`, [
                    label('Title', textInput('title', { value: layer.title, max: 256 }), 'Emojis: paste them or type :name:'),
                    label('Description', textInput('description', { value: layer.description, max: 4000, style: TextInputStyle.Paragraph })),
                    label('Color (hex)', textInput('color', { value: layer.color != null ? `#${layer.color.toString(16).padStart(6, '0')}` : '', max: 7, placeholder: '#5865F2' }), 'Blank = default color'),
                    label('Footer', textInput('footer', { value: layer.footer, max: 2048 }), 'Small text at the bottom of this layer'),
                ]);
                if (!submitted) return;

                layer.title = submitted.fields.getTextInputValue('title').trim();
                layer.description = submitted.fields.getTextInputValue('description').trim();
                layer.footer = submitted.fields.getTextInputValue('footer').trim();
                const color = submitted.fields.getTextInputValue('color').trim().replace(/^#/, '');
                notice = `✅ Layer ${active + 1} text updated.`;
                if (!color) layer.color = null;
                else if (/^[0-9a-f]{6}$/i.test(color)) layer.color = parseInt(color, 16);
                else notice = `⚠️ \`${truncateText(color, 10)}\` isn't a hex color like #5865F2, color unchanged. Text updated.`;
                await submitted.update(view());
                return;
            }

            if (action === 'images') {
                const layer = draft.embeds[active];
                const submitted = await askModal(i, `Layer ${active + 1}: Images`, [
                    label('Small image URL (top right)', textInput('thumbnail', { value: layer.thumbnail, max: 1000, placeholder: 'https://example.com/logo.png' }), 'Blank = remove'),
                    label('Large image / banner URL', textInput('image', { value: layer.image, max: 1000, placeholder: 'https://example.com/banner.png' }), 'Shown full width at the bottom of this layer. Blank = remove'),
                    new LabelBuilder().setLabel('Or upload the small image').setFileUploadComponent(new FileUploadBuilder().setCustomId('thumbnail_file').setRequired(false).setMaxValues(1)),
                    new LabelBuilder().setLabel('Or upload the large image').setFileUploadComponent(new FileUploadBuilder().setCustomId('image_file').setRequired(false).setMaxValues(1)),
                ]);
                if (!submitted) return;

                const bad = [];
                for (const key of ['thumbnail', 'image']) {
                    const v = submitted.fields.getTextInputValue(key).trim();
                    if (!v) layer[key] = '';
                    else if (isUrl(v)) layer[key] = v;
                    else bad.push(key === 'image' ? 'large image' : 'small image');
                }
                for (const key of ['thumbnail', 'image']) {
                    const file = submitted.fields.getUploadedFiles(`${key}_file`)?.first();
                    if (file) layer[key] = file.url;
                }
                // Save copies straight away, while the links still work
                await submitted.deferUpdate();
                const lost = [];
                for (const key of ['thumbnail', 'image']) {
                    if (layer[key] && !(await keepImage(client, layer[key]))) lost.push(key === 'image' ? 'large image' : 'small image');
                }
                notice = bad.length
                    ? `⚠️ The ${bad.join(' and ')} link isn't a valid https:// link (kept the previous one).`
                    : `✅ Layer ${active + 1} images updated.`;
                if (lost.length) notice = `⚠️ I couldn't load the ${lost.join(' and ')}. Upload the file instead.`;
                await submitted.editReply(view());
                return;
            }

            if (action === 'rolelist') {
                const submitted = await askModal(i, 'Available Roles list', [
                    label('Show the Available Roles list', new CheckboxBuilder().setCustomId('show').setDefault(draft.showRoleList),
                        'Untick to hide the list (the dropdown stays)'),
                    label('List title', textInput('title', { value: draft.roleListTitle, max: 256, required: true })),
                    label('Line format', textInput('format', { value: draft.roleListFormat, max: 200, required: true, placeholder: '{emoji} {role}' }),
                        'Use {role} (mention), {name} (plain name), {emoji} (dropdown emoji)'),
                    label('Show Get All / Remove All buttons', new CheckboxBuilder().setCustomId('allbuttons').setDefault(draft.showAllButtons),
                        'Buttons that give or remove every role on this panel at once'),
                ]);
                if (!submitted) return;

                draft.showRoleList = Boolean(submitted.fields.getCheckbox('show'));
                draft.roleListTitle = submitted.fields.getTextInputValue('title').trim() || 'Available Roles';
                draft.roleListFormat = submitted.fields.getTextInputValue('format').trim() || '• {role}';
                draft.showAllButtons = Boolean(submitted.fields.getCheckbox('allbuttons'));
                notice = `✅ Available Roles list ${draft.showRoleList ? 'shown' : 'hidden'} · Get All / Remove All buttons ${draft.showAllButtons ? 'shown' : 'hidden'}.`;
                await submitted.update(view());
                return;
            }

            if (action === 'dropdown') {
                const submitted = await askModal(i, 'Dropdown text', [
                    label('Placeholder', textInput('placeholder', { value: draft.placeholder, max: 150, required: true }),
                        'Grey text shown on the dropdown before someone picks'),
                ]);
                if (!submitted) return;
                draft.placeholder = submitted.fields.getTextInputValue('placeholder').trim() || 'Select your roles';
                notice = '✅ Dropdown placeholder updated.';
                await submitted.update(view());
                return;
            }

            if (action === 'remove') {
                if (draft.embeds.length > 1) {
                    draft.embeds.splice(active, 1);
                    notice = `🗑️ Removed layer ${active + 1}.`;
                    active = Math.max(0, active - 1);
                }
                await i.update(view());
                return;
            }

            if (action === 'emojihelp') {
                await i.deferReply({ flags: MessageFlags.Ephemeral });
                const names = sampleEmojiNames(ctx, 15);
                await i.editReply({
                    embeds: [infoEmbed('Using emojis', [
                        '**In text and the dropdown you can:**',
                        '• Paste a normal emoji: 🎮',
                        '• Type a server emoji name: `:my_emoji:`',
                        '• Paste the full code: `<:my_emoji:123456789012345678>` (type `\\:my_emoji:` in chat to get it)',
                        '',
                        'Emojis from other servers work too, as long as the bot is in that server.',
                        'Footers can\'t show custom emojis (Discord limit).',
                        names.length ? `\n**Some emojis I can use:** ${names.map(n => `\`:${n}:\``).join(' ')}` : '',
                    ].join('\n'))],
                });
                return;
            }

            if (action === 'preview') {
                await i.deferReply({ flags: MessageFlags.Ephemeral });
                const payload = await buildPanelPayload(guild, panelData, draft, { disabled: true });
                await i.editReply({
                    content: payload.warnings.length ? `⚠️ ${payload.warnings.slice(0, 5).join('\n⚠️ ')}`.slice(0, 2000) : '👁️ Preview (only you can see this)',
                    embeds: payload.embeds,
                    files: payload.files,
                    components: payload.components,
                });
                return;
            }

            if (action === 'save') {
                await i.deferUpdate();
                const payload = await buildPanelPayload(guild, panelData, draft);
                if (payload.chars > 6000) {
                    notice = `⚠️ All layers together have ${payload.chars} characters; Discord allows 6000. Shorten some text and try again.`;
                    await i.editReply(view());
                    return;
                }

                panelData.design = structuredClone(draft);
                await persistPanel(client, guildId, panelData);

                const msg = await fetchPanelDiscordMessage(guild, panelData);
                if (msg && payload.components.length) {
                    await msg.edit({ embeds: payload.embeds, files: payload.files, attachments: [], components: payload.components });
                    notice = '✅ Saved and applied to the live panel!';
                } else {
                    notice = '✅ Saved. The panel message is missing, use **Repost Panel** on the dashboard to post it again.';
                }
                if (payload.warnings.length) notice += `\n⚠️ ${payload.warnings.slice(0, 3).join('\n⚠️ ')}`;
                await i.editReply(view());
                await showPanelDashboard(rootInteraction, panelData, msg, guildId, guild, client).catch(() => {});
                return;
            }

            if (action === 'close') {
                collector.stop('closed');
                await i.update({
                    embeds: [infoEmbed('Designer closed', 'Unsaved changes were discarded.')],
                    components: [],
                });
            }
        } catch (error) {
            if (ignorable(error)) return;
            logger.error('Reaction role designer error:', error);
            const content = `❌ Something went wrong: ${truncateText(error.message, 300)}`;
            if (i.replied || i.deferred) await i.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
            else await i.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
        }
    });

    collector.on('end', async (_collected, reason) => {
        if (reason === 'closed') return;
        await btn.editReply({
            embeds: [infoEmbed('Designer closed', 'Closed after 10 minutes of inactivity. Unsaved changes were discarded.')],
            components: [],
        }).catch(() => {});
    });
}

/* ------------------------------------------------------------------ */

async function handleAddRole(selectInteraction, rootInteraction, panelData, guildId, guild, client) {
    await selectInteraction.deferUpdate();

    const room = 25 - panelData.roles.length;
    if (room <= 0) {
        await replyUserError(selectInteraction, {
            type: ErrorTypes.VALIDATION,
            message: 'This panel already has the maximum of 25 roles.',
        });
        return;
    }

    const roleSelect = new RoleSelectMenuBuilder()
        .setCustomId('rr_add_role_pick')
        .setPlaceholder('Select one or more roles to add...')
        .setMinValues(1)
        .setMaxValues(Math.min(room, 25));

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('Add Roles')
                .setDescription(
                    `**Current roles:** ${panelData.roles.length}/25\n\nSelect **one or more** roles to add to this panel (up to ${room} more), then click outside the menu.`,
                )
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(roleSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const roleCollector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.RoleSelect,
        filter: i =>
            i.user.id === selectInteraction.user.id && i.customId === 'rr_add_role_pick',
        time: 120_000,
        max: 1,
    });

    roleCollector.on('collect', async roleInteraction => {
        await roleInteraction.deferUpdate();

        const added = [];
        const skipped = [];
        for (const role of roleInteraction.roles.values()) {
            let reason = null;
            if (panelData.roles.includes(role.id)) reason = 'already in this panel';
            else if (role.id === guild.id) reason = '@everyone can\'t be used';
            else if (role.managed) reason = 'managed/bot role';
            else if (hasDangerousPermissions(role)) reason = 'has sensitive permissions (Administrator, Manage Server, etc.)';
            else if (role.position >= guild.members.me.roles.highest.position) reason = 'above my highest role, move my role above it first';
            else if (panelData.roles.length >= 25) reason = 'panel is full (25 roles)';

            if (reason) {
                skipped.push(`${role} - ${reason}`);
                continue;
            }
            panelData.roles.push(role.id);
            added.push(role);
        }

        if (added.length) {
            const key = getReactionRoleKey(guildId, panelData.messageId);
            await client.db.set(key, panelData);
            await rebuildLivePanelMessage(guild, panelData);
        }

        const lines = [];
        if (added.length) lines.push(`✅ **Added (${added.length}):** ${added.map(r => r.toString()).join(', ')}`);
        if (skipped.length) lines.push(`⚠️ **Skipped (${skipped.length}):**\n${skipped.join('\n')}`);
        if (added.length) lines.push('\nUse **Design Panel** to give them dropdown emojis.');

        await roleInteraction.followUp({
            embeds: [added.length
                ? successEmbed('Roles Added', truncateText(lines.join('\n'), 4000))
                : warningEmbed('No Roles Added', truncateText(lines.join('\n'), 4000))],
            flags: MessageFlags.Ephemeral,
        });

        const discordMsg = await fetchPanelDiscordMessage(guild, panelData);
        await showPanelDashboard(rootInteraction, panelData, discordMsg, guildId, guild, client);
    });

    roleCollector.on('end', (collected, reason) => {
        if (reason === 'time' && collected.size === 0) {
            replyUserError(selectInteraction, {
                type: ErrorTypes.RATE_LIMIT,
                message: 'No role selected. Nothing was changed.',
            }).catch(() => {});
        }
    });
}

async function handleRemoveRole(selectInteraction, rootInteraction, panelData, panels, guildId, guild, client) {
    await selectInteraction.deferUpdate();

    const roleOptions = panelData.roles
        .map(id => {
            const role = guild.roles.cache.get(id);
            return role ? { label: role.name.substring(0, 100), value: id } : null;
        })
        .filter(Boolean);

    if (roleOptions.length === 0) {
        await replyUserError(selectInteraction, {
            type: ErrorTypes.USER_INPUT,
            message: 'The roles on this panel no longer exist in the server.',
        });
        return;
    }

    const removeSelect = new StringSelectMenuBuilder()
        .setCustomId('rr_remove_role_pick')
        .setPlaceholder('Select one or more roles to remove...')
        .setMinValues(1)
        .setMaxValues(roleOptions.length)
        .addOptions(
            roleOptions.map(r =>
                new StringSelectMenuOptionBuilder().setLabel(r.label).setValue(r.value).setEmoji('🎭'),
            ),
        );

    await selectInteraction.followUp({
        embeds: [
            new EmbedBuilder()
                .setTitle('Remove Roles')
                .setDescription('Select **one or more** roles to remove from this panel. Removing every role deletes the panel.')
                .setColor(getColor('info')),
        ],
        components: [new ActionRowBuilder().addComponents(removeSelect)],
        flags: MessageFlags.Ephemeral,
    });

    const removeCollector = rootInteraction.channel.createMessageComponentCollector({
        componentType: ComponentType.StringSelect,
        filter: i =>
            i.user.id === selectInteraction.user.id && i.customId === 'rr_remove_role_pick',
        time: 60_000,
        max: 1,
    });

    removeCollector.on('collect', async removeInteraction => {
        await removeInteraction.deferUpdate();
        const removedIds = removeInteraction.values;
        const removedText = removedIds.map(id => guild.roles.cache.get(id)?.toString() ?? `<@&${id}>`).join(', ');

        panelData.roles = panelData.roles.filter(id => !removedIds.includes(id));

        if (panelData.roles.length === 0) {
            const channel = guild.channels.cache.get(panelData.channelId);
            if (channel) {
                const msg = await channel.messages.fetch(panelData.messageId).catch(() => null);
                if (msg) await msg.delete().catch(() => {});
            }
            await deleteReactionRoleMessage(client, guildId, panelData.messageId);

            await removeInteraction.followUp({
                embeds: [
                    successEmbed(
                        '✅ Roles Removed',
                        'No roles were left on the panel, so the panel has been deleted.',
                    ),
                ],
                flags: MessageFlags.Ephemeral,
            });

            const panelIndex = panels.findIndex(p => p.messageId === panelData.messageId);
            if (panelIndex > -1) {
                panels.splice(panelIndex, 1);
            }

            if (panels.length === 0) {
                await InteractionHelper.safeEditReply(rootInteraction, {
                    embeds: [
                        new EmbedBuilder()
                            .setTitle('Reaction Roles Dashboard')
                            .setDescription('No panels remain. Use `/reactroles setup` to create one.')
                            .setColor(getColor('info')),
                    ],
                    components: [],
                    flags: DASHBOARD_EPHEMERAL,
                });
            } else {

                await InteractionHelper.safeEditReply(rootInteraction, {
                    embeds: [
                        new EmbedBuilder()
                            .setTitle('Reaction Roles Dashboard')
                            .setDescription('Panel deleted. Run `/reactroles dashboard` to manage another panel.')
                            .setColor(getColor('success')),
                    ],
                    components: [],
                    flags: DASHBOARD_EPHEMERAL,
                });
            }
        } else {
            if (panelData.design?.roleOptions) for (const id of removedIds) delete panelData.design.roleOptions[id];
            const key = getReactionRoleKey(guildId, panelData.messageId);
            await client.db.set(key, panelData);
            await rebuildLivePanelMessage(guild, panelData);

            await removeInteraction.followUp({
                embeds: [
                    successEmbed(
                        '✅ Roles Removed',
                        `${removedText} ${removedIds.length === 1 ? 'has' : 'have'} been removed from the panel.`,
                    ),
                ],
                flags: MessageFlags.Ephemeral,
            });

            const channel = guild.channels.cache.get(panelData.channelId);
            const discordMsg = channel
                ? await channel.messages.fetch(panelData.messageId).catch(() => null)
                : null;
            await showPanelDashboard(rootInteraction, panelData, discordMsg, guildId, guild, client);
        }
    });

    removeCollector.on('end', (collected, reason) => {
        if (reason === 'time' && collected.size === 0) {
            replyUserError(selectInteraction, {
                type: ErrorTypes.RATE_LIMIT,
                message: 'No role selected. Nothing was changed.',
            }).catch(() => {});
        }
    });
}

async function handleDeletePanel(btnInteraction, rootInteraction, panelData, panels, guildId, guild, client) {
    const channel = guild.channels.cache.get(panelData.channelId);
    const discordMsg = channel
        ? await channel.messages.fetch(panelData.messageId).catch(() => null)
        : null;
    const title = panelData.design?.embeds?.[0]?.title || discordMsg?.embeds?.[0]?.title || 'this panel';

    const deleteModal = new ModalBuilder()
        .setCustomId('rr_delete_confirm_modal')
        .setTitle('Delete Reaction Role Panel');

    const deleteWarningText = new TextDisplayBuilder()
        .setContent(`⚠️ You are about to permanently delete the panel **${title}**. This will remove the Discord message and all associated reaction role assignments.`);

    const deleteCheckbox = new CheckboxBuilder()
        .setCustomId('delete_confirmation')
        .setDefault(false);

    const deleteCheckboxLabel = new LabelBuilder()
        .setLabel('I confirm — this cannot be undone')
        .setCheckboxComponent(deleteCheckbox);

    deleteModal
        .addTextDisplayComponents(deleteWarningText)
        .addLabelComponents(deleteCheckboxLabel);

    await btnInteraction.showModal(deleteModal);

    const submitted = await btnInteraction
        .awaitModalSubmit({
            filter: i => i.customId === 'rr_delete_confirm_modal' && i.user.id === btnInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) {
        await showPanelDashboard(rootInteraction, panelData, discordMsg, guildId, guild, client);
        return;
    }

    const confirmed = submitted.fields.getCheckbox('delete_confirmation');

    if (!confirmed) {
        await replyUserError(submitted, { type: ErrorTypes.VALIDATION, message: 'You must tick the confirmation checkbox to delete the panel.' });
        await showPanelDashboard(rootInteraction, panelData, discordMsg, guildId, guild, client);
        return;
    }

    await submitted.deferUpdate();

    if (discordMsg) {
        await discordMsg.delete().catch(() => {});
    }
    await deleteReactionRoleMessage(client, guildId, panelData.messageId);

    try {
        await logEvent({
            client,
            guildId,
            eventType: EVENT_TYPES.REACTION_ROLE_DELETE,
            data: {
                description: `Reaction role panel deleted by ${submitted.user.tag}`,
                userId: submitted.user.id,
                channelId: panelData.channelId,
                fields: [
                    { name: 'Panel', value: title, inline: true },
                    { name: 'Channel', value: channel ? channel.toString() : 'Unknown', inline: true },
                ],
            },
        });
    } catch (logErr) {
        logger.warn('Failed to log reaction role deletion:', logErr);
    }

    await submitted.followUp({
        embeds: [successEmbed('Panel Deleted', `**${title}** has been deleted.`)],
        flags: MessageFlags.Ephemeral,
    });

    const panelIndex = panels.findIndex(p => p.messageId === panelData.messageId);
    if (panelIndex > -1) {
        panels.splice(panelIndex, 1);
    }

    if (panels.length === 0) {
        await InteractionHelper.safeEditReply(rootInteraction, {
            embeds: [
                new EmbedBuilder()
                    .setTitle('Reaction Roles Dashboard')
                    .setDescription('No panels remain. Use `/reactroles setup` to create one.')
                    .setColor(getColor('info')),
            ],
            components: [],
            flags: DASHBOARD_EPHEMERAL,
        });
    } else {
        await InteractionHelper.safeEditReply(rootInteraction, {
            embeds: [
                new EmbedBuilder()
                    .setTitle('Reaction Roles Dashboard')
                    .setDescription('Panel deleted. Run `/reactroles dashboard` to manage another panel.')
                    .setColor(getColor('success')),
            ],
            components: [],
            flags: DASHBOARD_EPHEMERAL,
        });
    }
}
