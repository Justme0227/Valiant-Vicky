/**
 * welcomeEditor.js
 * Interactive Components V2 editor opened by `/welcome setup`.
 *
 * - Everything is edited on an in-memory DRAFT. Nothing touches the database or disk
 *   until "Save Changes" is pressed. Cancel / timeout discard the draft.
 * - Text is edited through modals; the banner is uploaded through a modal file-upload field
 *   (discord.js >= 14.24). Uploaded files are downloaded immediately, because Discord's
 *   attachment URLs expire.
 * - Buttons are handled by a collector on the editor message and modals by awaitModalSubmit,
 *   so no changes to the global interactionCreate router are needed. All custom IDs start with
 *   "welcome_editor:" — make sure your router ignores unknown IDs with that prefix.
 */
import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelSelectMenuBuilder,
    ChannelType,
    ContainerBuilder,
    FileUploadBuilder,
    GuildMember,
    LabelBuilder,
    MessageFlags,
    ModalBuilder,
    PermissionFlagsBits,
    SeparatorBuilder,
    SeparatorSpacingSize,
    TextDisplayBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';
import { getWelcomeConfig, updateWelcomeConfig } from './database.js';
import { logger } from './logger.js';
import {
    DEFAULT_MESSAGE,
    LIMITS,
    PLACEHOLDER_HELP,
    buildWelcomePayload,
    deleteBannerImage,
    loadBannerForConfig,
    parseAccentColor,
    resolveLayout,
    saveBannerImage,
} from './welcomeLayout.js';

const PREFIX = 'welcome_editor';
const EDITOR_IDLE_MS = 14 * 60_000; // interaction tokens live 15 minutes
const MODAL_TIMEOUT_MS = 10 * 60_000;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const ACCEPTED_TYPES = /^image\/(png|jpe?g|webp|gif)$/i;

/** One open editor per user per guild. key = `${guildId}:${userId}` */
const sessions = new Map();

// ---------------------------------------------------------------------------
// Image handling
// ---------------------------------------------------------------------------

/**
 * Downloads a Discord attachment right away and validates/normalises it.
 * @returns {Promise<{ buffer: Buffer, width?: number, height?: number, ext: string, name: string }>}
 */
export async function downloadBannerAttachment(attachment) {
    if (!attachment) throw new UserFacingError('No file was uploaded.');
    if (attachment.size > MAX_UPLOAD_BYTES) throw new UserFacingError('That image is larger than 8 MB.');
    const type = attachment.contentType ?? '';
    const looksLikeImage = ACCEPTED_TYPES.test(type) || /\.(png|jpe?g|webp|gif)$/i.test(attachment.name ?? '');
    if (!looksLikeImage) throw new UserFacingError('Please upload a PNG, JPG, WEBP or GIF image.');

    const res = await fetch(attachment.url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new UserFacingError('Discord did not let me download that file. Please try again.');
    const raw = Buffer.from(await res.arrayBuffer());

    try {
        const { normaliseBannerImage } = await import('./welcomeCard.js');
        const out = await normaliseBannerImage(raw);
        return { ...out, ext: 'jpg', name: attachment.name };
    } catch (error) {
        if (error?.code === 'ERR_MODULE_NOT_FOUND') {
            // canvas not installed: store the original bytes as-is
            const ext = (attachment.name?.split('.').pop() || 'png').toLowerCase();
            return { buffer: raw, ext, name: attachment.name };
        }
        throw new UserFacingError("That file couldn't be read as an image.");
    }
}

class UserFacingError extends Error {}

// ---------------------------------------------------------------------------
// Rendering the editor
// ---------------------------------------------------------------------------

const id = (session, action) => `${PREFIX}:${session.sid}:${action}`;

function oneLine(text, max = 70) {
    if (!text) return '*hidden*';
    const flat = text.replace(/`/g, 'ˋ').replace(/\n/g, ' ⏎ ');
    return `\`${flat.length > max ? `${flat.slice(0, max - 1)}…` : flat}\``;
}

function imageSummary(draft) {
    switch (draft.image.state) {
        case 'new': {
            const size = draft.image.width ? ` • ${draft.image.width}×${draft.image.height}` : '';
            return `🆕 \`${draft.image.name ?? 'upload'}\`${size} *(not saved yet)*`;
        }
        case 'removed':
            return '🗑️ Will be removed on save';
        default:
            return draft.hasExistingImage ? 'Current saved image' : 'None — the blurred avatar is used';
    }
}

function renderEditor(session, { final = null } = {}) {
    const { draft } = session;
    const container = new ContainerBuilder().setAccentColor(0xffffff);
    const sep = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);

    container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
            '## ✏️ Welcome Editor\n-# Edit with the buttons below, check it with **Preview**, then press **Save Changes**. Nothing is applied before that.',
        ),
    );
    container.addSeparatorComponents(sep());

    const L = draft.layout;
    container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(
            [
                `**Channel:** ${draft.channelId ? `<#${draft.channelId}>` : '`not set — pick one below`'}`,
                `**Ping new member:** ${draft.ping ? 'On' : 'Off'}`,
                `**Banner image:** ${imageSummary(draft)}`,
                '',
                `**Title:** ${oneLine(L.title)}`,
                `**User info:** ${oneLine(L.userInfo)}`,
                `**Intro text:** ${oneLine(draft.message)}`,
                `**Section:** ${oneLine(L.sectionHeading)} ${oneLine(L.sectionBody, 50)}`,
                `**Notice:** ${oneLine(L.notice)}`,
                `**Profile card:** ${oneLine(L.cardTitle, 30)} • ${oneLine(L.cardSubtitle, 30)} • ${oneLine(L.cardButton, 20)}`,
            ].join('\n'),
        ),
    );

    if (final) {
        container.addSeparatorComponents(sep());
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(final));
        return { components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
    }

    const status = draft.status ?? (session.dirty ? '✏️ You have unsaved changes.' : 'No changes yet.');
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${status}`));
    container.addSeparatorComponents(sep());

    const channelSelect = new ChannelSelectMenuBuilder()
        .setCustomId(id(session, 'channel'))
        .setPlaceholder('Welcome channel')
        .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setMinValues(1)
        .setMaxValues(1);
    if (draft.channelId) channelSelect.setDefaultChannels(draft.channelId);

    const btn = (action, label, style, disabled = false) =>
        new ButtonBuilder().setCustomId(id(session, action)).setLabel(label).setStyle(style).setDisabled(disabled);

    const hasImage = draft.image.state === 'new' || (draft.image.state === 'unchanged' && draft.hasExistingImage);

    container.addActionRowComponents(
        new ActionRowBuilder().addComponents(channelSelect),
        new ActionRowBuilder().addComponents(
            btn('title', 'Edit Title', ButtonStyle.Secondary),
            btn('text', 'Edit Text', ButtonStyle.Secondary),
            btn('sections', 'Edit Sections', ButtonStyle.Secondary),
            btn('card', 'Edit Profile Card', ButtonStyle.Secondary),
        ),
        new ActionRowBuilder().addComponents(
            btn('upload', 'Upload Image', ButtonStyle.Secondary),
            btn('removeImage', 'Remove Image', ButtonStyle.Secondary, !hasImage),
            btn('ping', draft.ping ? 'Ping: On' : 'Ping: Off', draft.ping ? ButtonStyle.Success : ButtonStyle.Secondary),
            btn('reset', 'Reset Layout', ButtonStyle.Secondary),
        ),
        new ActionRowBuilder().addComponents(
            btn('preview', 'Preview', ButtonStyle.Primary),
            btn('save', 'Save Changes', ButtonStyle.Success, !session.dirty && session.hasExistingConfig),
            btn('cancel', 'Cancel', ButtonStyle.Danger),
        ),
    );

    return { components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

// ---------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------

function textField(customId, label, { value, max, style = TextInputStyle.Short, description, required = false, placeholder }) {
    const input = new TextInputBuilder().setCustomId(customId).setStyle(style).setRequired(required).setMaxLength(max);
    if (value) input.setValue(value.slice(0, max));
    if (placeholder) input.setPlaceholder(placeholder.slice(0, 100));
    const labelBuilder = new LabelBuilder().setLabel(label).setTextInputComponent(input);
    if (description) labelBuilder.setDescription(description.slice(0, 100));
    return labelBuilder;
}

const MODALS = {
    title: (s) =>
        new ModalBuilder().setTitle('Edit Title').addLabelComponents(
            textField('title', 'Heading', {
                value: s.draft.layout.title, max: LIMITS.title,
                description: 'Markdown allowed, e.g. "## 👋 ❙ WELCOME". Empty = hidden.',
            }),
            textField('userInfo', 'User information', {
                value: s.draft.layout.userInfo, max: LIMITS.userInfo, style: TextInputStyle.Paragraph,
                description: `Placeholders: ${PLACEHOLDER_HELP}`,
            }),
            textField('accentColor', 'Accent color (hex)', {
                value: s.draft.layout.accentColor, max: LIMITS.accentColor,
                description: 'The bar on the left of the container, e.g. #FFFFFF. Empty = none.',
            }),
        ),
    text: (s) =>
        new ModalBuilder().setTitle('Edit Text').addLabelComponents(
            textField('message', 'Intro text', {
                value: s.draft.message, max: LIMITS.message, style: TextInputStyle.Paragraph,
                description: `Shown under the user info. Empty = hidden. ${PLACEHOLDER_HELP}`,
                placeholder: 'Welcome to {server}! You are member #{memberCount}.',
            }),
            textField('notice', 'Notice', {
                value: s.draft.layout.notice, max: LIMITS.notice, style: TextInputStyle.Paragraph,
                description: 'Small line under the section. "-# " makes it small text. Empty = hidden.',
            }),
        ),
    sections: (s) =>
        new ModalBuilder().setTitle('Edit Sections').addLabelComponents(
            textField('sectionHeading', 'Section heading', {
                value: s.draft.layout.sectionHeading, max: LIMITS.sectionHeading,
                description: 'e.g. "## QUICK OVERVIEW". Empty = hidden.',
            }),
            textField('sectionBody', 'Section content', {
                value: s.draft.layout.sectionBody, max: LIMITS.sectionBody, style: TextInputStyle.Paragraph,
                description: 'One item per line. "> - item" gives the quoted bullet look.',
            }),
        ),
    card: (s) =>
        new ModalBuilder().setTitle('Edit Profile Card').addLabelComponents(
            textField('cardTitle', 'Big name', {
                value: s.draft.layout.cardTitle, max: LIMITS.cardTitle, required: true,
                description: 'Usually {displayName}. Placeholders work here.',
            }),
            textField('cardSubtitle', 'Small line under the name', {
                value: s.draft.layout.cardSubtitle, max: LIMITS.cardSubtitle,
                description: 'Usually @{username}. Empty = hidden.',
            }),
            textField('cardButton', 'Button label', {
                value: s.draft.layout.cardButton, max: LIMITS.cardButton,
                description: 'The pill in the bottom-right corner. Empty = no pill.',
            }),
        ),
    upload: () =>
        new ModalBuilder().setTitle('Upload Banner Image').addLabelComponents(
            new LabelBuilder()
                .setLabel('Banner image')
                .setDescription('PNG, JPG, WEBP or GIF, max 8 MB. Wide images (about 3:1) look best.')
                .setFileUploadComponent(
                    new FileUploadBuilder().setCustomId('banner').setMinValues(1).setMaxValues(1).setRequired(true),
                ),
        ),
};

async function promptModal(session, interaction, kind) {
    const modalId = `${PREFIX}:${session.sid}:modal:${kind}:${Date.now()}`;
    await interaction.showModal(MODALS[kind](session).setCustomId(modalId));
    try {
        return await interaction.awaitModalSubmit({
            time: MODAL_TIMEOUT_MS,
            filter: (m) => m.customId === modalId && m.user.id === session.userId,
        });
    } catch {
        return null; // modal closed or timed out
    }
}

const readText = (submitted, field) => submitted.fields.getTextInputValue(field)?.trim() ?? '';

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

/**
 * Opens the editor. Called by `/welcome setup`.
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 * @param {{ channel?: any, ping?: boolean|null, message?: string|null, attachment?: any }} seed
 */
export async function openWelcomeEditor(interaction, seed = {}) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const { client, guild, user } = interaction;
    const existing = await getWelcomeConfig(client, guild.id);

    const session = {
        sid: interaction.id,
        guildId: guild.id,
        userId: user.id,
        existing,
        hasExistingConfig: Boolean(existing?.channelId),
        dirty: false,
        lastInteraction: interaction,
        draft: {
            channelId: seed.channel?.id ?? existing?.channelId ?? null,
            ping: seed.ping ?? existing?.welcomePing ?? false,
            message: seed.message ?? existing?.welcomeMessage ?? DEFAULT_MESSAGE,
            layout: resolveLayout(existing?.welcomeLayout),
            hasExistingImage: Boolean(existing?.welcomeImage || existing?.welcomeImageFile),
            image: { state: 'unchanged' },
            status: null,
        },
    };

    if (seed.channel || seed.message != null || seed.ping != null) session.dirty = true;

    if (seed.attachment) {
        try {
            const img = await downloadBannerAttachment(seed.attachment);
            session.draft.image = { state: 'new', ...img };
            session.dirty = true;
        } catch (error) {
            session.draft.status = `⚠️ ${error instanceof UserFacingError ? error.message : 'Could not use that image.'}`;
        }
    }

    // Close a previous editor of the same user in this guild.
    const key = `${guild.id}:${user.id}`;
    sessions.get(key)?.collector?.stop('replaced');
    sessions.set(key, session);

    await interaction.editReply(renderEditor(session));
    const message = await interaction.fetchReply();

    const collector = message.createMessageComponentCollector({
        idle: EDITOR_IDLE_MS,
        filter: (i) => i.user.id === session.userId && i.customId.startsWith(`${PREFIX}:${session.sid}:`),
    });
    session.collector = collector;

    collector.on('collect', async (i) => {
        session.lastInteraction = i;
        const action = i.customId.split(':')[2];
        try {
            await handleAction(session, i, action);
        } catch (error) {
            logger.error(`[Welcome] Editor action "${action}" failed in guild ${session.guildId}:`, error);
            const content = '❌ Something went wrong with that action. Your draft is still intact — please try again.';
            if (i.deferred || i.replied) await i.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
            else await i.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
        }
    });

    collector.on('end', async (_collected, reason) => {
        if (sessions.get(key) === session) sessions.delete(key);
        const finals = {
            idle: '⌛ The editor timed out. **Nothing was saved.** Run `/welcome setup` again to continue.',
            replaced: 'This editor was closed because you opened a new one. **Nothing from it was saved.**',
        };
        if (finals[reason]) {
            await session.lastInteraction.editReply(renderEditor(session, { final: finals[reason] })).catch(() => {});
        }
    });
}

function markChanged(session, status) {
    session.dirty = true;
    session.draft.status = `${status} • unsaved changes`;
}

async function handleAction(session, i, action) {
    const { draft } = session;

    switch (action) {
        case 'channel': {
            draft.channelId = i.values[0];
            markChanged(session, '✅ Channel updated');
            return i.update(renderEditor(session));
        }
        case 'ping': {
            draft.ping = !draft.ping;
            markChanged(session, `✅ Ping turned ${draft.ping ? 'on' : 'off'}`);
            return i.update(renderEditor(session));
        }
        case 'removeImage': {
            draft.image = draft.hasExistingImage ? { state: 'removed' } : { state: 'unchanged' };
            markChanged(session, '✅ Image removed');
            return i.update(renderEditor(session));
        }
        case 'reset': {
            draft.layout = resolveLayout(null);
            markChanged(session, '✅ Layout reset to the default design (intro text and image kept)');
            return i.update(renderEditor(session));
        }

        case 'title':
        case 'text':
        case 'sections':
        case 'card': {
            const submitted = await promptModal(session, i, action);
            if (!submitted) return;
            session.lastInteraction = submitted;
            applyModal(session, action, submitted);
            return submitted.update(renderEditor(session));
        }

        case 'upload': {
            const submitted = await promptModal(session, i, 'upload');
            if (!submitted) return;
            session.lastInteraction = submitted;
            await submitted.deferUpdate();
            try {
                const files = submitted.fields.getUploadedFiles('banner');
                const attachment = files?.first?.() ?? (Array.isArray(files) ? files[0] : null);
                const img = await downloadBannerAttachment(attachment);
                draft.image = { state: 'new', ...img };
                markChanged(session, '✅ Image uploaded — press Preview to see it');
            } catch (error) {
                if (!(error instanceof UserFacingError)) logger.warn(`[Welcome] Upload failed: ${error.message}`);
                draft.status = `⚠️ ${error instanceof UserFacingError ? error.message : 'Could not process that image.'}`;
            }
            return submitted.editReply(renderEditor(session));
        }

        case 'preview':
            return sendPreview(session, i);
        case 'save':
            return save(session, i);
        case 'cancel': {
            session.collector.stop('cancelled');
            return i.update(renderEditor(session, { final: '✖️ Editor closed. **Nothing was changed.**' }));
        }
        default:
            return i.deferUpdate();
    }
}

function applyModal(session, kind, submitted) {
    const { draft } = session;
    const L = draft.layout;
    if (kind === 'title') {
        L.title = readText(submitted, 'title');
        L.userInfo = readText(submitted, 'userInfo');
        const color = readText(submitted, 'accentColor');
        if (color && parseAccentColor(color) === null) {
            markChanged(session, `⚠️ "${color.slice(0, 10)}" is not a hex color (use e.g. #FFFFFF) — title saved, color kept`);
            return;
        }
        L.accentColor = color ? `#${color.replace(/^#/, '').toUpperCase()}` : '';
        markChanged(session, '✅ Title updated');
    } else if (kind === 'text') {
        draft.message = readText(submitted, 'message');
        L.notice = readText(submitted, 'notice');
        markChanged(session, '✅ Text updated');
    } else if (kind === 'sections') {
        L.sectionHeading = readText(submitted, 'sectionHeading');
        L.sectionBody = readText(submitted, 'sectionBody');
        markChanged(session, '✅ Section updated');
    } else if (kind === 'card') {
        L.cardTitle = readText(submitted, 'cardTitle') || '{displayName}';
        L.cardSubtitle = readText(submitted, 'cardSubtitle');
        L.cardButton = readText(submitted, 'cardButton');
        markChanged(session, '✅ Profile card updated');
    }
}

async function draftBanner(session) {
    const { image } = session.draft;
    if (image.state === 'new') return image.buffer;
    if (image.state === 'removed') return null;
    return loadBannerForConfig(session.existing);
}

async function sendPreview(session, i) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const member = i.member instanceof GuildMember ? i.member : await i.guild.members.fetch(i.user.id);
    const payload = await buildWelcomePayload({
        member,
        layout: session.draft.layout,
        message: session.draft.message,
        banner: await draftBanner(session),
        ping: false,
    });
    const label = new TextDisplayBuilder().setContent(
        `-# 👁️ Preview with your profile${session.draft.ping ? ' • new members will be pinged' : ''} • not saved`,
    );
    await i.editReply({ ...payload, components: [label, ...payload.components] });
}

async function save(session, i) {
    const { draft } = session;
    const guild = i.guild;

    // Validate before touching anything
    const problems = [];
    let channel = null;
    if (!draft.channelId) problems.push('pick a welcome channel');
    else {
        channel = await guild.channels.fetch(draft.channelId).catch(() => null);
        if (!channel) problems.push('the selected channel no longer exists');
        else {
            const me = guild.members.me ?? (await guild.members.fetchMe());
            const perms = channel.permissionsFor(me);
            const needed = [
                [PermissionFlagsBits.ViewChannel, 'View Channel'],
                [PermissionFlagsBits.SendMessages, 'Send Messages'],
                [PermissionFlagsBits.AttachFiles, 'Attach Files'],
            ].filter(([flag]) => !perms?.has(flag)).map(([, name]) => name);
            if (needed.length) problems.push(`I need **${needed.join(', ')}** in <#${channel.id}>`);
        }
    }
    if (problems.length) {
        draft.status = `⚠️ Not saved: ${problems.join('; ')}.`;
        return i.update(renderEditor(session));
    }

    await i.deferUpdate();

    const previousFile = session.existing?.welcomeImageFile ?? null;
    let newFile = null;
    const update = {
        enabled: true,
        channelId: draft.channelId,
        welcomeMessage: draft.message,
        welcomePing: draft.ping,
        welcomeLayout: { ...draft.layout },
    };

    try {
        if (draft.image.state === 'new') {
            newFile = await saveBannerImage(session.guildId, draft.image.buffer, draft.image.ext);
            update.welcomeImageFile = newFile;
            update.welcomeImage = null; // stored file replaces any old URL
        } else if (draft.image.state === 'removed') {
            update.welcomeImageFile = null;
            update.welcomeImage = null;
        }

        await updateWelcomeConfig(i.client, session.guildId, update);
    } catch (error) {
        logger.error(`[Welcome] Saving config failed for guild ${session.guildId}:`, error);
        if (newFile) await deleteBannerImage(newFile);
        draft.status = '❌ Saving failed — your draft is still here. Please try again.';
        return i.editReply(renderEditor(session));
    }

    // Clean up the replaced/removed file only after the DB write succeeded
    if (previousFile && previousFile !== newFile && draft.image.state !== 'unchanged') {
        await deleteBannerImage(previousFile);
    }

    logger.info(`[Welcome] Configuration saved by ${i.user.tag} for guild ${guild.name} (${guild.id})`);
    session.collector.stop('saved');
    return i.editReply(
        renderEditor(session, {
            final: `✅ **Saved!** New members will be welcomed in <#${draft.channelId}>${draft.ping ? ' and pinged' : ''}.`,
        }),
    );
}
