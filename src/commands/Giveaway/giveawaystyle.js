import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelSelectMenuBuilder,
    ChannelType,
    FileUploadBuilder,
    LabelBuilder,
    MessageFlags,
    ModalBuilder,
    PermissionFlagsBits,
    RadioGroupBuilder,
    RoleSelectMenuBuilder,
    SlashCommandBuilder,
    StringSelectMenuBuilder,
    TextInputBuilder,
    TextInputStyle,
    UserSelectMenuBuilder,
} from 'discord.js';
import { logger } from '../../utils/logger.js';
import { isBotOwner } from '../../config/bot.js';
import { MAX_LUCK, getActiveLuck, parseDuration, refreshGiveawayPanels, removeLuck, setLuck } from '../../utils/giveawayLuck.js';
import { RichEmbed } from '../../utils/richEmbed.js';
import { downloadImage } from '../../utils/imageHost.js';
import { createGiveawayButtons } from '../../services/giveawayService.js';
import {
    ASSET_KEYS,
    DEFAULT_TEMPLATE,
    GOLD,
    MAX_ASSET_BYTES, MAX_VIDEO_BYTES, VIDEO_EXT,
    MAX_FIELDS,
    buildAssetFiles,
    getTemplate,
    isTemplateOwner,
    makeLook,
    renderGiveawayEmbed,
    saveTemplate,
} from '../../utils/giveawayTemplate.js';

const IDLE_MS = 10 * 60_000;
const MODAL_MS = 10 * 60_000;
const MAX_TOTAL_B64 = 24 * 1024 * 1024;

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const hex = (n) => `#${Number(n).toString(16).padStart(6, '0')}`;
const yesNo = (v) => (v ? 'Yes' : 'No');

function textLabel(id, label, { value, max, style = TextInputStyle.Short, required = false, placeholder, description }) {
    const input = new TextInputBuilder().setCustomId(id).setStyle(style).setRequired(required).setMaxLength(max);
    if (value) input.setValue(String(value).slice(0, max));
    if (placeholder) input.setPlaceholder(placeholder.slice(0, 100));
    const l = new LabelBuilder().setLabel(label).setTextInputComponent(input);
    if (description) l.setDescription(description.slice(0, 100));
    return l;
}
const fileLabel = (id, label) => new LabelBuilder().setLabel(label).setFileUploadComponent(new FileUploadBuilder().setCustomId(id).setRequired(false));
const radioLabel = (id, label, options) => new LabelBuilder().setLabel(label).setRadioGroupComponent(new RadioGroupBuilder().setCustomId(id).setRequired(false).addOptions(options));

const readText = (m, id) => { try { return m.fields.getTextInputValue(id)?.trim() ?? ''; } catch { return ''; } };
const readRadio = (m, id) => { try { return m.fields.getRadioGroup(id) ?? null; } catch { return null; } };
const readFile = (m, id) => {
    try {
        const found = m.fields.getUploadedFiles(id);
        return found ? [...found.values()][0] ?? null : null;
    } catch { return null; }
};

/** Looks at the URL box and the upload box of one image and updates the template. Returns a problem text or null. */
async function applyImage(t, key, urlText, file) {
    const source = file?.url ?? (urlText && urlText.toLowerCase() !== 'remove' ? urlText : null);
    if (!source) {
        if (urlText.toLowerCase() === 'remove') delete t.assets[key];
        return null;
    }
    if (file && !/^image\//.test(file.contentType ?? '') && !/\.(png|jpe?g|gif|webp)$/i.test(file.name ?? '')) return `${file.name} is not an image`;
    try {
        const { buffer, ext } = await downloadImage(source);
        if (buffer.length > MAX_ASSET_BYTES) return 'an image is bigger than 5 MB';
        const next = { ...t.assets, [key]: { ext, b64: buffer.toString('base64') } };
        const total = Object.values(next).reduce((n, a) => n + (a?.b64?.length ?? 0), 0);
        if (total > MAX_TOTAL_B64) return 'the images together are too big (24 MB max)';
        t.assets = next;
        return null;
    } catch (error) {
        return `could not use that image (${error.message})`;
    }
}

// ---------------------------------------------------------------------------
// the panel
// ---------------------------------------------------------------------------

function summaryEmbed(t, guild) {
    const assets = ASSET_KEYS.filter((k) => t.assets[k]);
    const roles = t.requiredRoleIds.length ? t.requiredRoleIds.map((id) => `<@&${id}>`).join(' ') : 'Anyone can enter';
    return new RichEmbed()
        .setColor(GOLD)
        .setTitle('Giveaway look')
        .setDescription([
            'This is the default look of every giveaway. People you pick as editors can change it for their own giveaway.',
            'You can use these in text: `{prize}` `{host}` `{winners}` `{entries}` `{ends}` `{requirements}`',
        ].join('\n'))
        .addFields(
            { name: 'Text', value: [`Title: ${clip(t.title || '(none)', 80)}`, `Description: ${clip((t.description || '(none)').replace(/\n/g, ' '), 120)}`, `Author: ${t.authorName || '(none)'}`, `Footer: ${t.footer || '(none)'}`, `Join button: ${t.buttonLabel}`].join('\n') },
            { name: 'Look', value: [`Color: ${hex(t.color)}`, `Images: ${assets.length ? assets.join(', ') : 'none'}`, `Timestamp: ${yesNo(t.showTimestamp)}`, `Extra fields: ${t.fields.length}`].join('\n'), inline: true },
            { name: 'Requirements', value: [`Written lines: ${t.requirementLines.length}`, `Roles: ${roles}`, `In server for: ${t.minDays ? `${t.minDays}+ days` : 'no minimum'}`, `Messages needed: ${t.minMessages || 'none'}`].join('\n'), inline: true },
            { name: 'Winner draw and claim', value: [`Animation: ${t.animationSeconds} seconds`, `Claim button: ${t.claimLabel}`, `Tickets channel: ${t.ticketChannelId ? `<#${t.ticketChannelId}>` : 'not set'}`].join('\n') },
            { name: 'Editors (can change the look in /gcreate)', value: t.editors.users.length || t.editors.roles.length ? [...t.editors.users.map((id) => `<@${id}>`), ...t.editors.roles.map((id) => `<@&${id}>`)].join(' ').slice(0, 1024) : 'Nobody yet. Only you can.' },
        );
}

function mainRows(sid, t, owner = false) {
    const b = (id, label, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(`gws-${sid}-${id}`).setLabel(label).setStyle(style);
    const roles = new RoleSelectMenuBuilder().setCustomId(`gws-${sid}-roles`).setPlaceholder('Roles needed to enter (leave empty = anyone)').setMinValues(0).setMaxValues(5);
    if (t.requiredRoleIds.length) roles.setDefaultRoles(...t.requiredRoleIds);
    const channel = new ChannelSelectMenuBuilder().setCustomId(`gws-${sid}-ticket`).setPlaceholder('Tickets channel for winners').setMinValues(0).setMaxValues(1)
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);
    if (t.ticketChannelId) channel.setDefaultChannels(t.ticketChannelId);
    return [
        new ActionRowBuilder().addComponents(b('text', 'Text'), b('look', 'Colors and images'), b('icons', 'Icons and footer'), b('fields', 'Fields'), b('reqs', 'Requirements')),
        new ActionRowBuilder().addComponents(b('video', 'Video'), b('anim', 'Draw and claim'), b('editors', 'Editors'), ...(owner ? [b('luck', '🍀 Luck')] : []), b('preview', 'Preview', ButtonStyle.Primary)),
        new ActionRowBuilder().addComponents(roles),
        new ActionRowBuilder().addComponents(channel),
    ];
}

function editorsView(sid, t) {
    const users = new UserSelectMenuBuilder().setCustomId(`gws-${sid}-eusers`).setPlaceholder('People who can change the look').setMinValues(0).setMaxValues(10);
    if (t.editors.users.length) users.setDefaultUsers(...t.editors.users);
    const roles = new RoleSelectMenuBuilder().setCustomId(`gws-${sid}-eroles`).setPlaceholder('Roles who can change the look').setMinValues(0).setMaxValues(5);
    if (t.editors.roles.length) roles.setDefaultRoles(...t.editors.roles);
    return {
        embeds: [new RichEmbed().setColor(GOLD).setTitle('Giveaway editors').setDescription([
            'Everyone who can run `/gcreate` makes giveaways with your default look.',
            'The people and roles you pick here can also change the look of their own giveaway (title, description, images, requirements).',
            'You and the server owner can always do this.',
        ].join('\n'))],
        components: [
            new ActionRowBuilder().addComponents(users),
            new ActionRowBuilder().addComponents(roles),
            new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`gws-${sid}-back`).setLabel('Back').setStyle(ButtonStyle.Secondary)),
        ],
    };
}

function luckView(sid, luck, guild) {
    const rows = [
        ...Object.entries(luck.roles).map(([id, e]) => ({ type: 'role', id, e })),
        ...Object.entries(luck.users).map(([id, e]) => ({ type: 'user', id, e })),
    ];
    const line = (r) => `${r.type === 'role' ? `<@&${r.id}>` : `<@${r.id}>`} - **${r.e.percent}%** more luck 🍀 · ${r.e.expiresAt ? `ends <t:${Math.floor(r.e.expiresAt / 1000)}:R>` : 'permanent'}`;
    const users = new UserSelectMenuBuilder().setCustomId(`gws-${sid}-luckusers`).setPlaceholder('Give luck to members...').setMinValues(1).setMaxValues(10);
    const roles = new RoleSelectMenuBuilder().setCustomId(`gws-${sid}-luckroles`).setPlaceholder('Give luck to roles...').setMinValues(1).setMaxValues(10);
    const components = [new ActionRowBuilder().addComponents(roles), new ActionRowBuilder().addComponents(users)];
    if (rows.length) {
        components.push(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder().setCustomId(`gws-${sid}-luckremove`).setPlaceholder('Take luck away...').setMinValues(1).setMaxValues(Math.min(rows.length, 25)).addOptions(
                rows.slice(0, 25).map((r) => ({ label: `${r.type === 'role' ? (guild.roles.cache.get(r.id)?.name ?? `Role ${r.id}`) : (guild.members.cache.get(r.id)?.displayName ?? `Member ${r.id}`)} (${r.e.percent}%)`.slice(0, 100), value: `${r.type}:${r.id}`, description: r.e.expiresAt ? 'Temporary' : 'Permanent' })),
            ),
        ));
    }
    components.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`gws-${sid}-back`).setLabel('Back').setStyle(ButtonStyle.Secondary)));
    return {
        embeds: [new RichEmbed().setColor(GOLD).setTitle('Giveaway luck 🍀').setDescription([
            'Luck makes a member more likely to win. **100% = twice the normal chance.** Luck adds up if someone has several.',
            'Pick roles or members below, then choose how much luck and for how long (empty = permanent).',
            'Running giveaways show everyone who has luck on their panel.',
            '',
            rows.length ? rows.slice(0, 20).map(line).join('\n') : 'Nobody has luck yet.',
        ].join('\n').slice(0, 4000))],
        components,
    };
}

// ---------------------------------------------------------------------------
// modals
// ---------------------------------------------------------------------------

const MODALS = {
    video: (t) => new ModalBuilder().setTitle('Giveaway video').addLabelComponents(
        fileLabel('video_file', 'Upload a video (mp4, mov or webm, 6 MB max)'),
        radioLabel('video_remove', 'Current video', [
            { label: t.assets.video ? 'Keep the current video' : 'No video yet', value: 'keep', default: true },
            { label: 'Remove the video', value: 'remove' },
        ]),
    ),
    text: (t) => new ModalBuilder().setTitle('Giveaway text').addLabelComponents(
        textLabel('title', 'Title', { value: t.title, max: 256, description: 'Use {prize} to show the prize' }),
        textLabel('description', 'Description', { value: t.description, max: 2000, style: TextInputStyle.Paragraph, description: 'Shown while the giveaway is running' }),
        textLabel('author', 'Author line (blank = none)', { value: t.authorName, max: 256 }),
        textLabel('footer', 'Footer text (blank = none)', { value: t.footer, max: 2048 }),
        textLabel('button', 'Join button text', { value: t.buttonLabel, max: 80 }),
    ),
    look: (t) => new ModalBuilder().setTitle('Colors and images').addLabelComponents(
        textLabel('color', 'Color (hex)', { value: hex(t.color), max: 7, placeholder: '#f1c40f' }),
        textLabel('image_url', 'Big image link (type remove to delete)', { max: 1000, placeholder: 'https://...' }),
        fileLabel('image_file', 'Or upload the big image'),
        textLabel('thumb_url', 'Small image link (type remove to delete)', { max: 1000, placeholder: 'https://...' }),
        fileLabel('thumb_file', 'Or upload the small image'),
    ),
    icons: (t) => new ModalBuilder().setTitle('Icons and timestamp').addLabelComponents(
        textLabel('author_icon_url', 'Author icon link (type remove to delete)', { max: 1000 }),
        fileLabel('author_icon_file', 'Or upload the author icon'),
        textLabel('footer_icon_url', 'Footer icon link (type remove to delete)', { max: 1000 }),
        fileLabel('footer_icon_file', 'Or upload the footer icon'),
        radioLabel('timestamp', 'Show the time in the footer?', [
            { label: 'Yes', value: 'yes', default: t.showTimestamp },
            { label: 'No', value: 'no', default: !t.showTimestamp },
        ]),
    ),
    fields: (t) => new ModalBuilder().setTitle('Extra fields').addLabelComponents(
        textLabel('fields', `Up to ${MAX_FIELDS} fields, one per line`, {
            value: t.fields.map((f) => `${f.name} | ${f.value.replace(/\n/g, ' ')} | ${f.inline ? 'yes' : 'no'}`).join('\n'),
            max: 4000, style: TextInputStyle.Paragraph,
            description: 'Name | Value | side by side? (yes/no). Blank = remove all',
            placeholder: 'Prize info | Worth 1000 coins | no',
        }),
    ),
    reqs: (t) => new ModalBuilder().setTitle('Requirements').addLabelComponents(
        textLabel('lines', 'Requirements shown on the giveaway', {
            value: t.requirementLines.join('\n'), max: 1500, style: TextInputStyle.Paragraph,
            description: 'One per line. Blank = none', placeholder: 'Follow the rules\nBe active in chat',
        }),
        textLabel('days', 'Days in the server needed (0 = none)', { value: String(t.minDays || 0), max: 3 }),
        textLabel('messages', 'Messages to send during giveaway (0 = none)', { value: String(t.minMessages || 0), max: 4, description: 'Counted by the bot from when the giveaway starts' }),
    ),
    anim: (t) => new ModalBuilder().setTitle('Winner draw and claim').addLabelComponents(
        textLabel('seconds', 'Animation length in seconds (5 to 600)', { value: String(t.animationSeconds), max: 3 }),
        textLabel('claim_label', 'Claim button text', { value: t.claimLabel, max: 80 }),
        textLabel('claim_message', 'What winners see when they press it', {
            value: t.claimMessage, max: 1000, style: TextInputStyle.Paragraph, description: 'Use {tickets} to show the tickets channel',
        }),
    ),
};

/** Applies a submitted modal to the template. Returns the problems found (as text). */
async function applyModal(kind, m, t) {
    const problems = [];
    if (kind === 'text') {
        t.title = readText(m, 'title') || DEFAULT_TEMPLATE.title;
        t.description = readText(m, 'description') || DEFAULT_TEMPLATE.description;
        t.authorName = readText(m, 'author');
        t.footer = readText(m, 'footer');
        t.buttonLabel = readText(m, 'button') || DEFAULT_TEMPLATE.buttonLabel;
    } else if (kind === 'look') {
        const color = readText(m, 'color');
        if (color) {
            if (/^#?[0-9a-f]{6}$/i.test(color)) t.color = parseInt(color.replace('#', ''), 16);
            else problems.push('the color must be a hex code like #f1c40f');
        }
        for (const [key, url, file] of [['image', 'image_url', 'image_file'], ['thumbnail', 'thumb_url', 'thumb_file']]) {
            const p = await applyImage(t, key, readText(m, url), readFile(m, file));
            if (p) problems.push(`${key}: ${p}`);
        }
    } else if (kind === 'icons') {
        for (const [key, url, file] of [['authorIcon', 'author_icon_url', 'author_icon_file'], ['footerIcon', 'footer_icon_url', 'footer_icon_file']]) {
            const p = await applyImage(t, key, readText(m, url), readFile(m, file));
            if (p) problems.push(`${key}: ${p}`);
        }
        const ts = readRadio(m, 'timestamp');
        if (ts) t.showTimestamp = ts === 'yes';
    } else if (kind === 'fields') {
        const fields = [];
        for (const line of readText(m, 'fields').split('\n').map((l) => l.trim()).filter(Boolean)) {
            const [name, value, inline] = line.split('|').map((p) => p.trim());
            if (!name || !value) { problems.push(`skipped "${clip(line, 40)}" (needs Name | Value)`); continue; }
            fields.push({ name: name.slice(0, 256), value: value.slice(0, 1024), inline: /^(y|yes|true)$/i.test(inline ?? '') });
        }
        if (fields.length > MAX_FIELDS) problems.push(`only the first ${MAX_FIELDS} fields were kept`);
        t.fields = fields.slice(0, MAX_FIELDS);
    } else if (kind === 'reqs') {
        t.requirementLines = readText(m, 'lines').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8).map((l) => l.slice(0, 200));
        const days = Number(readText(m, 'days') || 0);
        if (Number.isInteger(days) && days >= 0 && days <= 365) t.minDays = days;
        else problems.push('days must be a number from 0 to 365');
        const messages = Number(readText(m, 'messages') || 0);
        if (Number.isInteger(messages) && messages >= 0 && messages <= 1000) t.minMessages = messages;
        else problems.push('messages must be a number from 0 to 1000');
    } else if (kind === 'video') {
        const file = readFile(m, 'video_file');
        if (file) {
            if (!/^video\//.test(file.contentType ?? '') && !VIDEO_EXT.test(file.name ?? '')) problems.push(`${file.name} is not a video`);
            else if ((file.size ?? 0) > MAX_VIDEO_BYTES) problems.push('the video is bigger than 6 MB');
            else {
                try {
                    const res = await fetch(file.url, { signal: AbortSignal.timeout(30_000) });
                    const buffer = Buffer.from(await res.arrayBuffer());
                    if (!res.ok) problems.push('could not download the video');
                    else if (buffer.length > MAX_VIDEO_BYTES) problems.push('the video is bigger than 6 MB');
                    else {
                        const ext = (file.name?.split('.').pop() || 'mp4').replace(/[^a-z0-9]/gi, '').slice(0, 4).toLowerCase() || 'mp4';
                        t.assets = { ...t.assets, video: { ext, b64: buffer.toString('base64') } };
                    }
                } catch (error) {
                    problems.push(`could not use that video (${error.message})`);
                }
            }
        } else if (readRadio(m, 'video_remove') === 'remove') {
            delete t.assets.video;
        }
    } else if (kind === 'anim') {
        const seconds = Number(readText(m, 'seconds'));
        if (Number.isFinite(seconds) && seconds >= 5 && seconds <= 600) t.animationSeconds = Math.round(seconds);
        else problems.push('the animation length must be 5 to 600 seconds');
        t.claimLabel = readText(m, 'claim_label') || DEFAULT_TEMPLATE.claimLabel;
        t.claimMessage = readText(m, 'claim_message') || DEFAULT_TEMPLATE.claimMessage;
    }
    return problems;
}

// ---------------------------------------------------------------------------
// command
// ---------------------------------------------------------------------------

export default {
    data: new SlashCommandBuilder()
        .setName('giveawaystyle')
        .setDescription('Owner: design the default giveaway look and pick who can change it')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .setDMPermission(false),
    slashOnly: true,

    async execute(interaction) {
        const guild = interaction.guild;
        if (!isTemplateOwner(guild, interaction.user.id)) {
            return interaction.reply({ content: 'Only the bot owner or the server owner can design the giveaway look.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const client = interaction.client;
        const t = await getTemplate(client, guild.id);
        const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
        let view = 'main';
        const save = () => saveTemplate(client, guild.id, t);
        let luckData = { users: {}, roles: {} };
        const panel = () => (view === 'luck' ? luckView(sid, luckData, guild) : view === 'editors' ? editorsView(sid, t) : { embeds: [summaryEmbed(t, guild)], components: mainRows(sid, t, isBotOwner(interaction.user.id)) });

        const message = await interaction.editReply(panel());
        const collector = message.createMessageComponentCollector({
            filter: (i) => i.user.id === interaction.user.id && i.customId.startsWith(`gws-${sid}-`),
            idle: IDLE_MS,
        });

        const openModal = async (i, kind) => {
            const modalId = `gws-${sid}-modal-${kind}-${Date.now()}`;
            await i.showModal(MODALS[kind](t).setCustomId(modalId));
            const submitted = await i.awaitModalSubmit({ time: MODAL_MS, filter: (m) => m.customId === modalId && m.user.id === interaction.user.id }).catch(() => null);
            if (!submitted) return;
            await submitted.deferUpdate().catch(() => {});
            const problems = await applyModal(kind, submitted, t);
            await save();
            await submitted.editReply(panel()).catch(() => {});
            if (problems.length) await submitted.followUp({ content: `Saved, but: ${problems.join('; ')}.`, flags: MessageFlags.Ephemeral }).catch(() => {});
        };

        const preview = async (i) => {
            const { files, names } = buildAssetFiles(t);
            const look = makeLook(t, {}, names);
            const sample = {
                messageId: 'preview', channelId: '0', guildId: guild.id, prize: 'Example Prize', hostId: interaction.user.id,
                endsAt: Date.now() + 3_600_000, winnerCount: 1, participants: Array.from({ length: 12 }, (_, n) => String(n)),
                look, requirements: { roleIds: t.requiredRoleIds, minDays: t.minDays }, winnerIds: [interaction.user.id], claims: {},
            };
            const off = (row) => { row.components.forEach((c) => c.setDisabled(true)); return row; };
            await i.reply({
                content: 'Preview: a running giveaway, then the finished one with the Claim button.',
                embeds: [renderGiveawayEmbed(sample, 'active'), renderGiveawayEmbed(sample, 'ended', [interaction.user.id])],
                components: [off(createGiveawayButtons(false, sample)), off(createGiveawayButtons(true, sample))],
                files,
                flags: MessageFlags.Ephemeral,
            });
        };

        collector.on('collect', async (i) => {
            try {
                const action = i.customId.slice(`gws-${sid}-`.length);
                if (i.isButton()) {
                    if (action === 'back') { view = 'main'; return await i.update(panel()); }
                    if (action === 'editors') { view = 'editors'; return await i.update(panel()); }
                    if (action === 'luck' && isBotOwner(i.user.id)) { luckData = await getActiveLuck(client, guild.id); view = 'luck'; return await i.update(panel()); }
                    if (action === 'preview') return await preview(i);
                    if (MODALS[action]) return await openModal(i, action);
                    return;
                }
                if (action.startsWith('luck') && !isBotOwner(i.user.id)) return;
                if (action === 'luckroles' || action === 'luckusers') {
                    const type = action === 'luckroles' ? 'role' : 'user';
                    const ids = [...i.values];
                    const modalId = `gws-${sid}-modal-luck-${Date.now()}`;
                    await i.showModal(new ModalBuilder().setCustomId(modalId).setTitle('How much luck?').addLabelComponents(
                        textLabel('percent', `Extra luck in % (1 to ${MAX_LUCK})`, { max: 4, required: true, placeholder: '25', description: '100 = twice as likely to win' }),
                        textLabel('duration', 'How long? Empty = permanent', { max: 20, placeholder: '30m, 12h, 3d or 1w' }),
                    ));
                    const m = await i.awaitModalSubmit({ time: MODAL_MS, filter: (x) => x.customId === modalId && x.user.id === interaction.user.id }).catch(() => null);
                    if (!m) return;
                    await m.deferUpdate().catch(() => {});
                    const percent = Number(readText(m, 'percent').replace('%', ''));
                    const durText = readText(m, 'duration');
                    const ms = durText ? parseDuration(durText) : null;
                    if (!Number.isInteger(percent) || percent < 1 || percent > MAX_LUCK || (durText && !ms)) {
                        return await m.followUp({ content: `❌ Luck must be a whole number from 1 to ${MAX_LUCK}, and the time something like 30m, 12h, 3d or 1w.`, flags: MessageFlags.Ephemeral });
                    }
                    for (const id of ids) await setLuck(client, guild.id, { type, id, percent, expiresAt: ms ? Date.now() + ms : null });
                    luckData = await getActiveLuck(client, guild.id);
                    await m.editReply(panel()).catch(() => {});
                    return void refreshGiveawayPanels(client, guild);
                }
                if (action === 'luckremove') {
                    for (const v of i.values) { const [type, id] = v.split(':'); await removeLuck(client, guild.id, { type, id }); }
                    luckData = await getActiveLuck(client, guild.id);
                    await i.update(panel());
                    return void refreshGiveawayPanels(client, guild);
                }
                if (action === 'roles') t.requiredRoleIds = [...i.values];
                else if (action === 'ticket') t.ticketChannelId = i.values[0] ?? null;
                else if (action === 'eusers') t.editors.users = [...i.values];
                else if (action === 'eroles') t.editors.roles = [...i.values];
                else return;
                await save();
                await i.update(panel());
            } catch (error) {
                if (error?.code === 10062 || error?.code === 40060) return;
                logger.error('[GiveawayStyle] failed:', error);
            }
        });
        collector.on('end', () => { interaction.editReply({ components: [] }).catch(() => {}); });
    },
};
