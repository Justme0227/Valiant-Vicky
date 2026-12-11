import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ContainerBuilder,
    LabelBuilder,
    MessageFlags,
    ModalBuilder,
    RadioGroupBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    TextDisplayBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';
import { RichEmbed } from './richEmbed.js';
import { logger } from './logger.js';

/*
 * Hidden-message components: buttons and select menus under a posted message.
 * When someone presses one, only THEY see a hidden (ephemeral) message. Staff can edit
 * those hidden messages at any time (embed builder → Components, or /hiddenreply).
 *
 * Saved in the database per posted message:  hmsg:<guildId>:<messageId>  →  { channelId, items }
 *   button item: { id, kind: 'button', label, emoji, style, reply }
 *   select item: { id, kind: 'select', placeholder, options: [{ id, label, description, emoji, reply }] }
 *   reply:       { title, description, color, image }
 */

export const CLICK_PREFIX = 'hc-';          // custom IDs of real components
export const PREVIEW_PREFIX = 'hc-preview-'; // custom IDs used in previews (they only say "this is a preview")
export const MAX_ROWS = 5;
export const MAX_OPTIONS = 25;

const GOLD = 0xf1c40f;
const MODAL_MS = 10 * 60_000;

const STYLES = {
    primary: { label: 'Blue', style: ButtonStyle.Primary, icon: '🟦' },
    secondary: { label: 'Grey', style: ButtonStyle.Secondary, icon: '⬜' },
    success: { label: 'Green', style: ButtonStyle.Success, icon: '🟩' },
    danger: { label: 'Red', style: ButtonStyle.Danger, icon: '🟥' },
};

const newId = () => `${Math.random().toString(36).slice(2, 7)}${Date.now().toString(36).slice(-3)}`;
const trunc = (text, n) => (String(text).length > n ? `${String(text).slice(0, Math.max(0, n - 1))}…` : String(text));
const isUrl = (text) => /^https?:\/\/\S+$/i.test(text);

export const blankReply = () => ({ title: null, description: null, color: null, image: null });
export const hasReply = (reply) => Boolean(reply && (reply.title || reply.description || reply.image));

// ---------------------------------------------------------------- emojis

/** Accepts a unicode emoji or <:name:id> / <a:name:id>. Returns what discord.js wants, or null. */
export function parseEmoji(text) {
    const value = String(text ?? '').trim();
    if (!value) return null;
    const custom = value.match(/^<(a?):(\w{2,32}):(\d{15,25})>$/);
    if (custom) return { animated: custom[1] === 'a', name: custom[2], id: custom[3] };
    const first = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(value)][0]?.segment;
    if (first && first === value && (/\p{Extended_Pictographic}/u.test(first) || /^\p{Regional_Indicator}{2}$/u.test(first) || /^[0-9#*]️?⃣$/u.test(first))) return first;
    return null;
}

// ---------------------------------------------------------------- building the real components

export function rowsNeeded(items) {
    let rows = 0;
    let inRow = 0;
    for (const item of items) {
        if (item.kind === 'button') {
            if (inRow === 0 || inRow >= 5) { rows += 1; inRow = 0; }
            inRow += 1;
        } else {
            rows += 1;
            inRow = 0;
        }
    }
    return rows;
}

/** Buttons fill rows of 5, every select menu gets a row of its own. */
export function buildRows(items, { idPrefix = CLICK_PREFIX } = {}) {
    const rows = [];
    let current = null;
    for (const item of items) {
        if (item.kind === 'button') {
            if (!current || current.components.length >= 5) {
                current = new ActionRowBuilder();
                rows.push(current);
            }
            const button = new ButtonBuilder()
                .setCustomId(`${idPrefix}${item.id}`)
                .setLabel(trunc(item.label || 'Button', 80))
                .setStyle((STYLES[item.style] ?? STYLES.primary).style);
            const emoji = parseEmoji(item.emoji);
            if (emoji) button.setEmoji(emoji);
            current.addComponents(button);
        } else {
            current = null;
            const menu = new StringSelectMenuBuilder()
                .setCustomId(`${idPrefix}${item.id}`)
                .setPlaceholder(trunc(item.placeholder || 'Choose an option…', 150))
                .setMinValues(1)
                .setMaxValues(1);
            for (const option of item.options.slice(0, MAX_OPTIONS)) {
                const o = new StringSelectMenuOptionBuilder().setLabel(trunc(option.label, 100)).setValue(option.id);
                if (option.description) o.setDescription(trunc(option.description, 100));
                const emoji = parseEmoji(option.emoji);
                if (emoji) o.setEmoji(emoji);
                menu.addOptions(o);
            }
            rows.push(new ActionRowBuilder().addComponents(menu));
        }
    }
    return rows;
}

// ---------------------------------------------------------------- saving / loading

const key = (guildId, messageId) => `hmsg:${guildId}:${messageId}`;

export async function saveHiddenMessage(client, guildId, messageId, channelId, items) {
    await client.db.set(key(guildId, messageId), { channelId, items: JSON.parse(JSON.stringify(items)) });
}

export async function loadHiddenMessage(client, guildId, messageId) {
    const data = await client.db.get(key(guildId, messageId)).catch(() => null);
    return data && Array.isArray(data.items) ? data : null;
}

// ---------------------------------------------------------------- what people see when they press something

export function hiddenReplyPayload(reply) {
    if (!hasReply(reply)) {
        return { embeds: [new RichEmbed().setColor(GOLD).setDescription('ℹ️ Nothing has been set up for this yet.')], flags: MessageFlags.Ephemeral };
    }
    const embed = new RichEmbed().setColor(Number.isInteger(reply.color) ? reply.color : GOLD);
    if (reply.title) embed.setTitle(reply.title);
    if (reply.description) embed.setDescription(reply.description);
    if (reply.image && isUrl(reply.image)) embed.setImage(reply.image);
    return { embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
}

/** Called for every press on a component whose custom ID starts with "hc-". */
export async function handleHiddenClick(interaction) {
    const id = interaction.customId.slice(CLICK_PREFIX.length);
    if (id.startsWith('preview-')) {
        return interaction.reply({ content: '👀 This is only a preview. Post the message and then this shows its hidden message.', flags: MessageFlags.Ephemeral });
    }
    const data = interaction.guildId ? await loadHiddenMessage(interaction.client, interaction.guildId, interaction.message.id) : null;
    const item = data?.items.find((x) => x.id === id);
    if (!item) {
        return interaction.reply({ content: '❌ This button isn\'t set up anymore.', flags: MessageFlags.Ephemeral });
    }
    let reply = item.reply;
    if (item.kind === 'select') {
        reply = item.options.find((o) => o.id === interaction.values?.[0])?.reply;
    }
    return interaction.reply(hiddenReplyPayload(reply));
}

// ---------------------------------------------------------------- the manager panel (shared by the embed builder and /hiddenreply)

/*
 * ctx = {
 *   prefix:   custom-ID prefix; every component is `${prefix}:cm_<action>`
 *   format:   'embed' | 'container'  (what kind of message the panel is shown in)
 *   items:    the components (edited in place)
 *   state:    { selected, option }
 *   status:   a line shown under the list
 *   title, backLabel
 *   onChange: async () => {} called after every change (save / update the real message)
 *   touch:    (modalSubmitInteraction) => {} lets the caller remember the latest interaction
 * }
 */

function describe(ctx) {
    const { items, state } = ctx;
    if (!items.length) return 'No components yet. Press **Add button** or **Add select menu** below.';
    const lines = [];
    for (const item of items) {
        const mark = item.id === state.selected ? '👉 ' : '';
        if (item.kind === 'button') {
            lines.push(`${mark}🔘 **${trunc(item.label, 40)}** · ${STYLES[item.style]?.label ?? 'Blue'} · ${hasReply(item.reply) ? '💬 message set' : '⚠️ no hidden message yet'}`);
        } else {
            lines.push(`${mark}📋 **Menu** "${trunc(item.placeholder, 40)}" · ${item.options.length} option${item.options.length === 1 ? '' : 's'}`);
            for (const option of item.options) {
                const sub = item.id === state.selected && option.id === state.option ? '👉' : '↳';
                lines.push(`   ${sub} ${trunc(option.label, 40)} · ${hasReply(option.reply) ? '💬' : '⚠️ no message yet'}`);
            }
        }
    }
    return lines.join('\n');
}

function managerRows(ctx) {
    const { items, state } = ctx;
    const id = (action) => `${ctx.prefix}:cm_${action}`;
    const selected = items.find((x) => x.id === state.selected) ?? null;
    if (!selected) { state.selected = null; state.option = null; }
    if (selected?.kind === 'select' && !selected.options.some((o) => o.id === state.option)) state.option = null;

    const itemMenu = new StringSelectMenuBuilder().setCustomId(id('item'));
    if (items.length) {
        itemMenu.setPlaceholder('Pick a button or menu to edit…').addOptions(items.slice(0, 25).map((item) => new StringSelectMenuOptionBuilder()
            .setLabel(trunc(item.kind === 'button' ? `Button: ${item.label}` : `Menu: ${item.placeholder}`, 100))
            .setValue(item.id)
            .setDefault(item.id === state.selected)));
    } else {
        itemMenu.setPlaceholder('Nothing to edit yet').setDisabled(true).addOptions(new StringSelectMenuOptionBuilder().setLabel('Nothing yet').setValue('none'));
    }

    const optMenu = new StringSelectMenuBuilder().setCustomId(id('opt'));
    if (selected?.kind === 'select') {
        optMenu.setPlaceholder('Pick one option to edit its message…').addOptions(
            new StringSelectMenuOptionBuilder().setLabel('— the whole menu —').setValue('__menu').setDefault(!state.option),
            ...selected.options.slice(0, 24).map((o) => new StringSelectMenuOptionBuilder()
                .setLabel(trunc(o.label, 100)).setValue(o.id).setDefault(o.id === state.option)),
        );
    } else {
        optMenu.setPlaceholder('Select a menu above to edit its options').setDisabled(true).addOptions(new StringSelectMenuOptionBuilder().setLabel('No menu picked').setValue('none'));
    }

    const needsOption = selected?.kind === 'select' && !state.option;
    const btn = (action, label, emoji, style, disabled = false) => new ButtonBuilder().setCustomId(id(action)).setLabel(label).setEmoji(emoji).setStyle(style).setDisabled(disabled);
    return [
        new ActionRowBuilder().addComponents(itemMenu),
        new ActionRowBuilder().addComponents(optMenu),
        new ActionRowBuilder().addComponents(
            btn('addbtn', 'Add button', '🔘', ButtonStyle.Success),
            btn('addmenu', 'Add select menu', '📋', ButtonStyle.Success),
            btn('look', 'Edit look', '🎨', ButtonStyle.Primary, !selected),
            btn('msg', 'Edit hidden message', '💬', ButtonStyle.Primary, !selected || needsOption),
            btn('remove', selected?.kind === 'select' && state.option ? 'Remove option' : 'Remove', '🗑️', ButtonStyle.Danger, !selected),
        ),
        new ActionRowBuilder().addComponents(btn('back', ctx.backLabel ?? 'Back', '⬅️', ButtonStyle.Secondary)),
    ];
}

export function renderManager(ctx) {
    const rowsUsed = rowsNeeded(ctx.items);
    const text = [
        `**Hidden-message components** · rows used ${rowsUsed}/${MAX_ROWS}`,
        'When someone presses a button or picks a menu option, **only they** see its hidden message.',
        '',
        describe(ctx),
        ctx.status ? `\n${ctx.status}` : '',
    ].join('\n');
    const rows = managerRows(ctx);

    if (ctx.format === 'container') {
        const container = new ContainerBuilder().setAccentColor(GOLD).addTextDisplayComponents(
            new TextDisplayBuilder().setContent(trunc(`### 🧩 ${ctx.title ?? 'Components'}\n${text}`, 3500)),
        );
        return { components: [container, ...rows], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
    }
    return {
        content: '',
        embeds: [new RichEmbed().setColor(GOLD).setTitle(`🧩 ${ctx.title ?? 'Components'}`).setDescription(trunc(text, 4000))],
        components: rows,
        allowedMentions: { parse: [] },
    };
}

// ---- modals

function textLabel(id, label, { value, max, style = TextInputStyle.Short, required = false, placeholder, description } = {}) {
    const input = new TextInputBuilder().setCustomId(id).setStyle(style).setRequired(required).setMaxLength(max);
    if (value) input.setValue(String(value).slice(0, max));
    if (placeholder) input.setPlaceholder(placeholder.slice(0, 100));
    const l = new LabelBuilder().setLabel(label).setTextInputComponent(input);
    if (description) l.setDescription(description.slice(0, 100));
    return l;
}
function styleLabel(current = 'primary') {
    return new LabelBuilder().setLabel('Button color').setRadioGroupComponent(
        new RadioGroupBuilder().setCustomId('style').setRequired(false).addOptions(
            Object.entries(STYLES).map(([value, s]) => ({ label: s.label, value, default: value === current })),
        ),
    );
}

const readText = (m, id) => {
    try { return m.fields.getTextInputValue(id)?.trim() ?? ''; } catch { return ''; }
};
const readRadio = (m, id) => {
    try { return m.fields.getRadioGroup(id) ?? null; } catch { return null; }
};

async function ask(ctx, i, modal) {
    const modalId = `${ctx.prefix}:modal:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    await i.showModal(modal.setCustomId(modalId));
    try {
        const submitted = await i.awaitModalSubmit({ time: MODAL_MS, filter: (m) => m.customId === modalId && m.user.id === i.user.id });
        ctx.touch?.(submitted);
        return submitted;
    } catch {
        return null; // closed without sending
    }
}

/** "🎮 Gaming | Play games" per line → options. Keeps old hidden messages when the label stays the same. */
function parseOptionLines(text, previous = []) {
    const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean).slice(0, MAX_OPTIONS);
    const parsed = lines.map((line) => {
        const [left, ...rest] = line.split('|');
        let label = left.trim();
        let emoji = null;
        const first = label.split(/\s+/)[0];
        if (first && label.length > first.length && parseEmoji(first)) { emoji = first; label = label.slice(first.length).trim(); }
        return { label: label.slice(0, 100), description: rest.join('|').trim().slice(0, 100) || null, emoji };
    }).filter((p) => p.label);

    const newLabels = new Set(parsed.map((p) => p.label.toLowerCase()));
    const used = new Set();
    return parsed.map((p, index) => {
        let prev = previous.find((o) => !used.has(o.id) && o.label.toLowerCase() === p.label.toLowerCase());
        const byIndex = previous[index];
        if (!prev && byIndex && !used.has(byIndex.id) && !newLabels.has(byIndex.label.toLowerCase())) prev = byIndex;
        if (prev) used.add(prev.id);
        return { id: prev?.id ?? newId(), ...p, reply: prev?.reply ?? blankReply() };
    });
}

const optionLines = (options) => options.map((o) => `${o.emoji ? `${o.emoji} ` : ''}${o.label}${o.description ? ` | ${o.description}` : ''}`).join('\n');

function replyFromModal(m) {
    const colorText = readText(m, 'color');
    const image = readText(m, 'image');
    const problems = [];
    let color = null;
    if (colorText) {
        const match = colorText.match(/^#?([0-9a-f]{6})$/i);
        if (match) color = parseInt(match[1], 16);
        else problems.push('the color must look like `#F1C40F`');
    }
    let img = null;
    if (image) {
        if (isUrl(image)) img = image;
        else problems.push('the image link must start with `https://`');
    }
    return { reply: { title: readText(m, 'title') || null, description: m.fields.getTextInputValue('description') || null, color, image: img }, problems };
}

const hex = (n) => `#${Number(n).toString(16).padStart(6, '0').toUpperCase()}`;

function replyModal(title, reply = blankReply()) {
    return new ModalBuilder().setTitle(title.slice(0, 45)).addLabelComponents(
        textLabel('title', 'Title (optional)', { value: reply.title, max: 256 }),
        textLabel('description', 'Message', { value: reply.description, max: 4000, style: TextInputStyle.Paragraph, placeholder: 'What the person sees when they press it. Line breaks and **bold** work.' }),
        textLabel('color', 'Color (optional)', { value: Number.isInteger(reply.color) ? hex(reply.color) : '', max: 7, placeholder: '#F1C40F' }),
        textLabel('image', 'Image link (optional)', { value: reply.image, max: 500, placeholder: 'https://…' }),
    );
}

async function changed(ctx) {
    try {
        await ctx.onChange?.();
    } catch (error) {
        logger.error('[HiddenComponents] saving failed:', error);
        ctx.status = `⚠️ ${ctx.status ?? ''}\n⚠️ But saving/updating the message failed: ${trunc(error.message, 150)}`.trim();
    }
}

/**
 * Handles a manager action. Returns 'back' when the caller should leave the manager,
 * otherwise it answers the interaction itself (and returns true).
 */
export async function handleManager(ctx, i, customId) {
    const action = customId.split(':cm_')[1];
    const { items, state } = ctx;
    const item = items.find((x) => x.id === state.selected) ?? null;
    ctx.status = null;

    if (action === 'back') return 'back';

    if (action === 'item') {
        state.selected = i.values[0];
        state.option = null;
        return i.update(renderManager(ctx));
    }
    if (action === 'opt') {
        state.option = i.values[0] === '__menu' ? null : i.values[0];
        return i.update(renderManager(ctx));
    }

    if (action === 'addbtn') {
        if (rowsNeeded([...items, { kind: 'button' }]) > MAX_ROWS) {
            ctx.status = `⚠️ A message can have at most ${MAX_ROWS} rows of components. Remove something first.`;
            return i.update(renderManager(ctx));
        }
        const m = await ask(ctx, i, new ModalBuilder().setTitle('Add button').addLabelComponents(
            textLabel('label', 'Button text', { max: 80, required: true, placeholder: 'Rules' }),
            textLabel('emoji', 'Emoji (optional)', { max: 60, placeholder: 'Paste one emoji, e.g. 📜 or <:name:id>' }),
            styleLabel('primary'),
            textLabel('title', 'Hidden message title (optional)', { max: 256 }),
            textLabel('description', 'Hidden message text', { max: 4000, style: TextInputStyle.Paragraph, placeholder: 'What the person sees when they press it.' }),
        ));
        if (!m) return;
        const emojiText = readText(m, 'emoji');
        const created = {
            id: newId(),
            kind: 'button',
            label: readText(m, 'label').slice(0, 80) || 'Button',
            emoji: parseEmoji(emojiText) ? emojiText : null,
            style: readRadio(m, 'style') && STYLES[readRadio(m, 'style')] ? readRadio(m, 'style') : 'primary',
            reply: { title: readText(m, 'title') || null, description: m.fields.getTextInputValue('description') || null, color: null, image: null },
        };
        items.push(created);
        state.selected = created.id;
        state.option = null;
        ctx.status = `✅ Button **${created.label}** added.${emojiText && !created.emoji ? ' ⚠️ I couldn\'t read that emoji, so it has none.' : ''} Use **Edit hidden message** for color and image.`;
        await changed(ctx);
        return m.update(renderManager(ctx));
    }

    if (action === 'addmenu') {
        if (rowsNeeded([...items, { kind: 'select' }]) > MAX_ROWS) {
            ctx.status = `⚠️ A message can have at most ${MAX_ROWS} rows of components. Remove something first.`;
            return i.update(renderManager(ctx));
        }
        const m = await ask(ctx, i, new ModalBuilder().setTitle('Add select menu').addLabelComponents(
            textLabel('placeholder', 'Text shown on the menu', { max: 150, placeholder: 'Choose a topic…' }),
            textLabel('options', 'Options (one per line)', {
                max: 4000, required: true, style: TextInputStyle.Paragraph,
                placeholder: '📜 Rules | Read the server rules\n🎮 Gaming | Game channels\n❓ Help',
                description: 'Format: emoji Label | short description (emoji and description are optional)',
            }),
        ));
        if (!m) return;
        const options = parseOptionLines(m.fields.getTextInputValue('options'));
        if (!options.length) {
            ctx.status = '⚠️ Add at least one option, one per line.';
            return m.update(renderManager(ctx));
        }
        const created = { id: newId(), kind: 'select', placeholder: readText(m, 'placeholder') || 'Choose an option…', options };
        items.push(created);
        state.selected = created.id;
        state.option = null;
        ctx.status = `✅ Menu added with ${options.length} option${options.length === 1 ? '' : 's'}. Pick an option in the second menu, then press **Edit hidden message** to set what it shows.`;
        await changed(ctx);
        return m.update(renderManager(ctx));
    }

    if (!item) {
        ctx.status = '⚠️ Pick a button or menu first.';
        return i.update(renderManager(ctx));
    }
    const option = item.kind === 'select' ? item.options.find((o) => o.id === state.option) ?? null : null;

    if (action === 'look') {
        let modal;
        if (item.kind === 'button') {
            modal = new ModalBuilder().setTitle('Edit button').addLabelComponents(
                textLabel('label', 'Button text', { value: item.label, max: 80, required: true }),
                textLabel('emoji', 'Emoji (optional)', { value: item.emoji, max: 60, placeholder: 'Paste one emoji' }),
                styleLabel(item.style),
            );
        } else if (option) {
            modal = new ModalBuilder().setTitle('Edit option').addLabelComponents(
                textLabel('label', 'Option text', { value: option.label, max: 100, required: true }),
                textLabel('description', 'Short description (optional)', { value: option.description, max: 100 }),
                textLabel('emoji', 'Emoji (optional)', { value: option.emoji, max: 60, placeholder: 'Paste one emoji' }),
            );
        } else {
            modal = new ModalBuilder().setTitle('Edit select menu').addLabelComponents(
                textLabel('placeholder', 'Text shown on the menu', { value: item.placeholder, max: 150 }),
                textLabel('options', 'Options (one per line)', {
                    value: optionLines(item.options), max: 4000, required: true, style: TextInputStyle.Paragraph,
                    description: 'Emoji Label | description. Renamed lines lose their hidden message.',
                }),
            );
        }
        const m = await ask(ctx, i, modal);
        if (!m) return;
        if (item.kind === 'button') {
            const emojiText = readText(m, 'emoji');
            item.label = readText(m, 'label').slice(0, 80) || item.label;
            item.emoji = parseEmoji(emojiText) ? emojiText : null;
            const picked = readRadio(m, 'style');
            if (picked && STYLES[picked]) item.style = picked;
            ctx.status = `✅ Button updated.${emojiText && !item.emoji ? ' ⚠️ I couldn\'t read that emoji, so it has none.' : ''}`;
        } else if (option) {
            const emojiText = readText(m, 'emoji');
            option.label = readText(m, 'label').slice(0, 100) || option.label;
            option.description = readText(m, 'description').slice(0, 100) || null;
            option.emoji = parseEmoji(emojiText) ? emojiText : null;
            ctx.status = '✅ Option updated.';
        } else {
            const options = parseOptionLines(m.fields.getTextInputValue('options'), item.options);
            if (!options.length) {
                ctx.status = '⚠️ A menu needs at least one option. Nothing was changed.';
                return m.update(renderManager(ctx));
            }
            item.placeholder = readText(m, 'placeholder') || item.placeholder;
            item.options = options;
            state.option = null;
            ctx.status = '✅ Menu updated.';
        }
        await changed(ctx);
        return m.update(renderManager(ctx));
    }

    if (action === 'msg') {
        const target = item.kind === 'button' ? item : option;
        if (!target) {
            ctx.status = '⚠️ Pick one option of the menu first (second drop-down).';
            return i.update(renderManager(ctx));
        }
        const m = await ask(ctx, i, replyModal(item.kind === 'button' ? 'Hidden message' : `Hidden message: ${option.label}`, target.reply ?? blankReply()));
        if (!m) return;
        const { reply, problems } = replyFromModal(m);
        target.reply = reply;
        ctx.status = problems.length ? `⚠️ Saved, but ${problems.join('; ')}.` : '✅ Hidden message saved. It is live right away.';
        await changed(ctx);
        return m.update(renderManager(ctx));
    }

    if (action === 'remove') {
        if (item.kind === 'select' && option) {
            if (item.options.length <= 1) {
                items.splice(items.indexOf(item), 1);
                state.selected = null;
                state.option = null;
                ctx.status = '🗑️ That was the last option, so the whole menu was removed.';
            } else {
                item.options.splice(item.options.indexOf(option), 1);
                state.option = null;
                ctx.status = `🗑️ Option **${trunc(option.label, 40)}** removed.`;
            }
        } else {
            items.splice(items.indexOf(item), 1);
            state.selected = null;
            state.option = null;
            ctx.status = '🗑️ Removed.';
        }
        await changed(ctx);
        return i.update(renderManager(ctx));
    }

    return i.deferUpdate();
}
