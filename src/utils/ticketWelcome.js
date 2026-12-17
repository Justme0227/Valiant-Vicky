/**
 * ticketWelcome.js
 * The message a new ticket opens with, and the questions the bot asks afterwards.
 * Each ticket type in the panel dropdown (and the "default" for everything else) has its own settings,
 * saved in the guild config as `ticketWelcome[typeId]`. The editor is `/ticket welcome`.
 */
import {
    ActionRowBuilder,
    AttachmentBuilder,
    ButtonBuilder,
    ButtonStyle,
    LabelBuilder,
    MessageFlags,
    ModalBuilder,
    RadioGroupBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    TextInputStyle,
} from 'discord.js';
import { RichEmbed } from './richEmbed.js';
import { getGuildConfig, setGuildConfig } from '../services/config/guildConfig.js';
import { logger } from './logger.js';
import {
    getPanelDesign, isValidUrl, trunc, newId, KEEP_MARK, downloadUpload, textLabel, fileLabel, readText, readFile, readRadio, infoColor,
} from './ticketPanel.js';

const PREFIX = 'tw_edit';
const IDLE_MS = 14 * 60_000;
const MODAL_MS = 10 * 60_000;
const MAX_QUESTIONS = 10;
const IGNORABLE_CODES = new Set([10062, 40060]);

export const blankWelcome = () => ({
    title: null, description: null, color: null, footer: null,
    thumbnail: null, image: null, thumbnailFile: null, imageFile: null,
    pingUser: true, pingStaff: true,
    interview: { enabled: false, title: null, pingUser: true, pingStaff: true, timeoutMin: 10, questions: [] },
});

/** The settings for one ticket type; types without their own settings use the default ones. */
export function getWelcomeSettings(config, typeId) {
    const all = config?.ticketWelcome ?? {};
    const rec = (typeId && all[typeId]) || all.default || {};
    const base = blankWelcome();
    return { ...base, ...rec, interview: { ...base.interview, ...(rec.interview ?? {}) } };
}

export const welcomeIsCustom = (w) => !!(w.title || w.description || w.color || w.footer || w.thumbnail || w.image || w.thumbnailFile || w.imageFile);

export const fillWelcome = (text, vars) => String(text ?? '').replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));

/** Files to attach (uploaded images) and the attachment:// links the embed uses for them. */
export function welcomeFiles(w) {
    const files = [];
    let image = null;
    let thumbnail = null;
    if (w.imageFile) {
        const name = `tw-image.${w.imageFile.ext}`;
        files.push(new AttachmentBuilder(Buffer.from(w.imageFile.b64, 'base64'), { name }));
        image = `attachment://${name}`;
    }
    if (w.thumbnailFile) {
        const name = `tw-thumb.${w.thumbnailFile.ext}`;
        files.push(new AttachmentBuilder(Buffer.from(w.thumbnailFile.b64, 'base64'), { name }));
        thumbnail = `attachment://${name}`;
    }
    return { files, image, thumbnail };
}

const DEFAULT_TITLE = 'Ticket #{number}';
const DEFAULT_DESCRIPTION = '{user}, thanks for creating a ticket!\n\n**Reason:** {reason}\n**Priority:** {priority}';

/** Builds the custom welcome embed. `fields` are the Status / Claimed By / Created fields. */
export function buildWelcomeEmbed(w, vars, fields, fallbackColor) {
    const color = w.color && /^#?[0-9a-f]{6}$/i.test(w.color) ? parseInt(w.color.replace('#', ''), 16) : fallbackColor;
    const embed = new RichEmbed()
        .setTitle(fillWelcome(w.title || DEFAULT_TITLE, vars).slice(0, 256))
        .setDescription(fillWelcome(w.description || DEFAULT_DESCRIPTION, vars).slice(0, 4096))
        .setColor(color)
        .addFields(fields);
    if (w.footer) embed.setFooter(fillWelcome(w.footer, vars).slice(0, 2048));
    const made = welcomeFiles(w);
    const thumb = made.thumbnail || (w.thumbnail && isValidUrl(w.thumbnail) ? w.thumbnail : null);
    const img = made.image || (w.image && isValidUrl(w.image) ? w.image : null);
    if (thumb) embed.setThumbnail(thumb);
    if (img) embed.setImage(img);
    return { embed, files: made.files };
}

// ---------------------------------------------------------------------------
// saving
// ---------------------------------------------------------------------------

async function mutate(client, guildId, key, fn) {
    const config = (await getGuildConfig(client, guildId)) || {};
    config.ticketWelcome = config.ticketWelcome ?? {};
    const base = blankWelcome();
    const rec = config.ticketWelcome[key] ?? structuredClone(config.ticketWelcome.default ?? {});
    const next = { ...base, ...rec, interview: { ...base.interview, ...(rec.interview ?? {}) } };
    fn(next);
    config.ticketWelcome[key] = next;
    await setGuildConfig(client, guildId, config);
    return config;
}

// ---------------------------------------------------------------------------
// editor view
// ---------------------------------------------------------------------------

function typeList(config) {
    const design = getPanelDesign(config);
    return [{ id: 'default', label: 'Default (every type without its own settings)' }, ...design.options.slice(0, 24).map((o) => ({ id: o.id, label: o.label }))];
}

async function render(session) {
    const config = (await getGuildConfig(session.client, session.guildId)) || {};
    const types = typeList(config);
    if (!types.some((t) => t.id === session.key)) session.key = 'default';
    const w = getWelcomeSettings({ ticketWelcome: { [session.key]: config.ticketWelcome?.[session.key] ?? config.ticketWelcome?.default } }, session.key);
    const own = !!config.ticketWelcome?.[session.key];
    const current = types.find((t) => t.id === session.key);
    session.w = w;
    const id = (a) => `${PREFIX}:${session.sid}:${a}`;
    const qs = w.interview.questions;

    const typeSelect = new StringSelectMenuBuilder().setCustomId(id('type')).setPlaceholder('Choose a ticket type to edit…')
        .addOptions(types.map((t) => new StringSelectMenuOptionBuilder().setLabel(trunc(t.label, 100)).setValue(t.id).setDefault(t.id === session.key)));

    const btn = (a, label, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(id(a)).setLabel(label).setStyle(style);
    const on = (v) => (v ? ButtonStyle.Success : ButtonStyle.Secondary);
    const rows = [
        new ActionRowBuilder().addComponents(typeSelect),
        new ActionRowBuilder().addComponents(
            btn('text', 'Edit Text', ButtonStyle.Primary),
            btn('images', 'Images', ButtonStyle.Primary),
            btn('pinguser', `Ping member: ${w.pingUser ? 'ON' : 'OFF'}`, on(w.pingUser)),
            btn('pingstaff', `Ping staff: ${w.pingStaff ? 'ON' : 'OFF'}`, on(w.pingStaff)),
            btn('preview', 'Preview'),
        ),
        new ActionRowBuilder().addComponents(
            btn('interview', `Questions in ticket: ${w.interview.enabled ? 'ON' : 'OFF'}`, on(w.interview.enabled)),
            btn('questions', 'Edit Questions', ButtonStyle.Primary),
            btn('isettings', 'Question Settings'),
            btn('reset', 'Reset This Type', ButtonStyle.Danger),
            btn('close', 'Close', ButtonStyle.Secondary),
        ),
    ];
    if (qs.length) {
        rows.push(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder().setCustomId(id('qon')).setPlaceholder('Which questions are turned on?')
                .setMinValues(0).setMaxValues(qs.length)
                .addOptions(qs.map((q, n) => new StringSelectMenuOptionBuilder().setLabel(trunc(`${n + 1}. ${q.text}`, 100)).setValue(q.id).setDefault(q.enabled !== false))),
        ));
    }

    const yes = (v) => (v ? 'yes' : 'no');
    const lines = [
        `**Editing** › ${current?.label ?? 'Default'}${own ? '' : ' *(uses the default settings until you change something)*'}`,
        `**Title** › ${w.title ? `\`${trunc(w.title, 50)}\`` : '`Ticket #{number}`'}`,
        `**Description** › ${w.description ? `${w.description.length} characters` : '`Standard thank-you message`'}`,
        `**Color** › ${w.color ? `\`${w.color}\`` : '`Priority color`'} · **Footer** › ${w.footer ? `\`${trunc(w.footer, 30)}\`` : '`None`'}`,
        `**Images** › small ${w.thumbnail || w.thumbnailFile ? 'set' : 'none'}, large ${w.image || w.imageFile ? 'set' : 'none'}`,
        `**Pings** › member ${yes(w.pingUser)}, staff ${yes(w.pingStaff)}`,
        '',
        `**Questions in the ticket** › ${w.interview.enabled ? 'ON' : 'OFF'} · title ${w.interview.title ? `\`${trunc(w.interview.title, 30)}\`` : '`📝 Ticket Questions`'} · wait ${w.interview.timeoutMin} min per answer · ping member ${yes(w.interview.pingUser)} · ping staff at the end ${yes(w.interview.pingStaff)}`,
        qs.length ? qs.map((q, n) => `${q.enabled !== false ? '✅' : '⛔'} ${n + 1}. ${trunc(q.text, 80)}`).join('\n') : '*No questions yet. Press **Edit Questions** to add some.*',
        '',
        '-# Placeholders: {user} {username} {number} {reason} {priority} {server}. Everything saves as soon as you change it.',
    ];
    const panel = new RichEmbed().setColor(infoColor()).setTitle('Ticket Welcome and Questions').setDescription(trunc(lines.join('\n'), 4000));
    return { embeds: [panel], components: rows, content: '', allowedMentions: { parse: [] } };
}

const MODALS = {
    text: (w) => new ModalBuilder().setTitle('Ticket welcome text').addLabelComponents(
        textLabel('title', 'Title (blank = Ticket #{number})', { value: w.title, max: 256, placeholder: 'Ticket #{number}' }),
        textLabel('description', 'Description (blank = standard)', { value: w.description, max: 2000, style: TextInputStyle.Paragraph, description: 'Placeholders: {user} {reason} {priority} {number}' }),
        textLabel('color', 'Color (hex, blank = priority color)', { value: w.color, max: 7, placeholder: '#f1c40f' }),
        textLabel('footer', 'Footer (blank = none)', { value: w.footer, max: 2048 }),
    ),
    images: (w) => new ModalBuilder().setTitle('Ticket welcome images').addLabelComponents(
        textLabel('thumbnail', 'Small image link (top right)', { value: w.thumbnailFile ? KEEP_MARK : w.thumbnail, max: 1000, description: 'Blank = remove' }),
        fileLabel('thumbnail_file', 'Or upload the small image'),
        textLabel('image', 'Large image / banner link', { value: w.imageFile ? KEEP_MARK : w.image, max: 1000, description: 'Blank = remove' }),
        fileLabel('image_file', 'Or upload the large image'),
    ),
    questions: (w) => new ModalBuilder().setTitle('Ticket questions').addLabelComponents(
        textLabel('questions', 'One question per line (max 10)', {
            value: w.interview.questions.map((q) => q.text).join('\n'), max: 3000, style: TextInputStyle.Paragraph,
            placeholder: '🎮 What is your Roblox username?\n💬 Why do you want to join?',
            description: 'Start a line with an emoji to show it next to the question',
        }),
    ),
    isettings: (w) => new ModalBuilder().setTitle('Question settings').addLabelComponents(
        textLabel('qtitle', 'Title of the answers embed', { value: w.interview.title, max: 100, placeholder: '📝 Ticket Questions', description: 'Blank = 📝 Ticket Questions. Emojis work' }),
        textLabel('timeout', 'Minutes to wait for each answer (1-60)', { value: String(w.interview.timeoutMin), max: 2, required: true }),
        new LabelBuilder().setLabel('Ping the member for each question?').setRadioGroupComponent(
            new RadioGroupBuilder().setCustomId('pinguser').setRequired(false).addOptions([
                { label: 'Yes', value: 'yes', default: w.interview.pingUser !== false },
                { label: 'No', value: 'no', default: w.interview.pingUser === false },
            ]),
        ),
        new LabelBuilder().setLabel('Ping staff when all answers are in?').setRadioGroupComponent(
            new RadioGroupBuilder().setCustomId('pingstaff').setRequired(false).addOptions([
                { label: 'Yes', value: 'yes', default: w.interview.pingStaff !== false },
                { label: 'No', value: 'no', default: w.interview.pingStaff === false },
            ]),
        ),
    ),
};

async function ask(session, i, kind) {
    const w = session.w ?? blankWelcome();
    const modalId = `${PREFIX}:${session.sid}:modal:${kind}:${Date.now()}`;
    await i.showModal(MODALS[kind](w).setCustomId(modalId));
    return i.awaitModalSubmit({ time: MODAL_MS, filter: (x) => x.customId === modalId && x.user.id === session.userId }).catch(() => null);
}

async function handle(session, i, action) {
    const { client, guildId } = session;
    // Say "got it" right away (Discord only waits 3 seconds), then redraw the editor when the saving is done.
    const refresh = async (target) => {
        await target.deferUpdate().catch(() => {});
        return session.root.editReply(await render(session));
    };

    switch (action) {
        case 'type':
            session.key = i.values[0];
            return refresh(i);

        case 'pinguser':
        case 'pingstaff': {
            const field = action === 'pinguser' ? 'pingUser' : 'pingStaff';
            await mutate(client, guildId, session.key, (r) => { r[field] = !r[field]; });
            return refresh(i);
        }

        case 'interview':
            await mutate(client, guildId, session.key, (r) => { r.interview.enabled = !r.interview.enabled; });
            return refresh(i);

        case 'text': {
            const m = await ask(session, i, 'text');
            if (!m) return;
            const color = readText(m, 'color');
            await mutate(client, guildId, session.key, (r) => {
                r.title = readText(m, 'title') || null;
                r.description = readText(m, 'description') || null;
                r.footer = readText(m, 'footer') || null;
                if (/^#?[0-9a-f]{6}$/i.test(color)) r.color = `#${color.replace('#', '').toUpperCase()}`;
                else if (!color) r.color = null;
            });
            return refresh(m);
        }

        case 'images': {
            const m = await ask(session, i, 'images');
            if (!m) return;
            const bad = [];
            const picks = [];
            for (const [name, urlKey, fileKey, urlField, fileField] of [
                ['small image', 'thumbnail', 'thumbnailFile', 'thumbnail', 'thumbnail_file'],
                ['large image', 'image', 'imageFile', 'image', 'image_file'],
            ]) {
                const text = readText(m, urlField);
                const file = readFile(m, fileField);
                if (file) {
                    try { picks.push([urlKey, fileKey, null, await downloadUpload(file)]); } catch (error) { bad.push(`${name}: ${error.message}`); }
                } else if (text === KEEP_MARK) {
                    // keep
                } else if (text) {
                    if (isValidUrl(text)) picks.push([urlKey, fileKey, text, null]); else bad.push(`${name}: not a valid https:// link`);
                } else picks.push([urlKey, fileKey, null, null]);
            }
            await mutate(client, guildId, session.key, (r) => { for (const [u, f, url, file] of picks) { r[u] = url; r[f] = file; } });
            if (bad.length) await m.followUp({ content: `⚠️ ${bad.join('; ')} (kept the previous one)`, flags: MessageFlags.Ephemeral }).catch(() => {});
            return refresh(m);
        }

        case 'questions': {
            const m = await ask(session, i, 'questions');
            if (!m) return;
            const lines = readText(m, 'questions').split('\n').map((l) => l.trim().replace(/^(?:[-*•]\s+|#+\s+)/, '')).filter((l) => l && !/^-#/.test(l)).slice(0, MAX_QUESTIONS).map((l) => l.slice(0, 300));
            await mutate(client, guildId, session.key, (r) => {
                const old = r.interview.questions;
                r.interview.questions = lines.map((text, n) => {
                    const same = old.find((q) => q.text.toLowerCase() === text.toLowerCase()) ?? old[n];
                    return { id: same?.id ?? newId(), text, enabled: same && same.text.toLowerCase() === text.toLowerCase() ? same.enabled !== false : true };
                });
                if (!r.interview.questions.length) r.interview.enabled = false;
            });
            return refresh(m);
        }

        case 'qon': {
            await mutate(client, guildId, session.key, (r) => {
                const chosen = new Set(i.values);
                r.interview.questions = r.interview.questions.map((q) => ({ ...q, enabled: chosen.has(q.id) }));
            });
            return refresh(i);
        }

        case 'isettings': {
            const m = await ask(session, i, 'isettings');
            if (!m) return;
            const minutes = Number.parseInt(readText(m, 'timeout'), 10);
            const qtitle = readText(m, 'qtitle');
            await mutate(client, guildId, session.key, (r) => {
                r.interview.title = qtitle || null;
                if (Number.isInteger(minutes) && minutes >= 1 && minutes <= 60) r.interview.timeoutMin = minutes;
                const u = readRadio(m, 'pinguser'); if (u) r.interview.pingUser = u === 'yes';
                const s = readRadio(m, 'pingstaff'); if (s) r.interview.pingStaff = s === 'yes';
            });
            return refresh(m);
        }

        case 'reset': {
            const config = (await getGuildConfig(client, guildId)) || {};
            if (config.ticketWelcome) delete config.ticketWelcome[session.key];
            await setGuildConfig(client, guildId, config);
            return refresh(i);
        }

        case 'preview': {
            const config = (await getGuildConfig(client, guildId)) || {};
            const w = getWelcomeSettings(config, session.key);
            const vars = { user: i.user.toString(), username: i.user.username, number: '015', reason: 'Example reason', type: 'Example', priority: 'None', server: i.guild.name };
            const fields = [
                { name: 'Status', value: '🟢 Open', inline: true },
                { name: 'Claimed By', value: 'Not claimed', inline: true },
                { name: 'Created', value: '<t:' + Math.floor(Date.now() / 1000) + ':R>', inline: true },
            ];
            const { embed, files } = buildWelcomeEmbed(w, vars, fields, 0x95a5a6);
            const embeds = [embed];
            const qs = w.interview.enabled ? w.interview.questions.filter((q) => q.enabled !== false) : [];
            if (qs.length) {
                embeds.push(new RichEmbed().setColor(0xf1c40f).setTitle('📝 Ticket Questions').setDescription('Please answer the questions below. Your answers show up here.')
                    .addFields(qs.map((q, n) => ({ name: trunc(`${n + 1}. ${q.text}`, 256), value: n === 0 ? '*Waiting for an answer…*' : '*Not asked yet*', inline: false }))));
            }
            return i.reply({ content: '-# Preview of what a new ticket shows', embeds, files, flags: MessageFlags.Ephemeral });
        }

        case 'close':
            session.collector?.stop('closed');
            return i.update({ content: 'Closed. Everything was already saved.', embeds: [], components: [] });

        default:
            return i.deferUpdate();
    }
}

/** Opens the editor. The interaction must already be deferred (ephemeral). */
export async function openTicketWelcomeEditor(interaction, client) {
    const session = { sid: interaction.id, userId: interaction.user.id, guildId: interaction.guildId, client, key: 'default', lastInteraction: interaction, root: interaction };
    await interaction.editReply(await render(session));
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
            await handle(session, i, action);
        } catch (error) {
            if (IGNORABLE_CODES.has(error?.code)) return;
            logger.error(`[TicketWelcome] "${action}" failed:`, error);
            const content = '❌ That action failed. Please try again.';
            try {
                if (i.deferred || i.replied) await i.followUp({ content, flags: MessageFlags.Ephemeral });
                else await i.reply({ content, flags: MessageFlags.Ephemeral });
            } catch { /* ignore */ }
        }
    });
    collector.on('end', async (_c, reason) => {
        if (reason === 'closed') return;
        await interaction.editReply({ content: 'Editor closed after inactivity. Everything was already saved.', embeds: [], components: [] }).catch(() => {});
    });
}
