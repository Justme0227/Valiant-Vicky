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
} from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';
import { getColor } from '../../config/bot.js';
import { createEmojiContext, resolveEmojis, sampleEmojiNames } from '../../utils/emojiResolver.js';

/*
 * /embedbuilder — build and post a classic embed OR a Components V2 container.
 *
 * Interaction design (also the fix for "error shown although it worked"):
 *  - Every custom ID carries a per-session id, and the collector listens on the dashboard
 *    MESSAGE (not the whole channel). Old/duplicate sessions can no longer grab the same click
 *    and fail with "interaction already acknowledged".
 *  - Every modal gets a unique ID per opening, so a dismissed modal can't make a later submit
 *    be handled twice.
 *  - The dashboard is always edited through the interaction that triggered the change
 *    (update / editReply), never through the original command token, which expires after 15 min.
 *  - Validation problems are shown in the dashboard's status line instead of extra error replies.
 *  - Errors that only mean "Discord already got a response" (10062 / 40060) are logged, not shown.
 */

const PREFIX = 'eb_main';
const MAX_FIELDS = 25;
const IDLE_MS = 14 * 60_000;
const MODAL_MS = 10 * 60_000;
const EMBED_LIMIT = 6000;
const V2_TEXT_LIMIT = 4000;
const IGNORABLE_CODES = new Set([10062, 40060]); // Unknown interaction, already acknowledged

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
const isValidHex = (str) => /^#?[0-9A-Fa-f]{6}$/.test(str);
const normHex = (str) => `#${str.replace(/^#/, '').toUpperCase()}`;
const trunc = (str, n) => (str.length > n ? `${str.slice(0, n - 1)}…` : str);

function defaultColor() {
    try {
        const c = getColor('primary');
        if (typeof c === 'number' && Number.isFinite(c)) return c;
    } catch { /* fall through */ }
    return 0x336699;
}
function colorInt(state) {
    if (state.color === 'none') return null;
    if (state.color && isValidHex(state.color)) return parseInt(state.color.replace('#', ''), 16);
    return defaultColor();
}
function infoColor() {
    try {
        const c = getColor('info');
        if (typeof c === 'number') return c;
    } catch { /* ignore */ }
    return 0x3498db;
}

const isEmpty = (s) => !s.title && !s.description && s.fields.length === 0 && !s.author?.name && !s.image && !s.thumbnail;

function freshState(format) {
    return {
        format, // 'embed' | 'container'
        title: null,
        description: null,
        color: null, // null = default, '#RRGGBB', or 'none'
        author: null, // { name, iconUrl, url }
        footer: null, // { text, iconUrl }
        thumbnail: null,
        image: null,
        timestamp: false,
        fields: [],
        channelId: null,
    };
}

// ---------------------------------------------------------------------------
// rendering: shared resolved content
// ---------------------------------------------------------------------------

/** Resolves emojis in all text, collecting warnings. */
function resolveState(state, ctx) {
    const warnings = new Set();
    let external = false;
    const embed = state.format === 'embed';
    const r = (text, where, customAllowed = true) => {
        if (!text) return text;
        const out = resolveEmojis(text, ctx, { customAllowed, where });
        out.warnings.forEach((w) => warnings.add(w));
        if (out.external) external = true;
        return out.text;
    };
    return {
        title: r(state.title, 'title'),
        description: r(state.description, 'description'),
        author: state.author?.name ? { ...state.author, name: r(state.author.name, 'author', !embed) } : null,
        footer: state.footer?.text ? { ...state.footer, text: r(state.footer.text, 'footer', !embed) } : null,
        fields: state.fields.map((f, i) => ({ ...f, name: r(f.name, `field ${i + 1}`), value: r(f.value, `field ${i + 1}`) })),
        warnings: [...warnings],
        external,
    };
}

function embedSize(c) {
    return (c.title?.length ?? 0) + (c.description?.length ?? 0) + (c.author?.name?.length ?? 0)
        + (c.footer?.text?.length ?? 0) + c.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
}

function limitProblems(state, c) {
    const p = [];
    if (state.format === 'embed') {
        if ((c.title?.length ?? 0) > 256) p.push('Title is over 256 characters');
        if ((c.description?.length ?? 0) > 4096) p.push('Description is over 4096 characters');
        if ((c.author?.name?.length ?? 0) > 256) p.push('Author is over 256 characters');
        if ((c.footer?.text?.length ?? 0) > 2048) p.push('Footer is over 2048 characters');
        c.fields.forEach((f, i) => {
            if (f.name.length > 256) p.push(`Field ${i + 1} name is over 256 characters`);
            if (f.value.length > 1024) p.push(`Field ${i + 1} value is over 1024 characters`);
        });
        const size = embedSize(c);
        if (size > EMBED_LIMIT) p.push(`Embed is ${size}/${EMBED_LIMIT} characters`);
    } else {
        const size = containerTextBlocks(state, c).reduce((n, b) => n + b.length, 0);
        if (size > V2_TEXT_LIMIT) p.push(`Container text is ${size}/${V2_TEXT_LIMIT} characters`);
    }
    return p;
}

// ---------------------------------------------------------------------------
// rendering: classic embed
// ---------------------------------------------------------------------------

/** @param {number} budget max total characters (dashboard shares the 6000 limit with the panel) */
function buildEmbed(state, c, { budget = EMBED_LIMIT, preview = false } = {}) {
    const e = new EmbedBuilder().setColor(colorInt(state) ?? defaultColor());
    const fields = c.fields.slice(0, MAX_FIELDS).map((f) => ({
        name: trunc(f.name || '​', 256),
        value: trunc(f.value || '​', 1024),
        inline: Boolean(f.inline),
    }));
    let title = c.title ? trunc(c.title, 256) : null;
    let description = c.description ? trunc(c.description, 4096) : null;
    const author = c.author?.name ? trunc(c.author.name, 256) : null;
    const footer = c.footer?.text ? trunc(c.footer.text, 2048) : null;

    // keep the preview inside the budget so the dashboard update never fails
    const size = () => (title?.length ?? 0) + (description?.length ?? 0) + (author?.length ?? 0) + (footer?.length ?? 0)
        + fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
    while (size() > budget && fields.length) fields.pop();
    if (size() > budget && description) description = trunc(description, Math.max(1, description.length - (size() - budget)));

    if (title) e.setTitle(title);
    if (description) e.setDescription(description);
    if (author) {
        const a = { name: author };
        if (state.author.iconUrl && isValidUrl(state.author.iconUrl)) a.iconURL = state.author.iconUrl;
        if (state.author.url && isValidUrl(state.author.url)) a.url = state.author.url;
        e.setAuthor(a);
    }
    if (footer) {
        const f = { text: footer };
        if (state.footer.iconUrl && isValidUrl(state.footer.iconUrl)) f.iconURL = state.footer.iconUrl;
        e.setFooter(f);
    }
    if (state.thumbnail && isValidUrl(state.thumbnail)) e.setThumbnail(state.thumbnail);
    if (state.image && isValidUrl(state.image)) e.setImage(state.image);
    if (state.timestamp) e.setTimestamp();
    if (fields.length) e.addFields(fields);
    if (preview && isEmpty(state)) e.setDescription('*(Empty — use the buttons below to add content)*');
    return e;
}

// ---------------------------------------------------------------------------
// rendering: Components V2 container
// ---------------------------------------------------------------------------

function containerTextBlocks(state, c) {
    const blocks = [];
    if (c.author?.name) {
        const name = c.author.url && isValidUrl(c.author.url) ? `[${c.author.name}](${c.author.url})` : c.author.name;
        blocks.push(`-# ${name}`);
    }
    const header = [c.title ? `## ${c.title}` : '', c.description ?? ''].filter(Boolean).join('\n');
    if (header) blocks.push(header);
    if (c.fields.length) blocks.push(c.fields.map((f) => `**${f.name}**\n${f.value}`).join('\n\n'));
    const footerParts = [c.footer?.text, state.timestamp ? `<t:${Math.floor(Date.now() / 1000)}:f>` : null].filter(Boolean);
    if (footerParts.length) blocks.push(`-# ${footerParts.join(' · ')}`);
    return blocks;
}

/** @param {number} budget max characters of text (dashboard shares the 4000 limit with the panel) */
function buildContainer(state, c, { budget = V2_TEXT_LIMIT, preview = false } = {}) {
    const container = new ContainerBuilder();
    const accent = colorInt(state);
    if (accent !== null) container.setAccentColor(accent);
    const sep = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
    const text = (s) => new TextDisplayBuilder().setContent(s);

    // shrink the longest pieces until the text fits the budget
    const parts = {
        author: c.author?.name ? (c.author.url && isValidUrl(c.author.url) ? `-# [${c.author.name}](${c.author.url})` : `-# ${c.author.name}`) : '',
        header: [c.title ? `## ${c.title}` : '', c.description ?? ''].filter(Boolean).join('\n'),
        fields: c.fields.map((f) => `**${f.name}**\n${f.value}`).join('\n\n'),
        footer: (() => {
            const fp = [c.footer?.text, state.timestamp ? `<t:${Math.floor(Date.now() / 1000)}:f>` : null].filter(Boolean);
            return fp.length ? `-# ${fp.join(' · ')}` : '';
        })(),
    };
    const total = () => Object.values(parts).reduce((n, s) => n + s.length, 0);
    while (total() > budget) {
        const key = Object.keys(parts).sort((a, b) => parts[b].length - parts[a].length)[0];
        const over = total() - budget;
        parts[key] = parts[key].length - over - 1 > 0 ? trunc(parts[key], parts[key].length - over) : '';
    }

    const thumb = state.thumbnail && isValidUrl(state.thumbnail) ? state.thumbnail : null;
    const image = state.image && isValidUrl(state.image) ? state.image : null;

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
    const gallery = [];
    if (thumb && !parts.header) gallery.push(thumb);
    if (image) gallery.push(image);
    if (gallery.length) {
        container.addMediaGalleryComponents(
            new MediaGalleryBuilder().addItems(...gallery.map((url) => new MediaGalleryItemBuilder().setURL(url))),
        );
    }
    if (parts.footer) {
        container.addSeparatorComponents(sep());
        container.addTextDisplayComponents(text(parts.footer));
    }
    if (preview && isEmpty(state)) container.addTextDisplayComponents(text('*(Empty — use the buttons below to add content)*'));
    return container;
}

// ---------------------------------------------------------------------------
// dashboard
// ---------------------------------------------------------------------------

function panelLines(session, c, problems) {
    const s = session.state;
    const size = s.format === 'embed'
        ? `${embedSize(c)} / ${EMBED_LIMIT}`
        : `${containerTextBlocks(s, c).reduce((n, b) => n + b.length, 0)} / ${V2_TEXT_LIMIT}`;
    const colorLabel = s.color === 'none' ? '`None`' : s.color ? `\`${s.color}\`` : '`Default`';
    const lines = [
        `**Format** › ${s.format === 'embed' ? 'Classic embed' : 'Components V2 container'}`,
        `**Post to** › ${s.channelId ? `<#${s.channelId}>` : '`Pick a channel below`'}`,
        `**Title** › ${s.title ? `\`${trunc(s.title.replace(/`/g, 'ˋ'), 40)}\`` : '`Not set`'}`,
        `**Description** › ${s.description ? `${s.description.length} character(s)` : '`Not set`'}`,
        `**Color** › ${colorLabel}`,
        `**Author** › ${s.author?.name ? `\`${trunc(s.author.name.replace(/`/g, 'ˋ'), 30)}\`` : '`Not set`'}`,
        `**Footer** › ${s.footer?.text ? `\`${trunc(s.footer.text.replace(/`/g, 'ˋ'), 30)}\`` : '`Not set`'}`,
        `**Thumbnail** › ${s.thumbnail ? '✅ Set' : '`Not set`'} · **Image** › ${s.image ? '✅ Set' : '`Not set`'}`,
        `**Timestamp** › ${s.timestamp ? '✅ On' : '`Off`'} · **Fields** › ${s.fields.length} / ${MAX_FIELDS}`,
        `**Size** › ${size}`,
    ];
    const notes = [...problems.map((p) => `⛔ ${p}`), ...c.warnings.slice(0, 5).map((w) => `⚠️ ${w}`)];
    if (c.warnings.length > 5) notes.push(`⚠️ …and ${c.warnings.length - 5} more emoji warning(s)`);
    if (s.format === 'container' && s.fields.some((f) => f.inline)) notes.push('ℹ️ Inline fields are shown stacked in containers');
    return { lines, notes };
}

function controlRows(session) {
    const s = session.state;
    const id = (a) => `${PREFIX}:${session.sid}:${a}`;
    const btn = (a, label, style, disabled = false) =>
        new ButtonBuilder().setCustomId(id(a)).setLabel(label).setStyle(style).setDisabled(disabled);

    const channelSelect = new ChannelSelectMenuBuilder()
        .setCustomId(id('channel'))
        .setPlaceholder('Channel to post in…')
        .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setMinValues(1)
        .setMaxValues(1);
    if (s.channelId) channelSelect.setDefaultChannels(s.channelId);

    const fieldSelect = new StringSelectMenuBuilder().setCustomId(id('field')).setPlaceholder(
        s.fields.length ? 'Edit, move or remove a field…' : 'No fields yet — use Add Field',
    );
    if (s.fields.length) {
        fieldSelect.addOptions(
            s.fields.slice(0, MAX_FIELDS).map((f, i) =>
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
        new ActionRowBuilder().addComponents(channelSelect),
        new ActionRowBuilder().addComponents(fieldSelect),
        new ActionRowBuilder().addComponents(
            btn('content', 'Edit Content', ButtonStyle.Primary),
            btn('authorfooter', 'Author & Footer', ButtonStyle.Secondary),
            btn('color', 'Set Color', ButtonStyle.Secondary),
            btn('images', 'Set Images', ButtonStyle.Secondary),
            btn('addfield', `Add Field (${s.fields.length}/${MAX_FIELDS})`, ButtonStyle.Primary, s.fields.length >= MAX_FIELDS),
        ),
        new ActionRowBuilder().addComponents(
            btn('timestamp', s.timestamp ? 'Timestamp: On' : 'Timestamp: Off', s.timestamp ? ButtonStyle.Success : ButtonStyle.Secondary),
            btn('switch', s.format === 'embed' ? 'Switch to Container' : 'Switch to Embed', ButtonStyle.Secondary),
            btn('json', 'JSON / Raw Data', ButtonStyle.Secondary),
            btn('emojihelp', 'Emoji Help', ButtonStyle.Secondary),
            btn('reset', 'Reset Everything', ButtonStyle.Danger),
        ),
        new ActionRowBuilder().addComponents(
            btn('post', 'Post', ButtonStyle.Success),
            btn('close', 'Close', ButtonStyle.Danger),
        ),
    ];
}

/** Full dashboard payload for the current format. */
function renderDashboard(session) {
    const s = session.state;
    const c = resolveState(s, session.ctx);
    const problems = limitProblems(s, c);
    const { lines, notes } = panelLines(session, c, problems);
    const status = session.status ? `\n\n${session.status}` : '';
    const notesText = notes.length ? `\n\n${notes.join('\n')}` : '';
    const footer = 'Closes after 14 minutes of inactivity';

    if (s.format === 'embed') {
        const panelText = `${lines.join('\n')}${notesText}${status}`;
        const panel = new EmbedBuilder()
            .setTitle('Embed Builder — Control Panel')
            .setDescription(trunc(panelText, 4096))
            .setColor(infoColor())
            .setFooter({ text: footer });
        const budget = EMBED_LIMIT - Math.min(panelText.length, 4096) - 80;
        return {
            content: '',
            embeds: [buildEmbed(s, c, { budget, preview: true }), panel],
            components: controlRows(session),
            allowedMentions: { parse: [] },
        };
    }

    const panelText = `### 🛠️ Control Panel\n${lines.join('\n')}${notesText}${status}\n-# ${footer}`;
    const label = '-# 👁️ Live preview';
    const budget = V2_TEXT_LIMIT - panelText.length - label.length - 50;
    return {
        components: [
            new TextDisplayBuilder().setContent(label),
            buildContainer(s, c, { budget: Math.max(200, budget), preview: true }),
            new ContainerBuilder().addTextDisplayComponents(new TextDisplayBuilder().setContent(trunc(panelText, 3000))),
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
                        '**Classic Embed** — the traditional Discord embed (title, fields, footer, color bar).',
                        '**Components V2 Container** — the newer container layout. Custom emojis work everywhere in it.',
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

const MODALS = {
    content: (s) =>
        new ModalBuilder().setTitle('Edit Content').addLabelComponents(
            textLabel('title', 'Title', { value: s.title, max: 256, description: EMOJI_HINT, placeholder: 'My Embed Title' }),
            textLabel('description', 'Description', {
                value: s.description, max: 4000, style: TextInputStyle.Paragraph,
                description: `${EMOJI_HINT}. Markdown works.`, placeholder: 'Write your description here...',
            }),
        ),
    authorfooter: (s) =>
        new ModalBuilder().setTitle('Author & Footer').addLabelComponents(
            textLabel('author_name', 'Author name (blank = remove)', { value: s.author?.name, max: 256 }),
            textLabel('author_icon', 'Author icon URL (optional)', { value: s.author?.iconUrl, max: 1000, placeholder: 'https://example.com/icon.png' }),
            textLabel('author_url', 'Author link URL (optional)', { value: s.author?.url, max: 1000, placeholder: 'https://example.com' }),
            textLabel('footer_text', 'Footer text (blank = remove)', { value: s.footer?.text, max: 2048 }),
            textLabel('footer_icon', 'Footer icon URL (optional)', { value: s.footer?.iconUrl, max: 1000, placeholder: 'https://example.com/icon.png' }),
        ),
    color: (s) =>
        new ModalBuilder().setTitle('Set Color').addLabelComponents(
            selectLabel(
                'preset',
                'Preset',
                COLOR_PRESETS.map((p) =>
                    new StringSelectMenuOptionBuilder()
                        .setLabel(p.label)
                        .setValue(p.value)
                        .setDefault((s.color ?? 'default') === p.value),
                ),
                'Ignored if you type a custom hex below',
            ),
            textLabel('hex', 'Custom hex (optional)', { max: 7, placeholder: '#5865F2' }),
        ),
    images: (s) =>
        new ModalBuilder().setTitle('Set Images').addLabelComponents(
            textLabel('thumbnail', 'Thumbnail URL (blank = remove)', {
                value: s.thumbnail, max: 1000, placeholder: 'https://example.com/thumb.png', description: 'Small image top-right',
            }),
            textLabel('image', 'Large image URL (blank = remove)', {
                value: s.image, max: 1000, placeholder: 'https://example.com/image.png', description: 'Full-width image at the bottom',
            }),
        ),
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
        const f = s.fields[idx];
        const positions = s.fields.slice(0, MAX_FIELDS).map((_, i) =>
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

function applyModal(session, kind, m, idx) {
    const s = session.state;
    const problems = [];

    if (kind === 'content') {
        s.title = readText(m, 'title') || null;
        s.description = readText(m, 'description') || null;
        session.status = '✅ Content updated';
    } else if (kind === 'authorfooter') {
        const name = readText(m, 'author_name');
        const icon = readText(m, 'author_icon');
        const url = readText(m, 'author_url');
        const ftext = readText(m, 'footer_text');
        const ficon = readText(m, 'footer_icon');
        if (icon && !isValidUrl(icon)) problems.push('Author icon must be an https:// URL');
        if (url && !isValidUrl(url)) problems.push('Author link must be an https:// URL');
        if (ficon && !isValidUrl(ficon)) problems.push('Footer icon must be an https:// URL');
        s.author = name ? { name, iconUrl: icon && isValidUrl(icon) ? icon : null, url: url && isValidUrl(url) ? url : null } : null;
        s.footer = ftext ? { text: ftext, iconUrl: ficon && isValidUrl(ficon) ? ficon : null } : null;
        session.status = problems.length ? `⚠️ Saved, but: ${problems.join('; ')}` : '✅ Author & footer updated';
    } else if (kind === 'color') {
        const hex = readText(m, 'hex');
        const preset = readSelect(m, 'preset');
        if (hex) {
            if (!isValidHex(hex)) {
                session.status = `⚠️ \`${trunc(hex, 10)}\` isn't a valid hex color — use #RRGGBB (e.g. #5865F2)`;
                return;
            }
            s.color = normHex(hex);
        } else if (preset) {
            s.color = preset === 'default' ? null : preset;
        }
        if (s.color === 'none' && s.format === 'embed') session.status = '✅ Color updated (embeds always have a color bar — the default is used)';
        else session.status = '✅ Color updated';
    } else if (kind === 'images') {
        const thumb = readText(m, 'thumbnail');
        const image = readText(m, 'image');
        if (thumb && !isValidUrl(thumb)) problems.push('Thumbnail must be an https:// link');
        if (image && !isValidUrl(image)) problems.push('Image must be an https:// link');
        if (!thumb || isValidUrl(thumb)) s.thumbnail = thumb || null;
        if (!image || isValidUrl(image)) s.image = image || null;
        session.status = problems.length ? `⚠️ ${problems.join('; ')} (kept the previous one)` : '✅ Images updated';
    } else if (kind === 'addfield') {
        if (s.fields.length >= MAX_FIELDS) {
            session.status = `⚠️ Embeds can have at most ${MAX_FIELDS} fields`;
            return;
        }
        s.fields.push({ name: readText(m, 'name'), value: readText(m, 'value'), inline: readRadio(m, 'inline') === 'yes' });
        session.status = `✅ Field ${s.fields.length} added`;
    } else if (kind === 'editfield') {
        if (!s.fields[idx]) {
            session.status = '⚠️ That field no longer exists';
            return;
        }
        if (readRadio(m, 'delete') === 'delete') {
            s.fields.splice(idx, 1);
            session.status = `✅ Field ${idx + 1} removed`;
            return;
        }
        const field = { name: readText(m, 'name'), value: readText(m, 'value'), inline: readRadio(m, 'inline') === 'yes' };
        const target = Number.parseInt(readSelect(m, 'position') ?? String(idx), 10);
        s.fields.splice(idx, 1);
        const to = Number.isInteger(target) ? Math.min(Math.max(target, 0), s.fields.length) : idx;
        s.fields.splice(to, 0, field);
        session.status = to === idx ? `✅ Field ${idx + 1} updated` : `✅ Field moved to position ${to + 1}`;
    }
}

async function handlePost(session, i) {
    const s = session.state;
    const guild = i.guild;
    const c = resolveState(s, session.ctx);
    const problems = limitProblems(s, c);

    if (isEmpty(s)) problems.unshift('Add at least a title, description, field, author or image first');
    if (!s.channelId) problems.unshift('Pick a channel in the "Channel to post in" menu first');

    let channel = null;
    if (!problems.length) {
        channel = await guild.channels.fetch(s.channelId).catch(() => null);
        if (!channel?.isTextBased?.()) problems.push('That channel no longer exists');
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
        const userPerms = channel.permissionsFor(i.member);
        if (userPerms && !userPerms.has(PermissionFlagsBits.SendMessages)) {
            problems.push(`You can't send messages in <#${channel.id}> yourself`);
        }
    }

    if (problems.length) {
        session.status = `⛔ Not posted: ${problems.join('; ')}`;
        return i.update(renderDashboard(session));
    }

    await i.deferUpdate();

    const canEveryone = i.memberPermissions?.has(PermissionFlagsBits.MentionEveryone);
    const allowedMentions = { parse: canEveryone ? ['users', 'roles', 'everyone'] : ['users'] };
    const payload = s.format === 'embed'
        ? { embeds: [buildEmbed(s, c)], allowedMentions }
        : { components: [buildContainer(s, c)], flags: MessageFlags.IsComponentsV2, allowedMentions };

    let sent;
    try {
        sent = await channel.send(payload);
    } catch (error) {
        logger.warn(`[EmbedBuilder] Post failed in guild ${guild.id}: ${error.message}`);
        session.status = `⛔ Discord rejected the message: ${trunc(error.message, 200)}`;
        return i.editReply(renderDashboard(session));
    }

    const extra = [];
    if (c.external && !channel.permissionsFor(guild.members.me)?.has(PermissionFlagsBits.UseExternalEmojis)) {
        extra.push('I lack **Use External Emojis** there, so emojis from other servers may show as text');
    }
    session.status = `✅ Posted to <#${channel.id}> — [jump to message](${sent.url})${extra.length ? `\n⚠️ ${extra.join('; ')}` : ''}`;
    logger.info(`[EmbedBuilder] ${i.user.tag} posted a ${s.format} in #${channel.name} (${guild.id})`);
    return i.editReply(renderDashboard(session));
}

async function handleJson(session, i) {
    const s = session.state;
    const c = resolveState(s, session.ctx);
    const data = s.format === 'embed' ? buildEmbed(s, c).toJSON() : { flags: MessageFlags.IsComponentsV2, components: [buildContainer(s, c).toJSON()] };
    const json = JSON.stringify(data, null, 2);
    if (json.length <= 1900) {
        return i.reply({ content: `\`\`\`json\n${json}\n\`\`\``, flags: MessageFlags.Ephemeral });
    }
    return i.reply({
        content: 'The JSON is too long to show inline — see the attached file.',
        files: [new AttachmentBuilder(Buffer.from(json, 'utf-8'), { name: s.format === 'embed' ? 'embed.json' : 'container.json' })],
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
        '• If the bot isn\'t in an emoji\'s server, the emoji shows as `:name:` and the dashboard warns you.',
        '• The preview may show `:name:` for other servers\' emojis if @everyone lacks **Use External Emojis** here. The posted message uses the bot\'s own permission.',
    ];
    if (names.length) lines.push('', `**Some emojis the bot can use:** ${names.map((n) => `\`:${n}:\``).join(' ')}`);
    return i.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

async function handleAction(session, i, action) {
    const s = session.state;

    switch (action) {
        case 'pick_embed':
        case 'pick_container':
            s.format = action === 'pick_embed' ? 'embed' : 'container';
            session.status = null;
            return remount(session, i);

        case 'switch':
            s.format = s.format === 'embed' ? 'container' : 'embed';
            session.status = `✅ Switched to ${s.format === 'embed' ? 'classic embed' : 'Components V2 container'}`;
            return remount(session, i);

        case 'channel':
            s.channelId = i.values[0];
            session.status = `✅ Will post to <#${s.channelId}>`;
            return i.update(renderDashboard(session));

        case 'timestamp':
            s.timestamp = !s.timestamp;
            session.status = `✅ Timestamp ${s.timestamp ? 'on' : 'off'}`;
            return i.update(renderDashboard(session));

        case 'reset': {
            const { format, channelId } = s;
            session.state = { ...freshState(format), channelId };
            session.status = '✅ Everything reset (format and channel kept)';
            return i.update(renderDashboard(session));
        }

        case 'content':
        case 'authorfooter':
        case 'color':
        case 'images':
        case 'addfield': {
            const m = await promptModal(session, i, action);
            if (!m) return;
            applyModal(session, action, m);
            return m.update(renderDashboard(session));
        }

        case 'field': {
            const idx = Number.parseInt(i.values[0], 10);
            if (!s.fields[idx]) {
                session.status = '⚠️ That field no longer exists';
                return i.update(renderDashboard(session));
            }
            const m = await promptModal(session, i, 'editfield', idx);
            if (!m) return;
            applyModal(session, 'editfield', m, idx);
            return m.update(renderDashboard(session));
        }

        case 'post':
            return handlePost(session, i);
        case 'json':
            return handleJson(session, i);
        case 'emojihelp':
            return handleEmojiHelp(session, i);

        case 'close':
            session.closing = true;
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

/** Mounts the dashboard on a NEW ephemeral message (needed because a message can't switch between
 *  embed and Components V2 layouts) and deletes the old one. */
async function remount(session, i) {
    await i.deferUpdate();
    const payload = renderDashboard(session);
    const flags = (payload.flags ?? 0) | MessageFlags.Ephemeral;
    const msg = await i.followUp({ ...payload, flags });
    session.lastInteraction = i;
    attachCollector(session, msg);
    await i.deleteReply().catch(() => {}); // removes the previous dashboard / chooser
}

function attachCollector(session, message) {
    session.collector?.stop('remount');
    session.message = message;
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
                logger.debug(`[EmbedBuilder] Ignored stale interaction (${error.code}) for "${action}"`);
                return;
            }
            logger.error(`[EmbedBuilder] Action "${action}" failed:`, error);
            const content = '❌ That action failed. Your content is still here — please try again.';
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
        // idle / replaced: strip the controls from the dashboard that is currently shown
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
        .setDescription('Build and post a custom embed or Components V2 container with live preview')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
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

            const format = interaction.options.getString('format');
            const session = {
                sid: interaction.id,
                userId: interaction.user.id,
                guildId: interaction.guildId,
                state: freshState(format ?? 'embed'),
                ctx: await createEmojiContext(interaction.client, interaction.guild),
                status: null,
                collector: null,
                lastInteraction: interaction,
            };

            const key = `${session.guildId}:${session.userId}`;
            const previous = sessions.get(key);
            if (previous) previous.collector?.stop('replaced');
            sessions.set(key, session);

            await interaction.editReply(format ? renderDashboard(session) : renderChooser(session));
            const message = await interaction.fetchReply();
            attachCollector(session, message);
        } catch (error) {
            logger.error('[EmbedBuilder] Failed to open:', error);
            const content = '❌ Failed to open the embed builder. Please try again.';
            if (interaction.deferred || interaction.replied) await interaction.editReply({ content, embeds: [], components: [] }).catch(() => {});
            else await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
        }
    },
};
