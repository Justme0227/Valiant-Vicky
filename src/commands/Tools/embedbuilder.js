import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ActionRowBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    ChannelSelectMenuBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    ChannelType,
    EmbedBuilder,
    LabelBuilder,
    RadioGroupBuilder,
    ContainerBuilder,
    TextDisplayBuilder,
    SeparatorBuilder,
    SeparatorSpacingSize,
    SectionBuilder,
    ThumbnailBuilder,
    MediaGalleryBuilder,
    MediaGalleryItemBuilder,
    AttachmentBuilder,
    FileUploadBuilder,
} from 'discord.js';
import { RichEmbed } from '../../utils/richEmbed.js';
import { downloadImage, isAttachmentUrl, rehostImages } from '../../utils/imageHost.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';
import { getColor } from '../../config/bot.js';
import { createEmojiContext, resolveEmojis, sampleEmojiNames } from '../../utils/emojiResolver.js';
import {
    PREVIEW_PREFIX,
    buildRows,
    handleManager,
    hasReply,
    loadHiddenMessage,
    renderManager,
    rowsNeeded,
    saveHiddenMessage,
    MAX_ROWS,
} from '../../utils/hiddenComponents.js';

/*
 * /embedbuilder — build and post classic embeds OR Components V2 containers.
 *
 * One message can hold several "blocks": each block becomes its own embed (classic, up to 10)
 * or its own container (Components V2). Every block has its own author, title, description,
 * thumbnail, large image(s), fields, footer, color and timestamp.
 *
 * Interaction safety:
 *  - Custom IDs carry a per-session id; the collector listens on the dashboard message only.
 *  - Every modal opening gets a unique ID, so a dismissed modal can't double-handle a submit.
 *  - The dashboard is always edited through the interaction that triggered the change.
 *  - "Already acknowledged" / "Unknown interaction" errors (10040/10062/40060) are logged only.
 *    If they happen a lot, another handler (your global interactionCreate router) is answering
 *    these buttons first — it must ignore custom IDs that start with "eb_main:".
 */

const PREFIX = 'eb_main';
const MAX_FIELDS = 25;
const MAX_BLOCKS = 10;
const MAX_GALLERY = 10;
const IDLE_MS = 14 * 60_000;
const MODAL_MS = 10 * 60_000;
const EMBED_LIMIT = 6000;
const V2_TEXT_LIMIT = 4000;
const V2_COMPONENT_LIMIT = 40;
const IGNORABLE_CODES = new Set([10062, 40060]);

const COLOR_PRESETS = [
    { label: 'Default (bot color)', value: 'default' },
    { label: 'Primary (Blue)', value: '#336699' },
    { label: 'Success (Green)', value: '#57F287' },
    { label: 'Error (Red)', value: '#ED4245' },
    { label: 'Warning (Yellow)', value: '#FEE75C' },
    { label: 'Info (Bright Blue)', value: '#3498DB' },
    { label: 'Blurple (Discord)', value: '#5865F2' },
    { label: 'Fuchsia', value: '#EB459E' },
    { label: 'Gold', value: '#F1C40F' },
    { label: 'White', value: '#FFFFFF' },
    { label: 'Dark', value: '#202225' },
    { label: 'No color (containers only)', value: 'none' },
];

const sessions = new Map(); // `${guildId}:${userId}` -> session

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const isValidUrl = (str) => {
    try {
        const u = new URL(str);
        return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
        return false;
    }
};
// Images the bot re-hosts on the message itself (attachment://name) count as valid media links too
const isMediaUrl = (str) => isAttachmentUrl(str) || isValidUrl(str);
const isValidHex = (str) => /^#?[0-9A-Fa-f]{6}$/.test(str);
const normHex = (str) => `#${str.replace(/^#/, '').toUpperCase()}`;
const trunc = (str, n) => (str.length > n ? `${str.slice(0, Math.max(0, n - 1))}…` : str);
const safeCode = (str, n) => `\`${trunc(String(str).replace(/`/g, 'ˋ').replace(/\n/g, ' '), n)}\``;

function botColor(name, fallback) {
    try {
        const c = getColor(name);
        if (typeof c === 'number' && Number.isFinite(c)) return c;
    } catch { /* fall through */ }
    return fallback;
}
const defaultColor = () => botColor('primary', 0x336699);
const infoColor = () => botColor('info', 0x3498db);

function colorInt(block) {
    if (block.color === 'none') return null;
    if (block.color && isValidHex(block.color)) return parseInt(block.color.replace('#', ''), 16);
    return defaultColor();
}

function freshBlock() {
    return {
        title: null,
        description: null,
        color: null, // null = default, '#RRGGBB', or 'none'
        author: null, // { name, iconUrl, url }
        footer: null, // { text, iconUrl }
        thumbnail: null,
        images: [], // large image URLs (embeds use the first one)
        timestamp: false,
        fields: [],
    };
}
const freshState = (format) => ({ format, channelId: null, blocks: [freshBlock()], active: 0, components: [] });

const blockEmpty = (b) => !b.title && !b.description && !b.fields.length && !b.author?.name && !b.footer?.text && !b.images.length && !b.thumbnail;
const blockName = (b, i) => `${i + 1}. ${b.title ? trunc(b.title.replace(/\n/g, ' '), 60) : b.description ? trunc(b.description.replace(/\n/g, ' '), 60) : '(empty)'}`;
const activeBlock = (s) => s.blocks[s.active] ?? s.blocks[0];
const unit = (s) => (s.format === 'embed' ? 'embed' : 'container');

// ---------------------------------------------------------------------------
// emoji resolution
// ---------------------------------------------------------------------------

/** Resolves emojis in one block. Returns display-ready text plus warnings. */
function resolveBlock(block, ctx, format, label) {
    const warnings = [];
    let external = false;
    const embed = format === 'embed';
    const r = (text, where, customAllowed = true) => {
        if (!text) return text;
        const out = resolveEmojis(text, ctx, { customAllowed, where: `${label}${where}` });
        warnings.push(...out.warnings);
        if (out.external) external = true;
        return out.text;
    };
    return {
        title: r(block.title, 'title'),
        description: r(block.description, 'description'),
        author: block.author?.name ? { ...block.author, name: r(block.author.name, 'author', !embed) } : null,
        footer: block.footer?.text ? { ...block.footer, text: r(block.footer.text, 'footer', !embed) } : null,
        fields: block.fields.map((f, i) => ({ ...f, name: r(f.name, `field ${i + 1}`), value: r(f.value, `field ${i + 1}`) })),
        warnings,
        external,
    };
}

function resolveAll(state, ctx) {
    const multi = state.blocks.length > 1;
    return state.blocks.map((b, i) => resolveBlock(b, ctx, state.format, multi ? `${unit(state)} ${i + 1} ` : ''));
}

// ---------------------------------------------------------------------------
// classic embed
// ---------------------------------------------------------------------------

function embedSize(c) {
    return (c.title?.length ?? 0) + (c.description?.length ?? 0) + (c.author?.name?.length ?? 0)
        + (c.footer?.text?.length ?? 0) + c.fields.reduce((n, f) => n + (f.name?.length ?? 0) + (f.value?.length ?? 0), 0);
}

function buildEmbed(block, c, { budget = EMBED_LIMIT, preview = false } = {}) {
    // RichEmbed keeps emojis, footers and timestamps (the bot's normal embeds strip them)
    const e = new RichEmbed().setColor(colorInt(block) ?? defaultColor());
    const fields = c.fields.slice(0, MAX_FIELDS).map((f) => ({
        name: trunc(f.name || '​', 256),
        value: trunc(f.value || '​', 1024),
        inline: Boolean(f.inline),
    }));
    const title = c.title ? trunc(c.title, 256) : null;
    let description = c.description ? trunc(c.description, 4096) : null;
    const author = c.author?.name ? trunc(c.author.name, 256) : null;
    const footer = c.footer?.text ? trunc(c.footer.text, 2048) : null;

    const size = () => (title?.length ?? 0) + (description?.length ?? 0) + (author?.length ?? 0) + (footer?.length ?? 0)
        + fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
    while (size() > budget && fields.length) fields.pop();
    if (size() > budget && description) description = trunc(description, Math.max(1, description.length - (size() - budget)));

    if (title) e.setTitle(title);
    if (description) e.setDescription(description);
    if (author) {
        const a = { name: author };
        if (block.author.iconUrl && isMediaUrl(block.author.iconUrl)) a.iconURL = block.author.iconUrl;
        if (block.author.url && isValidUrl(block.author.url)) a.url = block.author.url;
        e.setAuthor(a);
    }
    if (footer) {
        const f = { text: footer };
        if (block.footer.iconUrl && isMediaUrl(block.footer.iconUrl)) f.iconURL = block.footer.iconUrl;
        e.setFooter(f);
    }
    if (block.thumbnail && isMediaUrl(block.thumbnail)) e.setThumbnail(block.thumbnail);
    if (block.images[0] && isMediaUrl(block.images[0])) e.setImage(block.images[0]);
    if (block.timestamp) e.setTimestamp();
    if (fields.length) e.addFields(fields);
    if (preview && blockEmpty(block)) e.setDescription('*(Empty — use the buttons below to add content)*');
    return e;
}

// ---------------------------------------------------------------------------
// Components V2 container
// ---------------------------------------------------------------------------

function containerParts(block, c) {
    const footerParts = [c.footer?.text, block.timestamp ? `<t:${Math.floor(Date.now() / 1000)}:f>` : null].filter(Boolean);
    return {
        author: c.author?.name ? (c.author.url && isValidUrl(c.author.url) ? `-# [${c.author.name}](${c.author.url})` : `-# ${c.author.name}`) : '',
        header: [c.title ? `## ${c.title}` : '', c.description ?? ''].filter(Boolean).join('\n'),
        fields: c.fields.map((f) => `**${f.name}**\n${f.value}`).join('\n\n'),
        footer: footerParts.length ? `-# ${footerParts.join(' · ')}` : '',
    };
}
const containerTextSize = (block, c) => Object.values(containerParts(block, c)).reduce((n, s) => n + s.length, 0);

function buildContainer(block, c, { budget = V2_TEXT_LIMIT, preview = false } = {}) {
    const container = new ContainerBuilder();
    const accent = colorInt(block);
    if (accent !== null) container.setAccentColor(accent);
    const sep = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
    const text = (s) => new TextDisplayBuilder().setContent(s);

    const parts = containerParts(block, c);
    const total = () => Object.values(parts).reduce((n, s) => n + s.length, 0);
    while (total() > budget) {
        const key = Object.keys(parts).sort((a, b) => parts[b].length - parts[a].length)[0];
        const over = total() - budget;
        parts[key] = parts[key].length - over > 1 ? trunc(parts[key], parts[key].length - over) : '';
    }

    const thumb = block.thumbnail && isMediaUrl(block.thumbnail) ? block.thumbnail : null;
    const images = block.images.filter(isMediaUrl).slice(0, MAX_GALLERY);

    if (parts.author) container.addTextDisplayComponents(text(parts.author));
    if (parts.header && thumb) {
        container.addSectionComponents(
            new SectionBuilder().addTextDisplayComponents(text(parts.header)).setThumbnailAccessory(new ThumbnailBuilder().setURL(thumb)),
        );
    } else if (parts.header) {
        container.addTextDisplayComponents(text(parts.header));
    }
    if (parts.fields) {
        if (parts.header || parts.author) container.addSeparatorComponents(sep());
        container.addTextDisplayComponents(text(parts.fields));
    }
    const gallery = [...(thumb && !parts.header ? [thumb] : []), ...images].slice(0, MAX_GALLERY);
    if (gallery.length) {
        container.addMediaGalleryComponents(
            new MediaGalleryBuilder().addItems(...gallery.map((url) => new MediaGalleryItemBuilder().setURL(url))),
        );
    }
    if (parts.footer) {
        container.addSeparatorComponents(sep());
        container.addTextDisplayComponents(text(parts.footer));
    }
    if (preview && blockEmpty(block)) container.addTextDisplayComponents(text('*(Empty — use the buttons below to add content)*'));
    return container;
}

/** Counts components the way Discord does (nested ones included). */
function countComponents(json) {
    if (!json || typeof json !== 'object') return 0;
    let n = typeof json.type === 'number' ? 1 : 0;
    for (const child of json.components ?? []) n += countComponents(child);
    if (json.accessory) n += countComponents(json.accessory);
    return n;
}

// ---------------------------------------------------------------------------
// editing a message that is already posted
// ---------------------------------------------------------------------------

function parseTarget(text, fallbackChannelId) {
    const clean = String(text ?? '').trim();
    const link = clean.match(/channels\/(\d+)\/(\d+)\/(\d+)/);
    if (link) return { guildId: link[1], channelId: link[2], messageId: link[3] };
    if (/^\d{15,22}$/.test(clean)) return { guildId: null, channelId: fallbackChannelId, messageId: clean };
    return null;
}

const toHex = (n) => `#${Number(n).toString(16).padStart(6, '0').toUpperCase()}`;

function blockFromEmbed(embed) {
    const b = freshBlock();
    b.title = embed.title ?? null;
    b.description = embed.description ?? null;
    b.color = embed.color != null ? toHex(embed.color) : null;
    if (embed.author?.name) b.author = { name: embed.author.name, iconUrl: embed.author.iconURL ?? null, url: embed.author.url ?? null };
    if (embed.footer?.text) b.footer = { text: embed.footer.text, iconUrl: embed.footer.iconURL ?? null };
    b.thumbnail = embed.thumbnail?.url ?? null;
    b.images = embed.image?.url ? [embed.image.url] : [];
    b.timestamp = Boolean(embed.timestamp);
    b.fields = (embed.fields ?? []).map((f) => ({ name: f.name, value: f.value, inline: Boolean(f.inline) }));
    return b;
}

/** Reads a container made by this builder back into editable parts (best effort for other containers). */
function blockFromContainer(json) {
    const b = freshBlock();
    b.color = json.accent_color != null ? toHex(json.accent_color) : 'none';
    const texts = [];
    const gallery = [];
    let afterSeparator = false;
    for (const c of json.components ?? []) {
        if (c.type === 14) afterSeparator = true;
        else if (c.type === 10) texts.push({ content: c.content ?? '', afterSeparator, section: false });
        else if (c.type === 9) {
            texts.push({ content: (c.components ?? []).map((x) => x.content).join('\n'), afterSeparator, section: true });
            if (c.accessory?.media?.url) b.thumbnail = c.accessory.media.url;
        } else if (c.type === 12) gallery.push(...(c.items ?? []).map((x) => x.media?.url).filter(Boolean));
    }
    b.images = gallery.slice(0, MAX_GALLERY);

    let rest = [...texts];
    if (rest.length > 1 && !rest[0].section && !rest[0].afterSeparator && rest[0].content.startsWith('-# ')) {
        const raw = rest.shift().content.slice(3);
        const link = raw.match(/^\[(.+)\]\((https?:\/\/\S+)\)$/);
        b.author = link ? { name: link[1], iconUrl: null, url: link[2] } : { name: raw, iconUrl: null, url: null };
    }
    const last = rest.at(-1);
    if (rest.length > 1 && last.afterSeparator && last.content.startsWith('-# ')) {
        let footer = rest.pop().content.slice(3);
        const stamp = footer.match(/(?:^| · )<t:\d+:f>$/);
        if (stamp) { b.timestamp = true; footer = footer.slice(0, stamp.index); }
        if (footer) b.footer = { text: footer, iconUrl: null };
    } else if (rest.length === 1 && rest[0].afterSeparator && rest[0].content.startsWith('-# ') && (b.author || b.images.length)) {
        const footer = rest.pop().content.slice(3);
        if (footer) b.footer = { text: footer, iconUrl: null };
    }
    const descriptionParts = [];
    for (const t of rest) {
        if (t.afterSeparator && /^\*\*[^\n]+\*\*\n/.test(t.content)) {
            for (const chunk of t.content.split('\n\n')) {
                const m = chunk.match(/^\*\*([^\n]+)\*\*\n([\s\S]*)$/);
                if (m) b.fields.push({ name: m[1], value: m[2], inline: false });
            }
        } else if (!b.title && !b.description && !descriptionParts.length && t.content.startsWith('## ')) {
            const [first, ...others] = t.content.split('\n');
            b.title = first.slice(3);
            if (others.length) descriptionParts.push(others.join('\n'));
        } else descriptionParts.push(t.content);
    }
    b.description = descriptionParts.join('\n\n') || null;
    return b;
}

/** Turns a posted message into builder state. Returns null when there is nothing editable. */
function importMessage(message) {
    if (message.flags?.has?.(MessageFlags.IsComponentsV2)) {
        const containers = message.components.map((c) => c.toJSON()).filter((c) => c.type === 17);
        if (!containers.length) return null;
        return { format: 'container', blocks: containers.slice(0, MAX_BLOCKS).map(blockFromContainer) };
    }
    if (!message.embeds.length) return null;
    return { format: 'embed', blocks: message.embeds.slice(0, MAX_BLOCKS).map(blockFromEmbed) };
}

// ---------------------------------------------------------------------------
// whole message: limits, payloads
// ---------------------------------------------------------------------------

function limitProblems(state, resolved) {
    const p = [];
    if (state.format === 'embed') {
        resolved.forEach((c, i) => {
            const tag = state.blocks.length > 1 ? `Embed ${i + 1}: ` : '';
            if ((c.title?.length ?? 0) > 256) p.push(`${tag}title is over 256 characters`);
            if ((c.description?.length ?? 0) > 4096) p.push(`${tag}description is over 4096 characters`);
            if ((c.author?.name?.length ?? 0) > 256) p.push(`${tag}author is over 256 characters`);
            if ((c.footer?.text?.length ?? 0) > 2048) p.push(`${tag}footer is over 2048 characters`);
            c.fields.forEach((f, j) => {
                if (f.name.length > 256) p.push(`${tag}field ${j + 1} name is over 256 characters`);
                if (f.value.length > 1024) p.push(`${tag}field ${j + 1} value is over 1024 characters`);
            });
        });
        const size = resolved.reduce((n, c) => n + embedSize(c), 0);
        if (size > EMBED_LIMIT) p.push(`All embeds together use ${size}/${EMBED_LIMIT} characters`);
    } else {
        const size = state.blocks.reduce((n, b, i) => n + containerTextSize(b, resolved[i]), 0);
        if (size > V2_TEXT_LIMIT) p.push(`All containers together use ${size}/${V2_TEXT_LIMIT} characters`);
        const count = state.blocks.reduce((n, b, i) => n + countComponents(buildContainer(b, resolved[i]).toJSON()), 0);
        const rowParts = buildRows(state.components ?? []).reduce((n, r) => n + countComponents(r.toJSON()), 0);
        if (count + rowParts > V2_COMPONENT_LIMIT) p.push(`Too many parts (${count + rowParts}/${V2_COMPONENT_LIMIT}) — remove a container, image, field, button or menu`);
    }
    if (rowsNeeded(state.components ?? []) > MAX_ROWS) p.push(`Too many buttons/menus (max ${MAX_ROWS} rows)`);
    return p;
}

/** Exactly what gets posted (also used by Preview All). */
function messagePayload(state, resolved, { preview = false } = {}) {
    const live = state.blocks.map((b, i) => [b, resolved[i]]).filter(([b]) => !blockEmpty(b));
    const rows = buildRows(state.components ?? [], preview ? { idPrefix: PREVIEW_PREFIX } : undefined);
    if (state.format === 'embed') return { embeds: live.map(([b, c]) => buildEmbed(b, c)), ...(rows.length ? { components: rows } : {}) };
    return { components: [...live.map(([b, c]) => buildContainer(b, c)), ...rows], flags: MessageFlags.IsComponentsV2 };
}

// ---------------------------------------------------------------------------
// dashboard
// ---------------------------------------------------------------------------

function panelText(session, resolved, problems) {
    const s = session.state;
    const b = activeBlock(s);
    const c = resolved[s.active];
    const totalSize = s.format === 'embed'
        ? `${resolved.reduce((n, r) => n + embedSize(r), 0)} / ${EMBED_LIMIT}`
        : `${s.blocks.reduce((n, bl, i) => n + containerTextSize(bl, resolved[i]), 0)} / ${V2_TEXT_LIMIT}`;
    const colorLabel = b.color === 'none' ? '`None`' : b.color ? `\`${b.color}\`` : '`Default`';
    const u = unit(s);
    const lines = [
        ...(session.edit ? [`✏️ **Editing a posted message** › [jump to it](${session.edit.url}) · press **Save changes** to update it`] : []),
        `**Format** › ${s.format === 'embed' ? 'Classic embed' : 'Components V2 container'} · **${u[0].toUpperCase()}${u.slice(1)}s** › ${s.blocks.length} / ${MAX_BLOCKS}`,
        `**Editing** › ${u} ${s.active + 1}`,
        `**Title** › ${b.title ? safeCode(b.title, 40) : '`Not set`'}`,
        `**Description** › ${b.description ? `${b.description.length} character(s)` : '`Not set`'}`,
        `**Color** › ${colorLabel} · **Timestamp** › ${b.timestamp ? '✅ On' : '`Off`'}`,
        `**Author** › ${b.author?.name ? safeCode(b.author.name, 30) : '`Not set`'} · **Footer** › ${b.footer?.text ? safeCode(b.footer.text, 30) : '`Not set`'}`,
        `**Thumbnail** › ${b.thumbnail ? '✅ Set' : '`Not set`'} · **Large images** › ${b.images.length ? `✅ ${b.images.length}` : '`None`'}`,
        `**Fields** › ${b.fields.length} / ${MAX_FIELDS} · **Size (all)** › ${totalSize}`,
        `**Components** › ${s.components.length ? `🧩 ${s.components.length} (${s.components.filter((x) => x.kind === 'button').length} button(s), ${s.components.filter((x) => x.kind === 'select').length} menu(s))` : '`None`'}`,
        `**Last channel** › ${s.channelId ? `<#${s.channelId}>` : '`None yet`'}`,
    ];
    const warnings = resolved.flatMap((r) => r.warnings);
    const notes = [...problems.map((p) => `⛔ ${p}`), ...warnings.slice(0, 5).map((w) => `⚠️ ${w}`)];
    if (warnings.length > 5) notes.push(`⚠️ …and ${warnings.length - 5} more emoji warning(s)`);
    if (s.format === 'embed' && b.images.length > 1) notes.push('ℹ️ Embeds show only the first large image (containers show all)');
    if (s.format === 'container' && b.fields.some((f) => f.inline)) notes.push('ℹ️ Inline fields are shown stacked in containers');
    const unset = s.components.filter((x) => (x.kind === 'button' ? !hasReply(x.reply) : x.options.some((o) => !hasReply(o.reply)))).length;
    if (unset) notes.push(`⚠️ ${unset} button/menu ${unset === 1 ? 'has' : 'have'} no hidden message yet (open **Components** to set it)`);
    if (s.blocks.length > 1) notes.push('ℹ️ The live preview shows the selected one — press **Preview All** to see the whole message');
    return `${lines.join('\n')}${notes.length ? `\n\n${notes.join('\n')}` : ''}${session.status ? `\n\n${session.status}` : ''}`;
}

function controlRows(session) {
    const s = session.state;
    const b = activeBlock(s);
    const u = unit(s);
    const id = (a) => `${PREFIX}:${session.sid}:${a}`;
    const btn = (a, label, style, disabled = false) =>
        new ButtonBuilder().setCustomId(id(a)).setLabel(label).setStyle(style).setDisabled(disabled);

    const blockSelect = new StringSelectMenuBuilder()
        .setCustomId(id('block'))
        .setPlaceholder(`Choose which ${u} to edit…`)
        .addOptions(
            ...s.blocks.map((bl, i) =>
                new StringSelectMenuOptionBuilder()
                    .setLabel(trunc(`${u === 'embed' ? 'Embed' : 'Container'} ${blockName(bl, i)}`, 100))
                    .setValue(String(i))
                    .setDefault(i === s.active),
            ),
            ...(s.blocks.length < MAX_BLOCKS
                ? [new StringSelectMenuOptionBuilder().setLabel(`➕ Add another ${u}`).setDescription(`Adds a new ${u} below the others`).setValue('new')]
                : []),
        );

    const fieldSelect = new StringSelectMenuBuilder().setCustomId(id('field')).setPlaceholder(
        b.fields.length ? 'Edit, move or remove a field…' : 'No fields yet — use Add Field',
    );
    if (b.fields.length) {
        fieldSelect.addOptions(
            b.fields.slice(0, MAX_FIELDS).map((f, i) =>
                new StringSelectMenuOptionBuilder()
                    .setLabel(trunc(`${i + 1}. ${f.name || '(no name)'}`, 100))
                    .setDescription(trunc(`${f.inline ? 'Inline' : 'Block'} · ${f.value || '(empty)'}`.replace(/\n/g, ' '), 100))
                    .setValue(String(i)),
            ),
        );
    } else {
        fieldSelect.addOptions(new StringSelectMenuOptionBuilder().setLabel('No fields').setValue('none')).setDisabled(true);
    }

    return [
        new ActionRowBuilder().addComponents(blockSelect),
        new ActionRowBuilder().addComponents(fieldSelect),
        new ActionRowBuilder().addComponents(
            btn('content', 'Title & Description', ButtonStyle.Primary),
            btn('images', 'Images', ButtonStyle.Primary),
            btn('authorfooter', 'Author & Footer', ButtonStyle.Secondary),
            btn('color', 'Color', ButtonStyle.Secondary),
            btn('addfield', `Add Field (${b.fields.length}/${MAX_FIELDS})`, ButtonStyle.Secondary, b.fields.length >= MAX_FIELDS),
        ),
        new ActionRowBuilder().addComponents(
            btn('timestamp', b.timestamp ? 'Timestamp: On' : 'Timestamp: Off', b.timestamp ? ButtonStyle.Success : ButtonStyle.Secondary),
            btn('removeblock', `Remove ${u === 'embed' ? 'Embed' : 'Container'} ${s.active + 1}`, ButtonStyle.Danger, s.blocks.length <= 1),
            btn('switch', s.format === 'embed' ? 'Switch to Container' : 'Switch to Embed', ButtonStyle.Secondary, Boolean(session.edit)),
            btn('json', 'JSON', ButtonStyle.Secondary),
            btn('emojihelp', 'Emoji Help', ButtonStyle.Secondary),
        ),
        new ActionRowBuilder().addComponents(
            btn('post', session.edit ? 'Save changes' : 'Post', ButtonStyle.Success),
            btn('previewall', 'Preview All', ButtonStyle.Primary),
            btn('components', `Components${s.components.length ? ` (${s.components.length})` : ''}`, ButtonStyle.Primary),
            btn('reset', 'Reset Everything', ButtonStyle.Danger),
            btn('close', 'Close', ButtonStyle.Secondary),
        ),
    ];
}

function managerContext(session) {
    const cm = (session.cm ??= { state: { selected: null, option: null }, status: null });
    cm.prefix = `${PREFIX}:${session.sid}`;
    cm.format = session.state.format;
    cm.items = session.state.components;
    cm.title = 'Embed Builder — Components';
    cm.backLabel = 'Back to builder';
    cm.touch = (m) => { session.lastInteraction = m; };
    return cm;
}

function renderDashboard(session) {
    if (session.view === 'components') return renderManager(managerContext(session));
    const s = session.state;
    const resolved = resolveAll(s, session.ctx);
    const problems = limitProblems(s, resolved);
    const b = activeBlock(s);
    const c = resolved[s.active];
    const text = panelText(session, resolved, problems);
    const footer = 'Closes after 14 minutes of inactivity';

    if (s.format === 'embed') {
        const panel = new EmbedBuilder()
            .setTitle('Embed Builder — Control Panel')
            .setDescription(trunc(text, 4096))
            .setColor(infoColor())
            .setFooter({ text: footer });
        const budget = EMBED_LIMIT - Math.min(text.length, 4096) - 200;
        return {
            content: '',
            embeds: [buildEmbed(b, c, { budget, preview: true }), panel],
            components: controlRows(session),
            allowedMentions: { parse: [] },
        };
    }

    const panelContent = trunc(`### 🛠️ Control Panel\n${text}\n-# ${footer}`, 2500);
    const label = `-# 👁️ Live preview · container ${s.active + 1} of ${s.blocks.length}`;
    const budget = Math.max(200, V2_TEXT_LIMIT - panelContent.length - label.length - 50);
    return {
        components: [
            new TextDisplayBuilder().setContent(label),
            buildContainer(b, c, { budget, preview: true }),
            new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(panelContent)),
            ...controlRows(session),
        ],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] },
    };
}

function renderChooser(session) {
    const id = (a) => `${PREFIX}:${session.sid}:${a}`;
    return {
        embeds: [
            new EmbedBuilder()
                .setTitle('Embed Builder')
                .setColor(infoColor())
                .setDescription(
                    [
                        'Which format do you want to build?',
                        '',
                        '**Classic Embed**: the traditional Discord embed (title, fields, footer, color bar). Up to 10 embeds per message.',
                        '**Components V2 Container**: the newer container layout. You can stack several containers, and custom emojis work everywhere in them.',
                        '',
                        '-# You can switch later without losing your content.',
                    ].join('\n'),
                ),
        ],
        components: [
            new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(id('pick_embed')).setLabel('Classic Embed').setStyle(ButtonStyle.Primary),
                new ButtonBuilder().setCustomId(id('pick_container')).setLabel('Components V2 Container').setStyle(ButtonStyle.Primary),
                new ButtonBuilder().setCustomId(id('close')).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
            ),
        ],
    };
}

// ---------------------------------------------------------------------------
// modals
// ---------------------------------------------------------------------------

function textLabel(id, label, { value, max, style = TextInputStyle.Short, required = false, placeholder, description }) {
    const input = new TextInputBuilder().setCustomId(id).setStyle(style).setRequired(required).setMaxLength(max);
    if (value) input.setValue(String(value).slice(0, max));
    if (placeholder) input.setPlaceholder(placeholder.slice(0, 100));
    const l = new LabelBuilder().setLabel(label).setTextInputComponent(input);
    if (description) l.setDescription(description.slice(0, 100));
    return l;
}
function radioLabel(id, label, options) {
    return new LabelBuilder().setLabel(label).setRadioGroupComponent(
        new RadioGroupBuilder().setCustomId(id).setRequired(false).addOptions(options),
    );
}
function selectLabel(id, label, options, description) {
    const l = new LabelBuilder().setLabel(label).setStringSelectMenuComponent(
        new StringSelectMenuBuilder().setCustomId(id).setRequired(false).setMinValues(0).setMaxValues(1).addOptions(options),
    );
    if (description) l.setDescription(description);
    return l;
}

const EMOJI_HINT = 'Paste emojis, or type :name: for custom ones';

const readText = (m, id) => {
    try {
        return m.fields.getTextInputValue(id)?.trim() ?? '';
    } catch {
        return '';
    }
};
const readRadio = (m, id) => {
    try {
        return m.fields.getRadioGroup(id) ?? null;
    } catch {
        return null;
    }
};
const readSelect = (m, id) => {
    try {
        if (typeof m.fields.getStringSelectValues === 'function') return m.fields.getStringSelectValues(id)?.[0] ?? null;
        return m.fields.getField(id)?.values?.[0] ?? null;
    } catch {
        return null;
    }
};
const readChannel = (m, id) => {
    try {
        if (typeof m.fields.getSelectedChannels === 'function') {
            const ch = m.fields.getSelectedChannels(id);
            const first = ch?.first?.() ?? null;
            if (first) return first.id;
        }
        return m.fields.getField(id)?.values?.[0] ?? null;
    } catch {
        return null;
    }
};

const MODALS = {
    content: (s) => {
        const b = activeBlock(s);
        return new ModalBuilder().setTitle(`Title & Description (${unit(s)} ${s.active + 1})`.slice(0, 45)).addLabelComponents(
            textLabel('title', 'Title', { value: b.title, max: 256, description: EMOJI_HINT, placeholder: 'My Title' }),
            textLabel('description', 'Description', {
                value: b.description, max: 4000, style: TextInputStyle.Paragraph,
                description: `${EMOJI_HINT}. Markdown works.`, placeholder: 'Write your description here...',
            }),
        );
    },
    images: (s) => {
        const b = activeBlock(s);
        return new ModalBuilder().setTitle(`Images (${unit(s)} ${s.active + 1})`.slice(0, 45)).addLabelComponents(
            textLabel('thumbnail', 'Small image / thumbnail URL', {
                value: b.thumbnail, max: 1000, placeholder: 'https://example.com/small.png',
                description: 'Shown small on the right. Blank = remove.',
            }),
            textLabel('images', 'Large image URL(s)', {
                value: b.images.join('\n'), max: 4000, style: TextInputStyle.Paragraph, placeholder: 'https://example.com/big.png',
                description: 'One URL per line. Containers show up to 10, embeds show the first.',
            }),
            new LabelBuilder()
                .setLabel('Or upload a small image (optional)')
                .setFileUploadComponent(new FileUploadBuilder().setCustomId('thumb_file').setRequired(false)),
            new LabelBuilder()
                .setLabel('Or upload large image(s) (optional)')
                .setFileUploadComponent(new FileUploadBuilder().setCustomId('image_files').setRequired(false).setMaxValues(MAX_GALLERY)),
        );
    },
    authorfooter: (s) => {
        const b = activeBlock(s);
        return new ModalBuilder().setTitle('Author & Footer').addLabelComponents(
            textLabel('author_name', 'Author name (blank = remove)', { value: b.author?.name, max: 256 }),
            textLabel('author_icon', 'Author icon URL (optional)', { value: b.author?.iconUrl, max: 1000, placeholder: 'https://example.com/icon.png' }),
            textLabel('author_url', 'Author link URL (optional)', { value: b.author?.url, max: 1000, placeholder: 'https://example.com' }),
            textLabel('footer_text', 'Footer text (blank = remove)', { value: b.footer?.text, max: 2048 }),
            textLabel('footer_icon', 'Footer icon URL (optional)', { value: b.footer?.iconUrl, max: 1000, placeholder: 'https://example.com/icon.png' }),
        );
    },
    color: (s) => {
        const b = activeBlock(s);
        return new ModalBuilder().setTitle('Set Color').addLabelComponents(
            selectLabel(
                'preset',
                'Preset',
                COLOR_PRESETS.map((p) =>
                    new StringSelectMenuOptionBuilder().setLabel(p.label).setValue(p.value).setDefault((b.color ?? 'default') === p.value),
                ),
                'Ignored if you type a custom hex below',
            ),
            textLabel('hex', 'Custom hex (optional)', { max: 7, placeholder: '#5865F2' }),
        );
    },
    addfield: () =>
        new ModalBuilder().setTitle('Add Field').addLabelComponents(
            textLabel('name', 'Field name', { max: 256, required: true, description: EMOJI_HINT, placeholder: 'Field Title' }),
            textLabel('value', 'Field value', { max: 1024, required: true, style: TextInputStyle.Paragraph, placeholder: 'Field content goes here...' }),
            radioLabel('inline', 'Display inline?', [
                { label: 'No — full width', value: 'no', default: true },
                { label: 'Yes — side-by-side', value: 'yes' },
            ]),
        ),
    editfield: (s, idx) => {
        const b = activeBlock(s);
        const f = b.fields[idx];
        const positions = b.fields.slice(0, MAX_FIELDS).map((_, i) =>
            new StringSelectMenuOptionBuilder().setLabel(`Position ${i + 1}`).setValue(String(i)).setDefault(i === idx),
        );
        return new ModalBuilder().setTitle(`Edit Field ${idx + 1}`).addLabelComponents(
            textLabel('name', 'Field name', { value: f.name, max: 256, required: true, description: EMOJI_HINT }),
            textLabel('value', 'Field value', { value: f.value, max: 1024, required: true, style: TextInputStyle.Paragraph }),
            radioLabel('inline', 'Display inline?', [
                { label: 'No — full width', value: 'no', default: !f.inline },
                { label: 'Yes — side-by-side', value: 'yes', default: Boolean(f.inline) },
            ]),
            selectLabel('position', 'Position', positions, 'Move this field up or down'),
            radioLabel('delete', 'Remove this field?', [
                { label: 'Keep it', value: 'keep', default: true },
                { label: 'Remove it', value: 'delete' },
            ]),
        );
    },
    post: (s) => {
        const select = new ChannelSelectMenuBuilder()
            .setCustomId('channel')
            .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
            .setMinValues(1)
            .setMaxValues(1);
        if (s.channelId) select.setDefaultChannels(s.channelId);
        return new ModalBuilder().setTitle('Post Message').addLabelComponents(
            new LabelBuilder()
                .setLabel('Channel')
                .setDescription(`Where to post ${s.blocks.length > 1 ? `all ${s.blocks.length} ${unit(s)}s` : `the ${unit(s)}`}`)
                .setChannelSelectMenuComponent(select),
        );
    },
};

async function promptModal(session, i, kind, ...args) {
    const modalId = `${PREFIX}:${session.sid}:modal:${kind}:${Date.now()}`;
    await i.showModal(MODALS[kind](session.state, ...args).setCustomId(modalId));
    try {
        const submitted = await i.awaitModalSubmit({
            time: MODAL_MS,
            filter: (m) => m.customId === modalId && m.user.id === session.userId,
        });
        session.lastInteraction = submitted;
        return submitted;
    } catch {
        return null; // closed without submitting
    }
}

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------

/** Reads the files uploaded in the images modal and keeps a copy of each in the session. */
async function collectUploads(session, m) {
    const out = { thumbnail: null, images: [], problems: [] };
    const files = (id) => {
        try {
            const found = m.fields.getUploadedFiles(id);
            return found ? [...found.values()] : [];
        } catch {
            return [];
        }
    };
    for (const [id, target] of [['thumb_file', 'thumbnail'], ['image_files', 'images']]) {
        for (const file of files(id)) {
            if (!/^image\//.test(file.contentType ?? '') && !/\.(png|jpe?g|gif|webp)$/i.test(file.name ?? '')) {
                out.problems.push(`${file.name} is not an image`);
                continue;
            }
            try {
                await downloadImage(file.url, session.assets);
            } catch (error) {
                out.problems.push(`couldn't read ${file.name} (${error.message})`);
                continue;
            }
            if (target === 'thumbnail') out.thumbnail = file.url;
            else out.images.push(file.url);
        }
    }
    return out;
}

/** Every image link the posted message will show. */
function mediaUrls(state) {
    const urls = [];
    for (const b of state.blocks) {
        if (b.thumbnail) urls.push(b.thumbnail);
        if (state.format === 'embed') {
            if (b.images[0]) urls.push(b.images[0]);
            if (b.author?.iconUrl) urls.push(b.author.iconUrl);
            if (b.footer?.iconUrl) urls.push(b.footer.iconUrl);
        } else {
            urls.push(...b.images.slice(0, MAX_GALLERY));
        }
    }
    return urls.filter(isValidUrl);
}

/** A copy of the state where every image link is replaced by the bot's own copy (attachment://…). */
function withHostedImages(state, map) {
    const copy = structuredClone(state);
    const swap = (url) => (url && map.has(url) ? map.get(url) : url);
    for (const b of copy.blocks) {
        b.thumbnail = swap(b.thumbnail);
        b.images = b.images.map(swap);
        if (b.author?.iconUrl) b.author.iconUrl = swap(b.author.iconUrl);
        if (b.footer?.iconUrl) b.footer.iconUrl = swap(b.footer.iconUrl);
    }
    return copy;
}

function applyModal(session, kind, m, idx, uploads = null) {
    const s = session.state;
    const b = activeBlock(s);
    const problems = [];

    if (kind === 'content') {
        b.title = readText(m, 'title') || null;
        b.description = readText(m, 'description') || null;
        session.status = '✅ Title & description updated';
    } else if (kind === 'images') {
        const thumb = uploads?.thumbnail ?? readText(m, 'thumbnail');
        const list = [...new Set([...readText(m, 'images').split(/\s+/).map((x) => x.trim()).filter(Boolean), ...(uploads?.images ?? [])])];
        const good = list.filter(isValidUrl);
        if (thumb && !isValidUrl(thumb)) problems.push('the small image must be an https:// link (kept the previous one)');
        else b.thumbnail = thumb || null;
        if (good.length < list.length) problems.push(`${list.length - good.length} large image link(s) weren't valid https:// links and were skipped`);
        b.images = good.slice(0, MAX_GALLERY);
        session.status = problems.length ? `⚠️ Images updated, but ${problems.join('; ')}` : '✅ Images updated';
    } else if (kind === 'authorfooter') {
        const name = readText(m, 'author_name');
        const icon = readText(m, 'author_icon');
        const url = readText(m, 'author_url');
        const ftext = readText(m, 'footer_text');
        const ficon = readText(m, 'footer_icon');
        if (icon && !isValidUrl(icon)) problems.push('author icon must be an https:// URL');
        if (url && !isValidUrl(url)) problems.push('author link must be an https:// URL');
        if (ficon && !isValidUrl(ficon)) problems.push('footer icon must be an https:// URL');
        b.author = name ? { name, iconUrl: isValidUrl(icon) ? icon : null, url: isValidUrl(url) ? url : null } : null;
        b.footer = ftext ? { text: ftext, iconUrl: isValidUrl(ficon) ? ficon : null } : null;
        session.status = problems.length ? `⚠️ Saved, but ${problems.join('; ')}` : '✅ Author & footer updated';
    } else if (kind === 'color') {
        const hex = readText(m, 'hex');
        const preset = readSelect(m, 'preset');
        if (hex) {
            if (!isValidHex(hex)) {
                session.status = `⚠️ ${safeCode(hex, 10)} isn't a valid hex color. Use #RRGGBB (e.g. #5865F2)`;
                return;
            }
            b.color = normHex(hex);
        } else if (preset) {
            b.color = preset === 'default' ? null : preset;
        }
        session.status = b.color === 'none' && s.format === 'embed'
            ? '✅ Color updated (embeds always have a color bar, so the default is used)'
            : '✅ Color updated';
    } else if (kind === 'addfield') {
        if (b.fields.length >= MAX_FIELDS) {
            session.status = `⚠️ Each ${unit(s)} can have at most ${MAX_FIELDS} fields`;
            return;
        }
        b.fields.push({ name: readText(m, 'name'), value: readText(m, 'value'), inline: readRadio(m, 'inline') === 'yes' });
        session.status = `✅ Field ${b.fields.length} added`;
    } else if (kind === 'editfield') {
        if (!b.fields[idx]) {
            session.status = '⚠️ That field no longer exists';
            return;
        }
        if (readRadio(m, 'delete') === 'delete') {
            b.fields.splice(idx, 1);
            session.status = `✅ Field ${idx + 1} removed`;
            return;
        }
        const field = { name: readText(m, 'name'), value: readText(m, 'value'), inline: readRadio(m, 'inline') === 'yes' };
        const target = Number.parseInt(readSelect(m, 'position') ?? String(idx), 10);
        b.fields.splice(idx, 1);
        const to = Number.isInteger(target) ? Math.min(Math.max(target, 0), b.fields.length) : idx;
        b.fields.splice(to, 0, field);
        session.status = to === idx ? `✅ Field ${idx + 1} updated` : `✅ Field moved to position ${to + 1}`;
    }
}

async function handleEditSave(session, i) {
    const s = session.state;
    const resolved = resolveAll(s, session.ctx);
    const problems = limitProblems(s, resolved);
    if (s.blocks.every(blockEmpty)) problems.unshift('add some content first');
    if (problems.length) {
        session.status = `⛔ Not saved: ${problems.join('; ')}`;
        return i.update(renderDashboard(session));
    }
    await i.deferUpdate();

    const edit = session.edit;
    const channel = await i.guild.channels.fetch(edit.channelId).catch(() => null);
    const message = channel ? await channel.messages.fetch(edit.messageId).catch(() => null) : null;
    if (!message) {
        session.status = '⛔ I can\'t find the original message anymore (was it deleted?).';
        return i.editReply(renderDashboard(session));
    }

    const { files, map, failed } = await rehostImages(mediaUrls(s), { cache: session.assets, base: 'img' });
    const hostedState = withHostedImages(s, map);
    if (edit.keepRows) hostedState.components = []; // buttons I don't know about: leave them untouched
    const payload = messagePayload(hostedState, resolved);
    if (edit.keepRows) {
        if (s.format === 'container') payload.components = [...payload.components, ...edit.existingRows];
        else delete payload.components;
    }
    const canEveryone = i.memberPermissions?.has(PermissionFlagsBits.MentionEveryone);
    try {
        await message.edit({
            ...payload,
            ...(files.length ? { files } : {}),
            // old copies of images are dropped, because every image was just copied again (unless that failed)
            ...(failed.length ? {} : { attachments: [] }),
            allowedMentions: { parse: canEveryone ? ['users', 'roles', 'everyone'] : ['users'] },
        });
    } catch (error) {
        logger.warn(`[EmbedBuilder] Edit failed in guild ${i.guild.id}: ${error.message}`);
        session.status = `⛔ Discord rejected the change: ${trunc(error.message, 200)}`;
        return i.editReply(renderDashboard(session));
    }

    let note = '';
    if (!edit.keepRows && (s.components.length || edit.hadSaved)) {
        try {
            await saveHiddenMessage(i.client, i.guild.id, message.id, channel.id, s.components);
            edit.hadSaved = s.components.length > 0 || edit.hadSaved;
        } catch (error) {
            logger.error('[EmbedBuilder] could not save hidden messages:', error);
            note += '\n⚠️ The message was updated, but I could not save its hidden messages.';
        }
    }
    if (failed.length) note += `\n⚠️ ${failed.length} image(s) couldn't be copied (${failed.map((f) => f.reason).join('; ')}).`;
    session.status = `✅ Saved: [jump to message](${message.url})${note}`;
    logger.info(`[EmbedBuilder] ${i.user.tag} edited message ${message.id} in guild ${i.guild.id}`);
    return i.editReply(renderDashboard(session));
}

async function handlePost(session, i) {
    if (session.edit) return handleEditSave(session, i);
    const s = session.state;
    const m = await promptModal(session, i, 'post');
    if (!m) return;
    const channelId = readChannel(m, 'channel');
    if (channelId) s.channelId = channelId;

    const guild = m.guild;
    const resolved = resolveAll(s, session.ctx);
    const problems = limitProblems(s, resolved);
    if (s.blocks.every(blockEmpty)) problems.unshift('add some content first');
    if (!s.channelId) problems.unshift('pick a channel');

    let channel = null;
    if (!problems.length) {
        channel = await guild.channels.fetch(s.channelId).catch(() => null);
        if (!channel?.isTextBased?.()) problems.push('that channel no longer exists');
    }
    if (channel) {
        const me = guild.members.me ?? (await guild.members.fetchMe());
        const botPerms = channel.permissionsFor(me);
        const need = [
            [PermissionFlagsBits.ViewChannel, 'View Channel'],
            [PermissionFlagsBits.SendMessages, 'Send Messages'],
            ...(s.format === 'embed' ? [[PermissionFlagsBits.EmbedLinks, 'Embed Links']] : []),
        ].filter(([flag]) => !botPerms?.has(flag)).map(([, n]) => n);
        if (need.length) problems.push(`I need **${need.join(', ')}** in <#${channel.id}>`);
        const userPerms = channel.permissionsFor(m.member);
        if (userPerms && !userPerms.has(PermissionFlagsBits.SendMessages)) problems.push(`you can't send messages in <#${channel.id}> yourself`);
    }

    if (problems.length) {
        session.status = `⛔ Not posted: ${problems.join('; ')}`;
        return m.update(renderDashboard(session));
    }

    await m.deferUpdate();
    const canEveryone = m.memberPermissions?.has(PermissionFlagsBits.MentionEveryone);
    // The bot keeps its own copy of every image, so the post still shows them if the originals are deleted later
    const { files, map, failed } = await rehostImages(mediaUrls(s), { cache: session.assets, base: 'img' });
    const payload = {
        ...messagePayload(withHostedImages(s, map), resolved),
        ...(files.length ? { files } : {}),
        allowedMentions: { parse: canEveryone ? ['users', 'roles', 'everyone'] : ['users'] },
    };

    let sent;
    try {
        sent = await channel.send(payload);
    } catch (error) {
        logger.warn(`[EmbedBuilder] Post failed in guild ${guild.id}: ${error.message}`);
        session.status = `⛔ Discord rejected the message: ${trunc(error.message, 200)}`;
        return m.editReply(renderDashboard(session));
    }

    const external = resolved.some((r) => r.external);
    const extra = external && !channel.permissionsFor(guild.members.me)?.has(PermissionFlagsBits.UseExternalEmojis)
        ? '\n⚠️ I lack **Use External Emojis** there, so emojis from other servers may show as text'
        : '';
    let savedNote = '';
    if (s.components.length) {
        try {
            await saveHiddenMessage(m.client, guild.id, sent.id, channel.id, s.components);
            savedNote = `\n🧩 ${s.components.length} button/menu item(s) are live. Edit their hidden messages any time with \`/hiddenreply\`.`;
        } catch (error) {
            logger.error('[EmbedBuilder] could not save hidden messages:', error);
            savedNote = '\n⚠️ The message was posted, but I could not save its hidden messages, so the buttons will say they are not set up.';
        }
    }
    const imageNote = failed.length
        ? `\n⚠️ ${failed.length} image(s) couldn't be copied (${failed.map((f) => f.reason).join('; ')}). They still show as plain links, which break if the original is deleted.`
        : '';
    session.status = `✅ Posted to <#${channel.id}>: [jump to message](${sent.url})${extra}${savedNote}${imageNote}`;
    logger.info(`[EmbedBuilder] ${m.user.tag} posted ${s.blocks.length} ${unit(s)}(s) in #${channel.name} (${guild.id})`);
    return m.editReply(renderDashboard(session));
}

async function handlePreviewAll(session, i) {
    const s = session.state;
    const resolved = resolveAll(s, session.ctx);
    const problems = limitProblems(s, resolved);
    if (s.blocks.every(blockEmpty)) return i.reply({ content: 'Nothing to preview yet. Add some content first.', flags: MessageFlags.Ephemeral });
    if (problems.length) {
        return i.reply({ content: `This can't be posted yet:\n${problems.map((p) => `• ${p}`).join('\n')}`, flags: MessageFlags.Ephemeral });
    }
    const payload = messagePayload(s, resolved, { preview: true });
    return i.reply({ ...payload, flags: (payload.flags ?? 0) | MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

async function handleJson(session, i) {
    const s = session.state;
    const payload = messagePayload(s, resolveAll(s, session.ctx));
    const data = s.format === 'embed'
        ? { embeds: payload.embeds.map((e) => e.toJSON()) }
        : { flags: MessageFlags.IsComponentsV2, components: payload.components.map((c) => c.toJSON()) };
    const json = JSON.stringify(data, null, 2);
    if (json.length <= 1900) return i.reply({ content: `\`\`\`json\n${json}\n\`\`\``, flags: MessageFlags.Ephemeral });
    return i.reply({
        content: 'The JSON is too long to show here, so it is attached as a file.',
        files: [new AttachmentBuilder(Buffer.from(json, 'utf-8'), { name: 'message.json' })],
        flags: MessageFlags.Ephemeral,
    });
}

async function handleEmojiHelp(session, i) {
    session.ctx = await createEmojiContext(i.client, i.guild, { refresh: true });
    const names = sampleEmojiNames(session.ctx, 15);
    const lines = [
        '**Using emojis in the builder**',
        '• **Standard emojis:** paste them directly (Windows: `Win + .`, Mac: `Ctrl + Cmd + Space`, phone: emoji keyboard). Common names like `:fire:` or `:white_check_mark:` also work.',
        '• **Custom emojis (any server the bot is in):** type `:emoji_name:` and it is converted automatically. You can also paste the full form `<:name:id>`.',
        '• In **classic embeds**, custom emojis can\'t show in the author or footer. They are shown as `:name:` there. Containers support them everywhere.',
        '• If the bot isn\'t in an emoji\'s server, it shows as `:name:` and the dashboard warns you.',
        '• Previews may show `:name:` for other servers\' emojis if @everyone lacks **Use External Emojis** here. The posted message uses the bot\'s own permission.',
    ];
    if (names.length) lines.push('', `**Some emojis the bot can use:** ${names.map((n) => `\`:${n}:\``).join(' ')}`);
    return i.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

async function handleAction(session, i, action) {
    const s = session.state;
    const b = activeBlock(s);

    if (action.startsWith('cm_')) {
        const result = await handleManager(managerContext(session), i, i.customId);
        if (result === 'back') {
            session.view = null;
            session.status = session.state.components.length ? `✅ ${session.state.components.length} component(s) will be added when you post` : null;
            return i.update(renderDashboard(session));
        }
        return;
    }

    switch (action) {
        case 'pick_embed':
        case 'pick_container':
            s.format = action === 'pick_embed' ? 'embed' : 'container';
            session.status = null;
            return remount(session, i);

        case 'switch':
            s.format = s.format === 'embed' ? 'container' : 'embed';
            session.status = `✅ Switched to ${s.format === 'embed' ? 'classic embeds' : 'Components V2 containers'}`;
            return remount(session, i);

        case 'block': {
            const v = i.values[0];
            if (v === 'new') {
                if (s.blocks.length >= MAX_BLOCKS) {
                    session.status = `⚠️ A message can have at most ${MAX_BLOCKS} ${unit(s)}s`;
                } else {
                    s.blocks.push(freshBlock());
                    s.active = s.blocks.length - 1;
                    session.status = `✅ Added ${unit(s)} ${s.active + 1}. You're now editing it`;
                }
            } else {
                s.active = Math.min(Number.parseInt(v, 10) || 0, s.blocks.length - 1);
                session.status = `✅ Now editing ${unit(s)} ${s.active + 1}`;
            }
            return i.update(renderDashboard(session));
        }

        case 'removeblock':
            if (s.blocks.length > 1) {
                s.blocks.splice(s.active, 1);
                session.status = `✅ Removed ${unit(s)} ${s.active + 1}`;
                s.active = Math.min(s.active, s.blocks.length - 1);
            }
            return i.update(renderDashboard(session));

        case 'timestamp':
            b.timestamp = !b.timestamp;
            session.status = `✅ Timestamp ${b.timestamp ? 'on' : 'off'}`;
            return i.update(renderDashboard(session));

        case 'reset': {
            session.state = { ...freshState(s.format), channelId: s.channelId };
            session.status = '✅ Everything reset (format and channel kept)';
            return i.update(renderDashboard(session));
        }

        case 'images': {
            const m = await promptModal(session, i, 'images');
            if (!m) return;
            await m.deferUpdate(); // downloading uploads can take a moment
            const uploads = await collectUploads(session, m);
            applyModal(session, 'images', m, undefined, uploads);
            if (uploads.problems.length) session.status = `${session.status ?? ''} ⚠️ ${uploads.problems.join('; ')}`.trim();
            return m.editReply(renderDashboard(session));
        }

        case 'content':
        case 'authorfooter':
        case 'color':
        case 'addfield': {
            const m = await promptModal(session, i, action);
            if (!m) return;
            applyModal(session, action, m);
            return m.update(renderDashboard(session));
        }

        case 'field': {
            const idx = Number.parseInt(i.values[0], 10);
            if (!b.fields[idx]) {
                session.status = '⚠️ That field no longer exists';
                return i.update(renderDashboard(session));
            }
            const m = await promptModal(session, i, 'editfield', idx);
            if (!m) return;
            applyModal(session, 'editfield', m, idx);
            return m.update(renderDashboard(session));
        }

        case 'components':
            session.view = 'components';
            managerContext(session).status = null;
            return i.update(renderDashboard(session));

        case 'post':
            return handlePost(session, i);
        case 'previewall':
            return handlePreviewAll(session, i);
        case 'json':
            return handleJson(session, i);
        case 'emojihelp':
            return handleEmojiHelp(session, i);

        case 'close':
            session.collector?.stop('closed');
            if (i.message.flags?.has?.(MessageFlags.IsComponentsV2)) {
                return i.update({ components: [new TextDisplayBuilder().setContent('Embed builder closed.')] });
            }
            return i.update({ content: 'Embed builder closed.', embeds: [], components: [] });

        default:
            return i.deferUpdate();
    }
}

// ---------------------------------------------------------------------------
// session plumbing
// ---------------------------------------------------------------------------

/** A message can't switch between embed and Components V2 layouts, so the dashboard moves to a
 *  new ephemeral message and the old one is deleted. */
async function remount(session, i) {
    await i.deferUpdate();
    const payload = renderDashboard(session);
    const msg = await i.followUp({ ...payload, flags: (payload.flags ?? 0) | MessageFlags.Ephemeral });
    session.lastInteraction = i;
    attachCollector(session, msg);
    await i.deleteReply().catch(() => {});
}

function attachCollector(session, message) {
    session.collector?.stop('remount');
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
            if (IGNORABLE_CODES.has(error?.code)) {
                logger.warn(`[EmbedBuilder] "${action}" was already answered by another handler (${error.code}). Make your interactionCreate router ignore custom IDs starting with "${PREFIX}:".`);
                return;
            }
            logger.error(`[EmbedBuilder] Action "${action}" failed:`, error);
            const content = '❌ That action failed. Your content is still here, so please try again.';
            try {
                if (i.deferred || i.replied) await i.followUp({ content, flags: MessageFlags.Ephemeral });
                else await i.reply({ content, flags: MessageFlags.Ephemeral });
            } catch { /* nothing else to do */ }
        }
    });

    collector.on('end', async (_c, reason) => {
        if (reason === 'remount') return;
        const key = `${session.guildId}:${session.userId}`;
        if (sessions.get(key) === session) sessions.delete(key);
        if (reason === 'closed') return;
        const note = reason === 'idle' ? 'Embed builder closed after inactivity.' : 'Embed builder closed because you opened a new one.';
        const isV2 = message.flags?.has?.(MessageFlags.IsComponentsV2);
        const edit = isV2
            ? { message: message.id, components: [new TextDisplayBuilder().setContent(note)] }
            : { message: message.id, content: note, components: [] };
        await session.lastInteraction?.editReply(edit).catch(() => {});
    });
}

// ---------------------------------------------------------------------------
// command
// ---------------------------------------------------------------------------

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('embedbuilder')
        .setDescription('Build and post custom embeds or Components V2 containers with live preview')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .addStringOption((o) =>
            o.setName('message')
                .setDescription('Edit a message I already posted: paste its link (right-click → Copy Message Link) or ID')
                .setRequired(false),
        )
        .addStringOption((o) =>
            o.setName('format')
                .setDescription('Skip the format question')
                .setRequired(false)
                .addChoices(
                    { name: 'Classic Embed', value: 'embed' },
                    { name: 'Components V2 Container', value: 'container' },
                ),
        ),

    async execute(interaction) {
        try {
            if (!interaction.inGuild()) {
                return await interaction.reply({ content: 'This command only works in a server.', flags: MessageFlags.Ephemeral });
            }
            const deferred = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
            if (!deferred) return;

            // Editing a message that is already posted
            let imported = null;
            let editInfo = null;
            const messageOption = interaction.options.getString('message');
            if (messageOption) {
                const fail = (text) => interaction.editReply({ content: `❌ ${text}`, embeds: [], components: [] });
                const target = parseTarget(messageOption, interaction.channelId);
                if (!target) return await fail('I couldn\'t read that. Right-click the message → **Copy Message Link** and paste it here.');
                if (target.guildId && target.guildId !== interaction.guildId) return await fail('That message is from a different server.');
                const channel = await interaction.guild.channels.fetch(target.channelId).catch(() => null);
                if (!channel?.isTextBased?.()) return await fail('I can\'t find that message\'s channel.');
                if (!channel.permissionsFor(interaction.member)?.has(PermissionFlagsBits.ViewChannel)) return await fail('You can\'t see that channel.');
                const message = await channel.messages.fetch(target.messageId).catch(() => null);
                if (!message) return await fail('I couldn\'t find that message. Check the link.');
                if (message.author.id !== interaction.client.user.id) return await fail('I can only edit messages that **I** posted.');
                imported = importMessage(message);
                if (!imported) return await fail('That message has no embed or container I can edit.');
                const saved = await loadHiddenMessage(interaction.client, interaction.guildId, message.id);
                const existingRows = message.components.filter((c) => c.type === 1).map((c) => c.toJSON());
                editInfo = {
                    channelId: channel.id,
                    messageId: message.id,
                    url: message.url,
                    components: saved?.items ?? [],
                    hadSaved: Boolean(saved),
                    keepRows: !saved && existingRows.length > 0,
                    existingRows,
                };
            }

            const format = imported?.format ?? interaction.options.getString('format');
            const session = {
                sid: interaction.id,
                userId: interaction.user.id,
                guildId: interaction.guildId,
                state: imported
                    ? { ...freshState(imported.format), blocks: imported.blocks, components: editInfo.components }
                    : freshState(format ?? 'embed'),
                edit: editInfo,
                ctx: await createEmojiContext(interaction.client, interaction.guild),
                status: null,
                collector: null,
                assets: new Map(), // downloaded images (url → file)
                lastInteraction: interaction,
            };

            const key = `${session.guildId}:${session.userId}`;
            sessions.get(key)?.collector?.stop('replaced');
            sessions.set(key, session);

            if (editInfo) {
                session.status = `✏️ Loaded the message. Change what you want, then press **Save changes**.${editInfo.keepRows ? '\n⚠️ Its buttons/menus weren\'t made here, so they stay as they are.' : ''}${imported.format === 'container' ? '\nℹ️ Containers are read back as well as possible. Check the preview before saving.' : ''}`;
            }
            await interaction.editReply(format ? renderDashboard(session) : renderChooser(session));
            attachCollector(session, await interaction.fetchReply());
        } catch (error) {
            logger.error('[EmbedBuilder] Failed to open:', error);
            const content = '❌ Failed to open the embed builder. Please try again.';
            if (interaction.deferred || interaction.replied) await interaction.editReply({ content, embeds: [], components: [] }).catch(() => {});
            else await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
        }
    },
};
