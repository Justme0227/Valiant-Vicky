// "?word @user" role shortcuts (e.g. ?low vanguard @user), set up with the ?rolepanel panel.
import { fileURLToPath } from 'node:url';
import {
    ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MessageFlags, ModalBuilder,
    PermissionFlagsBits, RoleSelectMenuBuilder, SectionBuilder, SeparatorBuilder, SeparatorSpacingSize,
    StringSelectMenuBuilder, TextDisplayBuilder, TextInputBuilder, TextInputStyle, ThumbnailBuilder,
} from 'discord.js';
import { isBotOwner } from '../config/bot.js';
import { canManageRole } from './roleGroups.js';
import { logger } from './logger.js';

const GOLD = 0xf1c40f;
const PREFIX = '?';
const ICON_PATH = fileURLToPath(new URL('../assets/role-icon.png', import.meta.url));
const MAX_WORDS = 25;
const DELETE_AFTER = 15_000;
const PANEL_WORDS = ['rolepanel', 'rolewords'];
const DANGEROUS = [PermissionFlagsBits.Administrator, PermissionFlagsBits.ManageGuild, PermissionFlagsBits.ManageRoles,
    PermissionFlagsBits.ManageChannels, PermissionFlagsBits.BanMembers, PermissionFlagsBits.KickMembers];

const key = (g) => `rolewords:${g}`;
export async function getRoleWords(client, guildId) {
    const raw = (await client.db.get(key(guildId))) ?? {};
    return { words: Array.isArray(raw.words) ? raw.words : [], helpers: Array.isArray(raw.helpers) ? raw.helpers : [] };
}
const save = (client, guildId, data) => client.db.set(key(guildId), data);

export const cleanWord = (w) => String(w).toLowerCase().replace(/^\?+/, '').trim().replace(/\s+/g, ' ');

const text = (c) => new TextDisplayBuilder().setContent(c);
const sep = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
const isAdmin = (member) => isBotOwner(member.id) || member.permissions.has(PermissionFlagsBits.Administrator);

/** Gold container with the custom icon, deleted after 15 seconds. */
async function flash(message, title, body) {
    const container = new ContainerBuilder().setAccentColor(GOLD)
        .addSectionComponents(new SectionBuilder()
            .addTextDisplayComponents(text(`## ${title}\n${body}`))
            .setThumbnailAccessory(new ThumbnailBuilder().setURL('attachment://role-icon.png')))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text(`-# This message disappears in ${DELETE_AFTER / 1000} seconds`));
    const sent = await message.reply({
        components: [container], files: [new AttachmentBuilder(ICON_PATH, { name: 'role-icon.png' })],
        flags: MessageFlags.IsComponentsV2, allowedMentions: { repliedUser: false, parse: [] },
    }).catch((e) => { logger.warn(`[RoleWords] could not reply: ${e.message}`); return null; });
    if (sent) setTimeout(() => sent.delete().catch(() => {}), DELETE_AFTER).unref?.();
}

/** Returns true when the message was a role word or the panel command. */
export async function handleRoleWords(message, client, reserved = []) {
    try {
        if (!message.content.startsWith(PREFIX)) return false;
        const body = message.content.slice(PREFIX.length).trim().replace(/\s+/g, ' ');
        const lower = body.toLowerCase();
        if (PANEL_WORDS.includes(lower)) {
            if (!isAdmin(message.member)) await flash(message, '🔒 Admins only', 'Only administrators can open the role panel.');
            else await openPanel(message, client, reserved);
            return true;
        }
        const { words, helpers } = await getRoleWords(client, message.guild.id);
        // Longest match first, so "low vanguard" wins over "low"
        const entry = [...words].sort((a, b) => b.word.length - a.word.length).find((w) => lower === w.word || lower.startsWith(`${w.word} `));
        if (!entry) return false;

        const member = message.member;
        const allowed = isAdmin(member) || member.permissions.has(PermissionFlagsBits.ManageRoles) || helpers.some((r) => member.roles.cache.has(r));
        if (!allowed) { await flash(message, '🔒 Not allowed', 'You can\'t give out roles.'); return true; }

        const id = body.slice(entry.word.length).match(/\d{17,20}/)?.[0];
        const target = id ? await message.guild.members.fetch(id).catch(() => null) : null;
        if (!target) { await flash(message, '❓ Who?', `Use it like this: \`?${entry.word} @user\``); return true; }

        const role = message.guild.roles.cache.get(entry.roleId) ?? (await message.guild.roles.fetch(entry.roleId).catch(() => null));
        if (!role) { await flash(message, '⚠️ Role missing', 'That role was deleted. Fix it in `?rolepanel`.'); return true; }
        if (!isAdmin(member) && DANGEROUS.some((p) => role.permissions.has(p))) {
            await flash(message, '🔒 Admins only', `<@&${role.id}> has staff powers, so only admins can give it.`); return true;
        }
        if (!canManageRole(message.guild, role)) {
            await flash(message, '⚠️ I can\'t give that role', `Move my role above <@&${role.id}> and give me **Manage Roles**.`); return true;
        }
        if (target.roles.cache.has(role.id)) { await flash(message, 'ℹ️ Already has it', `${target} already has <@&${role.id}>.`); return true; }
        await target.roles.add(role, `?${entry.word} by ${message.author.tag}`);
        await flash(message, '✨ Role added', `${target} was given <@&${role.id}>\n-# by ${message.author}`);
        return true;
    } catch (error) {
        logger.error('[RoleWords] failed:', error);
        return false;
    }
}

function render(sid, data, state) {
    const id = (a) => `rw-${sid}-${a}`;
    const list = data.words.length ? data.words.map((w) => `\`?${w.word} @user\` → <@&${w.roleId}>`).join('\n') : '*No words yet. Press **Add Word**.*';
    const current = data.words.find((w) => w.word === state.selected);
    const c = new ContainerBuilder().setAccentColor(GOLD)
        .addTextDisplayComponents(text('## 👑 Role Words\n-# Type the word with `?` and mention someone to give them the role.'))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text(list.slice(0, 3000)))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text(`**Who can use the words:** admins, members with Manage Roles${data.helpers.length ? `, ${data.helpers.map((r) => `<@&${r}>`).join(' ')}` : ''}${state.note ? `\n-# ${state.note}` : ''}`));
    const button = (a, label, style = ButtonStyle.Secondary) => new ButtonBuilder().setCustomId(id(a)).setLabel(label).setStyle(style);
    if (data.words.length) {
        c.addActionRowComponents(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(id('pick')).setPlaceholder('Pick a word to edit')
            .addOptions(data.words.map((w) => ({ label: `?${w.word}`.slice(0, 100), value: w.word, default: w.word === state.selected })))));
    }
    if (state.pending || current) {
        const select = new RoleSelectMenuBuilder().setCustomId(id('role')).setMinValues(1).setMaxValues(1)
            .setPlaceholder(state.pending ? `Choose the role for ?${state.pending}`.slice(0, 150) : `Change the role of ?${current.word}`.slice(0, 150));
        if (!state.pending) select.setDefaultRoles(current.roleId);
        c.addActionRowComponents(new ActionRowBuilder().addComponents(select));
    }
    const helpers = new RoleSelectMenuBuilder().setCustomId(id('helpers')).setPlaceholder('Extra roles allowed to use the words').setMinValues(0).setMaxValues(10);
    if (data.helpers.length) helpers.setDefaultRoles(...data.helpers);
    c.addActionRowComponents(new ActionRowBuilder().addComponents(helpers));
    const buttons = [button('add', 'Add Word', ButtonStyle.Success)];
    if (current) buttons.push(button('rename', 'Edit Word'), button('delete', 'Delete Word', ButtonStyle.Danger));
    buttons.push(button('close', 'Close'));
    c.addActionRowComponents(new ActionRowBuilder().addComponents(buttons));
    return { components: [c], flags: MessageFlags.IsComponentsV2, allowedMentions: { repliedUser: false, parse: [] } };
}

async function openPanel(message, client, reserved) {
    const guildId = message.guild.id;
    const sid = message.id.slice(-8);
    const state = { selected: null, pending: null, note: '' };
    let data = await getRoleWords(client, guildId);
    const panel = await message.reply(render(sid, data, state));
    const collector = panel.createMessageComponentCollector({ idle: 5 * 60_000 });

    const problem = (word, own = null) => {
        if (!word || word.length > 40) return 'Words need 1 to 40 characters.';
        if (/[<>@`#]/.test(word)) return 'Don\'t use mentions or symbols like @ # < > in the word.';
        if (reserved.includes(word) || PANEL_WORDS.includes(word)) return `\`?${word}\` is already a bot command. Pick another word.`;
        if (word !== own && data.words.some((w) => w.word === word)) return 'You already have that word.';
        return null;
    };
    const askWord = async (i, title, value) => {
        const modalId = `rw-${sid}-m-${i.id.slice(-6)}`;
        const input = new TextInputBuilder().setCustomId('word').setLabel('Word typed after ?').setPlaceholder('low vanguard')
            .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(40);
        if (value) input.setValue(value);
        await i.showModal(new ModalBuilder().setCustomId(modalId).setTitle(title).addComponents(new ActionRowBuilder().addComponents(input)));
        return i.awaitModalSubmit({ time: 3 * 60_000, filter: (x) => x.customId === modalId }).catch(() => null);
    };

    collector.on('collect', async (i) => {
        try {
            if (i.user.id !== message.author.id) return void (await i.reply({ content: 'Only the person who opened this panel can use it.', flags: MessageFlags.Ephemeral }));
            const action = i.customId.split('-')[2];
            data = await getRoleWords(client, guildId);
            state.note = '';
            if (action === 'close') { collector.stop('closed'); await i.deferUpdate(); return void (await panel.delete().catch(() => {})); }
            if (action === 'add' || action === 'rename') {
                if (action === 'add' && data.words.length >= MAX_WORDS) { state.note = `You can have up to ${MAX_WORDS} words.`; return void (await i.update(render(sid, data, state))); }
                const old = action === 'rename' ? state.selected : null;
                const sub = await askWord(i, action === 'add' ? 'Add a role word' : 'Edit the word', old);
                if (!sub) return;
                const word = cleanWord(sub.fields.getTextInputValue('word'));
                data = await getRoleWords(client, guildId);
                const err = problem(word, old);
                if (err) state.note = err;
                else if (old) {
                    const e = data.words.find((w) => w.word === old);
                    if (e) e.word = word;
                    await save(client, guildId, data); state.selected = word; state.note = 'Saved.';
                } else { state.pending = word; state.selected = null; state.note = `Now choose the role for \`?${word}\` below.`; }
                await sub.deferUpdate();
                return void (await panel.edit(render(sid, data, state)));
            }
            if (action === 'pick') { state.selected = i.values[0]; state.pending = null; }
            else if (action === 'helpers') { data.helpers = [...i.values]; await save(client, guildId, data); state.note = 'Saved.'; }
            else if (action === 'delete') { data.words = data.words.filter((w) => w.word !== state.selected); await save(client, guildId, data); state.selected = null; state.note = 'Deleted.'; }
            else if (action === 'role') {
                const role = message.guild.roles.cache.get(i.values[0]);
                if (!canManageRole(message.guild, role)) state.note = 'I can\'t give that role. My role has to be above it.';
                else {
                    const word = state.pending ?? state.selected;
                    const existing = data.words.find((w) => w.word === word);
                    if (existing) existing.roleId = role.id; else data.words.push({ word, roleId: role.id });
                    await save(client, guildId, data);
                    state.selected = word; state.pending = null; state.note = 'Saved.';
                }
            }
            await i.update(render(sid, data, state));
        } catch (error) {
            logger.error('[RoleWords] panel error:', error);
        }
    });
    collector.on('end', (_c, reason) => { if (reason !== 'closed') panel.delete().catch(() => {}); });
}
