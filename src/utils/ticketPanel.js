/**
 * ticketPanel.js
 * Ticket panel in the style of "Tickets v2":
 *   - one or more stacked embeds (each with title, description, color, footer, small + large image)
 *   - a dropdown of ticket types (label, description, emoji — standard or custom server emojis)
 *   - picking a type opens a ticket through the existing createTicket() (ticket message unchanged)
 *
 * Exports:
 *   openTicketPanelEditor(interaction, client)  -> used by `/ticket panel`
 *   handleTicketPanelSelect(interaction, client) -> routed from interactionCreate (customId "ticket_panel_select")
 *
 * Stored in the guild config as `ticketPanel`:
 *   { embeds: [{ title, description, color, footer, thumbnail, image }], placeholder, options: [{ id, label, description, emoji }] }
 */
import {
    ActionRowBuilder,
    AttachmentBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelSelectMenuBuilder, RoleSelectMenuBuilder,
    ChannelType,
    EmbedBuilder,
    FileUploadBuilder,
    LabelBuilder,
    MessageFlags,
    ModalBuilder,
    PermissionFlagsBits,
    RadioGroupBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';
import { getColor } from '../config/bot.js';
import { getGuildConfig, setGuildConfig } from '../services/config/guildConfig.js';
import { createTicket } from '../services/ticket.js';
import { applyStaffAccess, getStaffRoleIds, setStaffRoleIds } from './ticketStaff.js';
import { logger } from './logger.js';
import { buildPvPanel, PV_PANEL_CHANNEL_ID } from './pvTicketPanel.js';
import { keepImage, pinImages } from './imageStore.js';
import { createEmojiContext, resolveEmojis, sampleEmojiNames } from './emojiResolver.js';

export const PANEL_SELECT_ID = 'ticket_panel_select';
const PREFIX = 'tp_edit';
const MAX_EMBEDS = 9; // leaves room for the editor's control panel embed
const MAX_OPTIONS = 25;
const EMBED_LIMIT = 6000;
const IDLE_MS = 14 * 60_000;
const MODAL_MS = 10 * 60_000;
const IGNORABLE_CODES = new Set([10062, 40060]);

const sessions = new Map();

// Remembers which client/guild an emoji context belongs to, so a `:name:` that the resolver
// can't find can still be looked up in the bot's own emoji cache (all servers it is in).
const ctxOwners = new WeakMap();
const rememberCtx = (ctx, client, guild) => {
    if (ctx && typeof ctx === 'object') ctxOwners.set(ctx, { client, guild });
    return ctx;
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export const isValidUrl = (s) => {
    try {
        const u = new URL(s);
        return u.protocol === 'https:' || u.protocol === 'http:';
    } catch {
        return false;
    }
};
export const isValidHex = (s) => /^#?[0-9A-Fa-f]{6}$/.test(s);
export const trunc = (s, n) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s);
export const code = (s, n) => `\`${trunc(String(s).replace(/`/g, 'ˋ').replace(/\n/g, ' '), n)}\``;
export const newId = () => Math.random().toString(36).slice(2, 10);

export function infoColor() {
    try {
        const c = getColor('info');
        if (typeof c === 'number') return c;
    } catch { /* ignore */ }
    return 0x3498db;
}

const freshEmbed = () => ({ title: null, description: null, color: null, footer: null, thumbnail: null, image: null, thumbnailFile: null, imageFile: null });
const embedEmpty = (e) => !e.title && !e.description && !e.footer && !e.thumbnail && !e.image && !e.thumbnailFile && !e.imageFile;

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const KEEP_MARK = 'uploaded image (leave as is to keep)';
export const MAX_QUESTIONS = 5;

/** Questions <-> one line each: "Question text | long | optional" */
function questionsToText(questions = []) {
    return questions.map((q) => `${q.label}${q.long ? ' | long' : ''}${q.required === false ? ' | optional' : ''}`).join('\n');
}
function parseQuestions(text) {
    const out = [];
    const notes = [];
    for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
        const [rawLabel, ...flags] = line.split('|').map((p) => p.trim());
        if (!rawLabel) continue;
        if (out.length >= MAX_QUESTIONS) { notes.push(`only the first ${MAX_QUESTIONS} questions were kept`); break; }
        if (rawLabel.length > 45) notes.push(`"${trunc(rawLabel, 20)}" was cut to 45 characters`);
        const f = flags.map((x) => x.toLowerCase());
        out.push({ label: rawLabel.slice(0, 45), long: f.includes('long'), required: !f.includes('optional') });
    }
    return { questions: out, notes };
}

export async function downloadUpload(file) {
    if (!/^image\/(png|jpe?g|gif|webp)$/.test(file.contentType ?? '') && !/\.(png|jpe?g|gif|webp)$/i.test(file.name ?? '')) throw new Error(`${file.name} is not an image`);
    if ((file.size ?? 0) > MAX_IMAGE_BYTES) throw new Error('the image is bigger than 5 MB');
    const res = await fetch(file.url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error('could not download it');
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > MAX_IMAGE_BYTES) throw new Error('the image is bigger than 5 MB');
    const ext = (file.name?.split('.').pop() || 'png').replace(/[^a-z0-9]/gi, '').slice(0, 4).toLowerCase() || 'png';
    return { ext, b64: buffer.toString('base64') };
}

const assetName = (tag, kind, f) => `tp-${tag}-${kind}.${f.ext}`;
function embedFiles(e, tag) {
    const files = [];
    if (e.imageFile) files.push(new AttachmentBuilder(Buffer.from(e.imageFile.b64, 'base64'), { name: assetName(tag, 'image', e.imageFile) }));
    if (e.thumbnailFile) files.push(new AttachmentBuilder(Buffer.from(e.thumbnailFile.b64, 'base64'), { name: assetName(tag, 'thumb', e.thumbnailFile) }));
    return files;
}

/** The saved panel, or a default built from the old /ticket setup values. */
export function getPanelDesign(config) {
    const saved = config?.ticketPanel;
    if (saved?.embeds?.length) {
        return {
            embeds: saved.embeds.map((e) => ({ ...freshEmbed(), ...e })),
            placeholder: saved.placeholder || 'Select a ticket type…',
            options: (saved.options ?? []).map((o) => ({ id: o.id || newId(), label: o.label, description: o.description ?? null, emoji: o.emoji ?? null, channelName: o.channelName ?? null, questions: Array.isArray(o.questions) ? o.questions : [] })),
        };
    }
    return {
        embeds: [{
            ...freshEmbed(),
            title: 'Support Tickets',
            description: config?.ticketPanelMessage || 'Choose a ticket type below to open a ticket.',
        }],
        placeholder: 'Select a ticket type…',
        options: [{ id: 'general', label: 'General Support', description: 'Ask a question or get help', emoji: '🎫', channelName: null, questions: [] }],
    };
}

/** Turns what the user typed (🎫, :name:, <:name:id>) into a component emoji, or explains why not. */
function parseOptionEmoji(raw, ctx) {
    if (!raw) return { emoji: null };
    const typed = raw.trim();
    const CUSTOM = /^<(a?):([A-Za-z0-9_~]{2,32}):(\d{17,21})>$/;

    // Full custom emoji markup is always usable as typed.
    const direct = typed.match(CUSTOM);
    if (direct) return { emoji: { id: direct[3], name: direct[2], animated: direct[1] === 'a' } };

    const text = resolveEmojis(typed, ctx).text.trim();
    const custom = text.match(CUSTOM);
    if (custom) return { emoji: { id: custom[3], name: custom[2], animated: custom[1] === 'a' } };
    if (!/\s/.test(text) && text.length <= 16 && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(text)) {
        return { emoji: { name: text } };
    }

    // Fix: the resolver couldn't find it, so look the name up in every server the bot is in.
    const named = typed.match(/^:?([A-Za-z0-9_~]{2,32}):?$/);
    if (named) {
        const wanted = named[1].toLowerCase();
        const same = (e) => e?.name?.toLowerCase() === wanted && e.available !== false;
        const owner = ctxOwners.get(ctx);
        const found = owner?.guild?.emojis?.cache?.find(same) ?? owner?.client?.emojis?.cache?.find(same);
        if (found) return { emoji: { id: found.id, name: found.name, animated: !!found.animated } };
    }

    return { emoji: null, warning: `${code(raw, 20)} isn't an emoji the bot can use (paste the emoji, or type :name: for a server emoji)` };
}

// ---------------------------------------------------------------------------
// rendering the real panel
// ---------------------------------------------------------------------------

function buildPanelEmbed(e, ctx, tag = 0) {
    const r = (t, customAllowed = true) => (t ? resolveEmojis(t, ctx, { customAllowed }).text : t);
    const embed = new EmbedBuilder().setColor(e.color && isValidHex(e.color) ? parseInt(e.color.replace('#', ''), 16) : infoColor());
    if (e.title) embed.setTitle(trunc(r(e.title), 256));
    if (e.description) embed.setDescription(trunc(r(e.description), 4096));
    if (e.footer) embed.setFooter({ text: trunc(r(e.footer, false), 2048) });
    if (e.thumbnailFile) embed.setThumbnail(`attachment://${assetName(tag, 'thumb', e.thumbnailFile)}`);
    else if (e.thumbnail && isValidUrl(e.thumbnail)) embed.setThumbnail(e.thumbnail);
    if (e.imageFile) embed.setImage(`attachment://${assetName(tag, 'image', e.imageFile)}`);
    else if (e.image && isValidUrl(e.image)) embed.setImage(e.image);
    return embed;
}

function panelComponents(design, ctx, config, { disabled = false } = {}) {
    if (!design.options.length) {
        return [new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('create_ticket')
                .setLabel(config?.ticketButtonLabel || 'Create Ticket')
                .setStyle(ButtonStyle.Primary)
                .setEmoji('📩')
                .setDisabled(disabled),
        )];
    }
    const select = new StringSelectMenuBuilder()
        .setCustomId(disabled ? 'ticket_panel_preview' : PANEL_SELECT_ID)
        .setPlaceholder(trunc(resolveEmojis(design.placeholder, ctx).text, 150))
        .setMinValues(1)
        .setMaxValues(1)
        .setDisabled(disabled)
        .addOptions(
            design.options.slice(0, MAX_OPTIONS).map((o) => {
                const opt = new StringSelectMenuOptionBuilder().setLabel(trunc(o.label, 100)).setValue(o.id);
                if (o.description) opt.setDescription(trunc(o.description, 100));
                const { emoji } = parseOptionEmoji(o.emoji, ctx);
                if (emoji) opt.setEmoji(emoji);
                return opt;
            }),
        );
    return [new ActionRowBuilder().addComponents(select)];
}

/** The message posted in the panel channel. */
export function renderPanelMessage(design, ctx, config, opts = {}) {
    const used = design.embeds.filter((e) => !embedEmpty(e));
    const embeds = used.map((e, n) => buildPanelEmbed(e, ctx, n));
    const files = used.flatMap((e, n) => embedFiles(e, n));
    return { embeds, files, components: panelComponents(design, ctx, config, opts), allowedMentions: { parse: [] } };
}

function panelProblems(design, ctx) {
    const problems = [];
    const embeds = design.embeds.filter((e) => !embedEmpty(e)).map((e, n) => buildPanelEmbed(e, ctx, n));
    if (!embeds.length) problems.push('add some text or an image to at least one embed');
    const size = embeds.reduce((n, e) => {
        const d = e.data;
        return n + (d.title?.length ?? 0) + (d.description?.length ?? 0) + (d.footer?.text?.length ?? 0);
    }, 0);
    if (size > EMBED_LIMIT) problems.push(`all embeds together use ${size}/${EMBED_LIMIT} characters`);
    return problems;
}

/** Saves copies of ticket images and re-attaches them on the posted panel (done once per panel). */
export async function repairTicketImages(client, guild) {
    const config = await getGuildConfig(client, guild.id);
    for (const w of Object.values(config?.ticketWelcome ?? {})) {
        for (const url of [w?.image, w?.thumbnail]) if (url) await keepImage(client, url);
    }
    const messageId = config?.ticketPanelMessageId;
    if (config?.ticketPanelChannelId === PV_PANEL_CHANNEL_ID) return; // that panel ships its own pictures
    const design = getPanelDesign(config);
    if (!messageId || !design.embeds.some((e) => e.image || e.thumbnail)) return;
    const done = `imgfix:${messageId}`;
    if (await client.db.get(done)) return;
    const message = await guild.channels.cache.get(config.ticketPanelChannelId)?.messages.fetch(messageId).catch(() => null);
    if (!message) return;
    const ctx = await createEmojiContext(client, guild);
    const payload = renderPanelMessage(design, ctx, config);
    const pinned = await pinImages(client, payload.embeds);
    if (pinned.missing.length || !pinned.files.length) return;
    payload.files.push(...pinned.files);
    await message.edit({ ...payload, attachments: [] });
    await client.db.set(done, true);
}

// ---------------------------------------------------------------------------
// Primo Victoria panel
// ---------------------------------------------------------------------------

const PV_EMOJIS = ['<:emoji_1:1582959550351544380>', '<:emoji_2:1582959585231114401>', '<:emoji_3:1582959619360161945>'];

export function renderPvMessage(design, ctx, config) {
    const options = design.options.map((o, i) => ({ ...o, emoji: o.emoji || PV_EMOJIS[i] || null }));
    return buildPvPanel(panelComponents({ ...design, options }, ctx, config));
}

const isPvMessage = (message) => message?.channelId === PV_PANEL_CHANNEL_ID && message.flags?.has(MessageFlags.IsComponentsV2);

export async function postPvPanel(client, channel) {
    const done = `pvpanel:v1:${channel.guild.id}`;
    if (await client.db.get(done)) return;
    const config = (await getGuildConfig(client, channel.guild.id)) || {};
    const ctx = await createEmojiContext(client, channel.guild);
    const message = await channel.send(renderPvMessage(getPanelDesign(config), ctx, config));
    await client.db.set(done, message.id);
    config.ticketPanelChannelId = channel.id;
    config.ticketPanelMessageId = message.id;
    await setGuildConfig(client, channel.guild.id, config);
}

// ---------------------------------------------------------------------------
// live panel: someone picks a ticket type
// ---------------------------------------------------------------------------

export async function handleTicketPanelSelect(interaction, client) {
    const config = await getGuildConfig(client, interaction.guildId);
    const design = getPanelDesign(config);
    const option = design.options.find((o) => o.id === interaction.values[0]);
    const reason = option ? option.label : 'Support';
    const questions = (option?.questions ?? []).slice(0, MAX_QUESTIONS);

    let replyTo = interaction;
    let answers = [];
    try {
        if (questions.length) {
            const modalId = `tpf-${interaction.id}`;
            const modal = new ModalBuilder().setCustomId(modalId).setTitle(trunc(option.label, 45));
            questions.forEach((q, n) => modal.addLabelComponents(
                new LabelBuilder().setLabel(trunc(q.label, 45)).setTextInputComponent(
                    new TextInputBuilder().setCustomId(`q${n}`).setStyle(q.long ? TextInputStyle.Paragraph : TextInputStyle.Short).setRequired(q.required !== false).setMaxLength(q.long ? 1000 : 300),
                ),
            ));
            await interaction.showModal(modal);
            const submitted = await interaction.awaitModalSubmit({ time: MODAL_MS, filter: (m) => m.customId === modalId && m.user.id === interaction.user.id }).catch(() => null);
            if (!submitted) return;
            replyTo = submitted;
            answers = questions.map((q, n) => ({ question: q.label, answer: readText(submitted, `q${n}`) }));
        }
        await replyTo.deferReply({ flags: MessageFlags.Ephemeral });

        const { channel } = await createTicket(interaction.guild, interaction.member, config?.ticketCategoryId || null, reason, 'none', {
            channelNameTemplate: option?.channelName || null,
            typeId: option?.id,
            answers,
        });
        await replyTo.editReply({ content: `✅ Your **${trunc(reason, 80)}** ticket has been created: ${channel}` });
    } catch (error) {
        logger.warn(`[TicketPanel] Could not open ticket for ${interaction.user.id}: ${error.message}`);
        const content = `❌ ${error.userMessage || 'Could not create your ticket. Please try again in a moment.'}`;
        if (replyTo.deferred || replyTo.replied) await replyTo.editReply({ content }).catch(() => {});
        else await replyTo.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
    } finally {
        // Reset the dropdown so the same option can be picked again later.
        if (isPvMessage(interaction.message)) {
            const ctx = await createEmojiContext(client, interaction.guild);
            await interaction.message.edit({ ...renderPvMessage(design, ctx, config), attachments: [] }).catch(() => {});
        } else {
            await interaction.message.edit({ components: interaction.message.components }).catch(() => {});
        }
    }
}

// ---------------------------------------------------------------------------
// editor
// ---------------------------------------------------------------------------

function editorRows(session) {
    const d = session.design;
    const id = (a) => `${PREFIX}:${session.sid}:${a}`;
    const btn = (a, label, style, disabled = false) => new ButtonBuilder().setCustomId(id(a)).setLabel(label).setStyle(style).setDisabled(disabled);

    const channel = new ChannelSelectMenuBuilder()
        .setCustomId(id('channel'))
        .setPlaceholder('Panel channel…')
        .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setMinValues(1)
        .setMaxValues(1);
    if (session.channelId) channel.setDefaultChannels(session.channelId);

    const embedSelect = new StringSelectMenuBuilder()
        .setCustomId(id('embed'))
        .setPlaceholder('Choose which embed to edit…')
        .addOptions(
            ...d.embeds.map((e, i) =>
                new StringSelectMenuOptionBuilder()
                    .setLabel(trunc(`Embed ${i + 1}: ${e.title || e.description || (e.image ? '(image)' : '(empty)')}`.replace(/\n/g, ' '), 100))
                    .setValue(String(i))
                    .setDefault(i === session.active),
            ),
            ...(d.embeds.length < MAX_EMBEDS
                ? [new StringSelectMenuOptionBuilder().setLabel('➕ Add another embed').setDescription('Stacks a new embed under the others').setValue('new')]
                : []),
        );

    const optionSelect = new StringSelectMenuBuilder()
        .setCustomId(id('option'))
        .setPlaceholder('Edit the ticket dropdown…')
        .addOptions(
            ...d.options.map((o, i) => {
                const opt = new StringSelectMenuOptionBuilder()
                    .setLabel(trunc(`${i + 1}. ${o.label}`, 100))
                    .setDescription(trunc(o.description || 'No description', 100))
                    .setValue(o.id);
                const { emoji } = parseOptionEmoji(o.emoji, session.ctx);
                if (emoji) opt.setEmoji(emoji);
                return opt;
            }),
            ...(d.options.length < MAX_OPTIONS
                ? [new StringSelectMenuOptionBuilder().setLabel('➕ Add a ticket type').setDescription('Adds a new option to the dropdown').setValue('new')]
                : []),
        );

    return [
        new ActionRowBuilder().addComponents(channel),
        new ActionRowBuilder().addComponents(embedSelect),
        new ActionRowBuilder().addComponents(optionSelect),
        new ActionRowBuilder().addComponents(
            btn('text', 'Edit Text', ButtonStyle.Primary),
            btn('images', 'Images', ButtonStyle.Primary),
            btn('placeholder', 'Dropdown Text', ButtonStyle.Secondary),
            btn('removeembed', `Remove Embed ${session.active + 1}`, ButtonStyle.Danger, d.embeds.length <= 1),
            btn('emojihelp', 'Emoji Help', ButtonStyle.Secondary),
        ),
        new ActionRowBuilder().addComponents(
            btn('preview', 'Preview Panel', ButtonStyle.Secondary),
            btn('questions', 'Ticket Questions', ButtonStyle.Primary),
            btn('staff', 'Staff Roles', ButtonStyle.Secondary),
            btn('publish', 'Save & Publish', ButtonStyle.Success),
            btn('close', 'Close', ButtonStyle.Danger),
        ),
    ];
}

function renderEditor(session) {
    const d = session.design;
    const e = d.embeds[session.active];
    const warnings = [];
    for (const o of d.options) {
        const p = parseOptionEmoji(o.emoji, session.ctx);
        if (p.warning) warnings.push(`Option "${trunc(o.label, 30)}": ${p.warning}`);
    }
    const problems = panelProblems(d, session.ctx);
    const lines = [
        `**Panel channel** › ${session.channelId ? `<#${session.channelId}>` : '`Pick one below`'}`,
        `**Embeds** › ${d.embeds.length} / ${MAX_EMBEDS} · editing **embed ${session.active + 1}**`,
        `**Title** › ${e.title ? code(e.title, 40) : '`Not set`'}`,
        `**Description** › ${e.description ? `${e.description.length} character(s)` : '`Not set`'}`,
        `**Color** › ${e.color ? code(e.color, 8) : '`Default`'} · **Footer** › ${e.footer ? code(e.footer, 30) : '`Not set`'}`,
        `**Small image** › ${e.thumbnail || e.thumbnailFile ? '✅ Set' : '`Not set`'} · **Large image** › ${e.image || e.imageFile ? '✅ Set' : '`Not set`'}`,
        `**Forms** › ${d.options.filter((o) => o.questions?.length).length} of ${d.options.length} ticket type(s) ask questions`,
        `**Dropdown** › ${d.options.length ? `${d.options.length} ticket type(s) · ${code(d.placeholder, 40)}` : '`No options, so the old Create Ticket button is used`'}`,
    ];
    const notes = [...problems.map((p) => `⛔ ${p}`), ...warnings.slice(0, 4).map((w) => `⚠️ ${w}`)];
    if (d.embeds.length > 1) notes.push('ℹ️ The preview above shows the selected embed. Press **Preview Panel** to see everything');
    const text = `${lines.join('\n')}${notes.length ? `\n\n${notes.join('\n')}` : ''}${session.status ? `\n\n${session.status}` : ''}`;

    const preview = embedEmpty(e)
        ? new EmbedBuilder().setColor(infoColor()).setDescription('*(Empty embed: use Edit Text or Images)*')
        : buildPanelEmbed(e, session.ctx, 0);
    const panel = new EmbedBuilder()
        .setTitle('Ticket Panel Editor')
        .setDescription(trunc(text, 4000))
        .setColor(infoColor())
        .setFooter({ text: 'Nothing is saved until you press Save & Publish · closes after 14 min of inactivity' });

    return { content: '', embeds: [preview, panel], files: embedEmpty(e) ? [] : embedFiles(e, 0), attachments: [], components: editorRows(session), allowedMentions: { parse: [] } };
}

// --- modals ---------------------------------------------------------------

export function textLabel(id, label, { value, max, style = TextInputStyle.Short, required = false, placeholder, description }) {
    const input = new TextInputBuilder().setCustomId(id).setStyle(style).setRequired(required).setMaxLength(max);
    if (value) input.setValue(String(value).slice(0, max));
    if (placeholder) input.setPlaceholder(placeholder.slice(0, 100));
    const l = new LabelBuilder().setLabel(label).setTextInputComponent(input);
    if (description) l.setDescription(description.slice(0, 100));
    return l;
}
export const fileLabel = (id, label) => new LabelBuilder().setLabel(label).setFileUploadComponent(new FileUploadBuilder().setCustomId(id).setRequired(false));
const EMOJI_HINT = 'Paste emojis, or type :name: for server emojis';

const MODALS = {
    text: (s) => {
        const e = s.design.embeds[s.active];
        return new ModalBuilder().setTitle(`Edit Text (embed ${s.active + 1})`).addLabelComponents(
            textLabel('title', 'Title', { value: e.title, max: 256, description: EMOJI_HINT }),
            textLabel('description', 'Description', { value: e.description, max: 4000, style: TextInputStyle.Paragraph, description: `${EMOJI_HINT}. Markdown works.` }),
            textLabel('color', 'Color (hex, optional)', { value: e.color, max: 7, placeholder: '#5865F2' }),
            textLabel('footer', 'Footer (optional)', { value: e.footer, max: 2048, description: 'Server emojis show as :name: in footers' }),
        );
    },
    images: (s) => {
        const e = s.design.embeds[s.active];
        return new ModalBuilder().setTitle(`Images (embed ${s.active + 1})`).addLabelComponents(
            textLabel('thumbnail', 'Small image link (top right)', { value: e.thumbnailFile ? KEEP_MARK : e.thumbnail, max: 1000, placeholder: 'https://example.com/logo.png', description: 'Blank = remove' }),
            fileLabel('thumbnail_file', 'Or upload the small image'),
            textLabel('image', 'Large image / banner link', { value: e.imageFile ? KEEP_MARK : e.image, max: 1000, placeholder: 'https://example.com/banner.png', description: 'Shown full width at the bottom. Blank = remove' }),
            fileLabel('image_file', 'Or upload the large image'),
        );
    },
    questions: (s, optId) => {
        const o = s.design.options.find((x) => x.id === optId);
        return new ModalBuilder().setTitle(trunc(`Questions: ${o?.label ?? ''}`, 45)).addLabelComponents(
            textLabel('questions', 'One question per line (max 5)', {
                value: questionsToText(o?.questions), max: 1000, style: TextInputStyle.Paragraph,
                placeholder: 'Why do you want to join? | long\nHow old are you? | optional',
                description: 'Add | long for a big box, | optional to make it optional',
            }),
        );
    },
    placeholder: (s) =>
        new ModalBuilder().setTitle('Dropdown Text').addLabelComponents(
            textLabel('placeholder', 'Text shown on the dropdown', { value: s.design.placeholder, max: 150, required: true, placeholder: 'Select a ticket type…' }),
        ),
    option: (s, optId) => {
        const o = s.design.options.find((x) => x.id === optId);
        const modal = new ModalBuilder().setTitle(o ? 'Edit Ticket Type' : 'Add Ticket Type').addLabelComponents(
            textLabel('label', 'Name', { value: o?.label, max: 100, required: true, placeholder: 'General Support' }),
            textLabel('description', 'Description (optional)', { value: o?.description, max: 100, placeholder: 'Ask a question or get help' }),
            textLabel('emoji', 'Emoji (optional)', { value: o?.emoji, max: 100, placeholder: '🎫 or :your_emoji:', description: 'Paste an emoji, or type :name: for a server emoji' }),
            textLabel('channelName', 'Ticket channel name (optional)', { value: o?.channelName, max: 60, placeholder: 'joinpv', description: 'Just the name. The number (01, 02...) is added automatically' }),
        );
        if (o) {
            modal.addLabelComponents(
                new LabelBuilder().setLabel('Remove this ticket type?').setRadioGroupComponent(
                    new RadioGroupBuilder().setCustomId('delete').setRequired(false).addOptions([
                        { label: 'Keep it', value: 'keep', default: true },
                        { label: 'Remove it', value: 'delete' },
                    ]),
                ),
            );
        }
        return modal;
    },
};

export const readText = (m, id) => {
    try {
        return m.fields.getTextInputValue(id)?.trim() ?? '';
    } catch {
        return '';
    }
};
export const readRadio = (m, id) => {
    try {
        return m.fields.getRadioGroup(id) ?? null;
    } catch {
        return null;
    }
};

export const readFile = (m, id) => {
    try {
        const found = m.fields.getUploadedFiles(id);
        return found ? [...found.values()][0] ?? null : null;
    } catch {
        return null;
    }
};

async function promptModal(session, i, kind, arg) {
    const modalId = `${PREFIX}:${session.sid}:modal:${kind}:${Date.now()}`;
    await i.showModal(MODALS[kind](session, arg).setCustomId(modalId));
    try {
        const m = await i.awaitModalSubmit({ time: MODAL_MS, filter: (x) => x.customId === modalId && x.user.id === session.userId });
        session.lastInteraction = m;
        return m;
    } catch {
        return null;
    }
}

// --- actions --------------------------------------------------------------

async function publish(session, i) {
    const d = session.design;
    const problems = panelProblems(d, session.ctx);
    if (!session.channelId) problems.unshift('pick the panel channel first');

    let channel = null;
    if (!problems.length) {
        channel = await i.guild.channels.fetch(session.channelId).catch(() => null);
        if (!channel?.isTextBased?.()) problems.push('that channel no longer exists');
    }
    if (channel) {
        const me = i.guild.members.me ?? (await i.guild.members.fetchMe());
        const missing = [
            [PermissionFlagsBits.ViewChannel, 'View Channel'],
            [PermissionFlagsBits.SendMessages, 'Send Messages'],
            [PermissionFlagsBits.EmbedLinks, 'Embed Links'],
        ].filter(([f]) => !channel.permissionsFor(me)?.has(f)).map(([, n]) => n);
        if (missing.length) problems.push(`I need **${missing.join(', ')}** in <#${channel.id}>`);
    }
    if (problems.length) {
        session.status = `⛔ Not published: ${problems.join('; ')}`;
        return i.update(renderEditor(session));
    }

    await i.deferUpdate();
    const config = (await getGuildConfig(i.client, i.guildId)) || {};
    const pv = channel.id === PV_PANEL_CHANNEL_ID; // this channel keeps the Primo Victoria look
    const payload = pv ? renderPvMessage(d, session.ctx, config) : renderPanelMessage(d, session.ctx, config);
    if (!pv) payload.files.push(...(await pinImages(i.client, payload.embeds)).files);

    let message = null;
    try {
        // Edit the existing panel when it is in the same channel, otherwise post a new one.
        if (config.ticketPanelMessageId && config.ticketPanelChannelId === channel.id) {
            const old = await channel.messages.fetch(config.ticketPanelMessageId).catch(() => null);
            // a picture-style panel and an embed panel cannot be edited into each other
            if (old && Boolean(old.flags?.has(MessageFlags.IsComponentsV2)) === pv) message = await old.edit({ ...payload, attachments: [] });
            else if (old && pv) await old.delete().catch(() => {});
        }
        if (!message) message = await channel.send(payload);
    } catch (error) {
        logger.warn(`[TicketPanel] Publish failed in guild ${i.guildId}: ${error.message}`);
        session.status = `⛔ Discord rejected the panel: ${trunc(error.message, 200)}`;
        return i.editReply(renderEditor(session));
    }

    config.ticketPanel = {
        embeds: d.embeds.map((e) => ({ ...e })),
        placeholder: d.placeholder,
        options: d.options.map((o) => ({ ...o })),
    };
    config.ticketPanelChannelId = channel.id;
    config.ticketPanelMessageId = message.id;
    await setGuildConfig(i.client, i.guildId, config);

    session.status = `✅ Saved and published in <#${channel.id}>: [view panel](${message.url})`;
    logger.info(`[TicketPanel] ${i.user.tag} published the ticket panel in #${channel.name} (${i.guildId})`);
    return i.editReply(renderEditor(session));
}

/** Private menu for the roles that can see and handle tickets. Saves as soon as they are picked. */
async function chooseStaffRoles(i) {
    const current = getStaffRoleIds(await getGuildConfig(i.client, i.guildId)).filter((id) => i.guild.roles.cache.has(id));
    const customId = `tpstaff-${i.id}`;
    const select = new RoleSelectMenuBuilder().setCustomId(customId).setPlaceholder('Pick the staff roles…').setMinValues(0).setMaxValues(15);
    if (current.length) select.setDefaultRoles(...current);
    await i.reply({
        content: '🛡️ **Ticket staff roles**\nThese roles can see, claim, close and manage tickets, and get pinged on new ones. This saves as soon as you close the menu.',
        components: [new ActionRowBuilder().addComponents(select)],
        flags: MessageFlags.Ephemeral,
    });
    const reply = await i.fetchReply();
    const picked = await reply.awaitMessageComponent({ time: 3 * 60_000, filter: (x) => x.customId === customId && x.user.id === i.user.id }).catch(() => null);
    if (!picked) return;
    await picked.deferUpdate();

    const config = (await getGuildConfig(i.client, i.guildId)) || {};
    const before = getStaffRoleIds(config);
    const next = [...picked.values].filter((id) => id !== i.guildId);
    setStaffRoleIds(config, next);
    await setGuildConfig(i.client, i.guildId, config);

    const prefix = `guild:${i.guildId}:ticket:`;
    const keys = await i.client.db.list(prefix).catch(() => []);
    const open = [];
    for (const key of Array.isArray(keys) ? keys : []) {
        const channelId = key.slice(prefix.length);
        if (/^\d+$/.test(channelId) && i.guild.channels.cache.has(channelId)) open.push(channelId);
    }
    const updated = await applyStaffAccess(i.guild, next, before.filter((id) => !next.includes(id)), open);
    await picked.editReply({
        content: `✅ Ticket staff roles: ${next.map((id) => `<@&${id}>`).join(' ') || '**none** (only people with Manage Channels)'}\n-# Updated ${updated} existing ticket channel${updated === 1 ? '' : 's'}.`,
        components: [],
        allowedMentions: { parse: [] },
    });
}

async function handleAction(session, i, action) {
    const d = session.design;
    const e = d.embeds[session.active];

    switch (action) {
        case 'channel':
            session.channelId = i.values[0];
            session.status = `✅ The panel will be published in <#${session.channelId}>`;
            return i.update(renderEditor(session));

        case 'embed': {
            const v = i.values[0];
            if (v === 'new') {
                d.embeds.push(freshEmbed());
                session.active = d.embeds.length - 1;
                session.status = `✅ Added embed ${session.active + 1}. Use **Edit Text** and **Images** to fill it`;
            } else {
                session.active = Math.min(Number.parseInt(v, 10) || 0, d.embeds.length - 1);
                session.status = `✅ Now editing embed ${session.active + 1}`;
            }
            return i.update(renderEditor(session));
        }

        case 'removeembed':
            if (d.embeds.length > 1) {
                d.embeds.splice(session.active, 1);
                session.status = `✅ Removed embed ${session.active + 1}`;
                session.active = Math.min(session.active, d.embeds.length - 1);
            }
            return i.update(renderEditor(session));

        case 'text': {
            const m = await promptModal(session, i, 'text');
            if (!m) return;
            e.title = readText(m, 'title') || null;
            e.description = readText(m, 'description') || null;
            e.footer = readText(m, 'footer') || null;
            const color = readText(m, 'color');
            if (color && !isValidHex(color)) session.status = `⚠️ Text saved, but ${code(color, 10)} isn't a hex color (use #RRGGBB)`;
            else {
                e.color = color ? `#${color.replace('#', '').toUpperCase()}` : null;
                session.status = '✅ Text updated';
            }
            return m.update(renderEditor(session));
        }

        case 'images': {
            const m = await promptModal(session, i, 'images');
            if (!m) return;
            const bad = [];
            for (const [name, urlKey, fileKey, urlField, fileField] of [
                ['small image', 'thumbnail', 'thumbnailFile', 'thumbnail', 'thumbnail_file'],
                ['large image', 'image', 'imageFile', 'image', 'image_file'],
            ]) {
                const text = readText(m, urlField);
                const file = readFile(m, fileField);
                if (file) {
                    try {
                        e[fileKey] = await downloadUpload(file);
                        e[urlKey] = null;
                    } catch (error) {
                        bad.push(`${name}: ${error.message}`);
                    }
                } else if (text === KEEP_MARK) {
                    // keep the uploaded one
                } else if (text) {
                    if (isValidUrl(text)) { e[urlKey] = text; e[fileKey] = null; } else bad.push(`${name}: not a valid https:// link`);
                } else {
                    e[urlKey] = null;
                    e[fileKey] = null;
                }
            }
            session.status = bad.length ? `⚠️ ${bad.join('; ')} (kept the previous one)` : '✅ Images updated';
            return m.update(renderEditor(session));
        }

        case 'placeholder': {
            const m = await promptModal(session, i, 'placeholder');
            if (!m) return;
            d.placeholder = readText(m, 'placeholder') || 'Select a ticket type…';
            session.status = '✅ Dropdown text updated';
            return m.update(renderEditor(session));
        }

        case 'option': {
            const v = i.values[0];
            const existing = d.options.find((o) => o.id === v);
            const m = await promptModal(session, i, 'option', existing?.id);
            if (!m) return;
            if (existing && readRadio(m, 'delete') === 'delete') {
                d.options = d.options.filter((o) => o.id !== existing.id);
                session.status = `✅ Removed "${trunc(existing.label, 40)}"${d.options.length ? '' : '. With no options, the panel uses the Create Ticket button'}`;
                return m.update(renderEditor(session));
            }
            const option = existing ?? { id: newId() };
            option.label = readText(m, 'label') || 'Support';
            option.description = readText(m, 'description') || null;
            option.emoji = readText(m, 'emoji') || null;
            option.channelName = readText(m, 'channelName') || null;
            option.questions = option.questions ?? [];
            if (!existing) d.options.push(option);
            const { warning } = parseOptionEmoji(option.emoji, session.ctx);
            session.status = warning
                ? `⚠️ Saved, but ${warning}. The option will show without an emoji`
                : `✅ ${existing ? 'Updated' : 'Added'} "${trunc(option.label, 40)}"`;
            return m.update(renderEditor(session));
        }

        case 'questions': {
            if (!d.options.length) return i.reply({ content: 'Add a ticket type to the dropdown first.', flags: MessageFlags.Ephemeral });
            const pick = new StringSelectMenuBuilder()
                .setCustomId(`${PREFIX}:${session.sid}:qpick`)
                .setPlaceholder('Which ticket type gets the questions?')
                .addOptions(d.options.slice(0, MAX_OPTIONS).map((o) => new StringSelectMenuOptionBuilder()
                    .setLabel(trunc(o.label, 100))
                    .setDescription(o.questions?.length ? `${o.questions.length} question(s)` : 'No questions yet')
                    .setValue(o.id)));
            const reply = await i.reply({
                content: 'Pick a ticket type. When someone opens that type, they fill in a form first, and their answers are posted in the ticket.',
                components: [new ActionRowBuilder().addComponents(pick)],
                flags: MessageFlags.Ephemeral,
                fetchReply: true,
            });
            const chosen = await reply.awaitMessageComponent({ time: 120_000, filter: (x) => x.user.id === session.userId }).catch(() => null);
            if (!chosen) return;
            const option = d.options.find((o) => o.id === chosen.values[0]);
            if (!option) return chosen.update({ content: 'That ticket type no longer exists.', components: [] });
            const m = await promptModal(session, chosen, 'questions', option.id);
            if (!m) return;
            const parsed = parseQuestions(readText(m, 'questions'));
            option.questions = parsed.questions;
            session.status = parsed.questions.length
                ? `✅ "${trunc(option.label, 40)}" now asks ${parsed.questions.length} question(s)${parsed.notes.length ? ` (${parsed.notes.join('; ')})` : ''}`
                : `✅ "${trunc(option.label, 40)}" has no questions, so it opens a ticket straight away`;
            await m.update({ content: session.status, components: [] }).catch(() => {});
            return session.root?.editReply(renderEditor(session)).catch(() => {});
        }

        case 'preview': {
            const config = (await getGuildConfig(i.client, i.guildId)) || {};
            const payload = renderPanelMessage(d, session.ctx, config, { disabled: true });
            if (!payload.embeds.length) return i.reply({ content: 'The panel is empty. Add some text or an image first.', flags: MessageFlags.Ephemeral });
            return i.reply({ ...payload, content: '-# Preview: the dropdown is disabled here', flags: MessageFlags.Ephemeral });
        }

        case 'publish':
            return publish(session, i);

        case 'emojihelp': {
            session.ctx = rememberCtx(await createEmojiContext(i.client, i.guild, { refresh: true }), i.client, i.guild);
            const names = sampleEmojiNames(session.ctx, 15);
            const lines = [
                '**Emojis in the ticket panel**',
                '• Paste standard emojis directly (Windows `Win + .`, Mac `Ctrl + Cmd + Space`, phone emoji keyboard).',
                '• For server emojis, type `:emoji_name:`. This works in titles, descriptions and dropdown options.',
                '• Footers can\'t show server emojis, so they appear as `:name:` there.',
            ];
            if (names.length) lines.push('', `**Emojis the bot can use:** ${names.map((n) => `\`:${n}:\``).join(' ')}`);
            return i.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });
        }

        case 'staff':
            return chooseStaffRoles(i);

        case 'close':
            session.collector?.stop('closed');
            return i.update({ content: 'Ticket panel editor closed.', embeds: [], components: [] });

        default:
            return i.deferUpdate();
    }
}

/** Opens the editor. The interaction must already be deferred (ephemeral). */
export async function openTicketPanelEditor(interaction, client) {
    const config = (await getGuildConfig(client, interaction.guildId)) || {};
    const session = {
        sid: interaction.id,
        userId: interaction.user.id,
        guildId: interaction.guildId,
        design: getPanelDesign(config),
        channelId: config.ticketPanelChannelId || null,
        active: 0,
        ctx: rememberCtx(await createEmojiContext(client, interaction.guild), client, interaction.guild),
        status: config.ticketPanel ? null : 'ℹ️ Started from a default design. Your current panel is only replaced when you press **Save & Publish**',
        lastInteraction: interaction,
        root: interaction,
    };

    const key = `${session.guildId}:${session.userId}`;
    sessions.get(key)?.collector?.stop('replaced');
    sessions.set(key, session);

    await interaction.editReply(renderEditor(session));
    const message = await interaction.fetchReply();

    const collector = message.createMessageComponentCollector({
        idle: IDLE_MS,
        filter: (i) => i.user.id === session.userId && i.customId.startsWith(`${PREFIX}:${session.sid}:`),
    });
    session.collector = collector;

    collector.on('collect', async (i) => {
        session.lastInteraction = i;
        const action = i.customId.split(':')[2];
        try {
            await handleAction(session, i, action);
        } catch (error) {
            if (IGNORABLE_CODES.has(error?.code)) return;
            logger.error(`[TicketPanel] Editor action "${action}" failed:`, error);
            const content = '❌ That action failed. Your changes are still here, so please try again.';
            try {
                if (i.deferred || i.replied) await i.followUp({ content, flags: MessageFlags.Ephemeral });
                else await i.reply({ content, flags: MessageFlags.Ephemeral });
            } catch { /* ignore */ }
        }
    });

    collector.on('end', async (_c, reason) => {
        if (sessions.get(key) === session) sessions.delete(key);
        if (reason === 'closed') return;
        const note = reason === 'idle' ? 'Ticket panel editor closed after inactivity. Unsaved changes were discarded.' : 'Editor closed because you opened a new one.';
        await session.lastInteraction?.editReply({ message: message.id, content: note, embeds: [], components: [] }).catch(() => {});
    });
}
