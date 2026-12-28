// "?ping" – members with one role may ping another role, only in a chosen channel. Set up with ?pingpanel.
import {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelSelectMenuBuilder, ChannelType, ContainerBuilder, MessageFlags,
    PermissionFlagsBits, RoleSelectMenuBuilder, SeparatorBuilder, SeparatorSpacingSize, StringSelectMenuBuilder, TextDisplayBuilder,
} from 'discord.js';
import { isBotOwner } from '../config/bot.js';
import { logger } from './logger.js';

const GOLD = 0xf1c40f;
const COOLDOWN = 60_000;
const MAX_RULES = 25;
const cooldowns = new Map();

const key = (g) => `pingrules:${g}`;
export async function getPingRules(client, guildId) {
    const raw = await client.db.get(key(guildId));
    return Array.isArray(raw?.rules) ? raw.rules : [];
}
const save = (client, guildId, rules) => client.db.set(key(guildId), { rules });

const text = (c) => new TextDisplayBuilder().setContent(c);
const sep = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
const isAdmin = (member) => isBotOwner(member.id) || member.permissions.has(PermissionFlagsBits.Administrator);
const plain = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Gold note that removes itself after 15 seconds. */
async function note(message, body) {
    const sent = await message.reply({
        components: [new ContainerBuilder().setAccentColor(GOLD).addTextDisplayComponents(text(body))],
        flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [], repliedUser: false },
    }).catch(() => null);
    if (sent) setTimeout(() => sent.delete().catch(() => {}), 15_000).unref?.();
}

/** Finds which role was asked for: a mention, or (part of) its name at the start of the text. */
export function findTarget(rest, roles) {
    const mention = rest.match(/^<@&(\d{17,20})>\s*/);
    if (mention) {
        const role = roles.find((r) => r.id === mention[1]);
        return role ? { role, message: rest.slice(mention[0].length) } : null;
    }
    const words = rest.split(/\s+/);
    // Longest name first: "?ping low vanguard help" -> role "Low Vanguard", message "help"
    for (let n = words.length; n > 0; n -= 1) {
        const typed = plain(words.slice(0, n).join(' '));
        if (!typed) continue;
        const exact = roles.filter((r) => plain(r.name) === typed);
        const close = exact.length ? exact : roles.filter((r) => ` ${plain(r.name)} `.includes(` ${typed} `));
        if (close.length === 1) return { role: close[0], message: words.slice(n).join(' ') };
    }
    return null;
}

/** Returns true when the message was ?ping or ?pingpanel. */
export async function handlePingRules(message, client) {
    try {
        const match = message.content.match(/^\?(pingpanel|ping)(?:\s+([\s\S]*))?$/i);
        if (!match) return false;
        const member = message.member;

        if (match[1].toLowerCase() === 'pingpanel') {
            if (!isAdmin(member)) await note(message, '🔒 Only administrators can open the ping panel.');
            else await openPanel(message, client);
            return true;
        }

        const rules = await getPingRules(client, message.guild.id);
        const mine = rules.filter((r) => isAdmin(member) || member.roles.cache.has(r.holderId));
        if (!mine.length) { await note(message, '🔒 You don\'t have a role that can ping with me.'); return true; }
        const here = mine.filter((r) => r.channelId === message.channel.id);
        if (!here.length) {
            const places = [...new Set(mine.map((r) => `<#${r.channelId}>`))].join(', ');
            await note(message, `📍 You can only use \`?ping\` in ${places}.`);
            return true;
        }

        const roles = [...new Set(here.map((r) => r.targetId))].map((id) => message.guild.roles.cache.get(id)).filter(Boolean);
        const rest = (match[2] ?? '').trim();
        const found = !rest && roles.length === 1 ? { role: roles[0], message: '' } : findTarget(rest, roles);
        if (!found) {
            await note(message, `❓ Which role? Use \`?ping <role name> your message\`\nYou can ping here: ${roles.map((r) => `**${r.name}**`).join(', ') || 'none (the roles were deleted)'}`);
            return true;
        }

        const me = message.guild.members.me;
        if (!found.role.mentionable && !message.channel.permissionsFor(me)?.has(PermissionFlagsBits.MentionEveryone)) {
            await note(message, '⚠️ I can\'t ping that role here. Give me **Mention @everyone, @here and All Roles** in this channel.');
            return true;
        }

        const cd = `${member.id}:${found.role.id}`;
        const wait = (cooldowns.get(cd) ?? 0) + COOLDOWN - Date.now();
        if (wait > 0 && !isAdmin(member)) { await note(message, `⏳ Wait ${Math.ceil(wait / 1000)}s before pinging that role again.`); return true; }
        cooldowns.set(cd, Date.now());

        const body = found.message.slice(0, 1500);
        await message.channel.send({
            content: `<@&${found.role.id}>${body ? ` ${body}` : ''}\n-# Pinged by ${member}`,
            allowedMentions: { parse: [], roles: [found.role.id] }, // nothing else in the text can ping
        });
        await message.delete().catch(() => {});
        return true;
    } catch (error) {
        logger.error('[Ping] failed:', error);
        return false;
    }
}

function render(sid, rules, state) {
    const id = (a) => `pg-${sid}-${a}`;
    const list = rules.length ? rules.map((r, i) => `**${i + 1}.** <@&${r.holderId}> can ping <@&${r.targetId}> in <#${r.channelId}>`).join('\n') : '*No rules yet.*';
    const c = new ContainerBuilder().setAccentColor(GOLD)
        .addTextDisplayComponents(text('## 📣 Ping Permissions\n-# Members type `?ping <role name> message` in the allowed channel.'))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text(list.slice(0, 3000)))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text(`**New rule:** choose all three, then press **Add Rule**${state.note ? `\n-# ${state.note}` : ''}`));
    const roleMenu = (a, placeholder, value) => {
        const s = new RoleSelectMenuBuilder().setCustomId(id(a)).setPlaceholder(placeholder).setMinValues(1).setMaxValues(1);
        if (value) s.setDefaultRoles(value);
        return new ActionRowBuilder().addComponents(s);
    };
    const channel = new ChannelSelectMenuBuilder().setCustomId(id('channel')).setPlaceholder('3. In which channel?')
        .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setMinValues(1).setMaxValues(1);
    if (state.channelId) channel.setDefaultChannels(state.channelId);
    c.addActionRowComponents(
        roleMenu('holder', '1. Which role gets the ability?', state.holderId),
        roleMenu('target', '2. Which role can they ping?', state.targetId),
        new ActionRowBuilder().addComponents(channel),
    );
    if (rules.length) {
        c.addActionRowComponents(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(id('remove')).setPlaceholder('Remove a rule…')
            .addOptions(rules.map((r, i) => ({ label: `Remove rule ${i + 1}`, value: String(i) })))));
    }
    c.addActionRowComponents(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(id('add')).setLabel('Add Rule').setStyle(ButtonStyle.Success).setDisabled(!(state.holderId && state.targetId && state.channelId)),
        new ButtonBuilder().setCustomId(id('close')).setLabel('Close').setStyle(ButtonStyle.Secondary),
    ));
    return { components: [c], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [], repliedUser: false } };
}

async function openPanel(message, client) {
    const guildId = message.guild.id;
    const sid = message.id.slice(-8);
    const state = { holderId: null, targetId: null, channelId: null, note: '' };
    const panel = await message.reply(render(sid, await getPingRules(client, guildId), state));
    const collector = panel.createMessageComponentCollector({ idle: 5 * 60_000 });

    collector.on('collect', async (i) => {
        try {
            if (i.user.id !== message.author.id) return void (await i.reply({ content: 'Only the person who opened this panel can use it.', flags: MessageFlags.Ephemeral }));
            const action = i.customId.split('-')[2];
            let rules = await getPingRules(client, guildId);
            state.note = '';
            if (action === 'close') { collector.stop('closed'); await i.deferUpdate(); return void (await panel.delete().catch(() => {})); }
            if (action === 'holder') state.holderId = i.values[0];
            else if (action === 'target') state.targetId = i.values[0];
            else if (action === 'channel') state.channelId = i.values[0];
            else if (action === 'remove') { rules.splice(Number(i.values[0]), 1); await save(client, guildId, rules); state.note = 'Removed.'; }
            else if (action === 'add') {
                const { holderId, targetId, channelId } = state;
                if (targetId === guildId) state.note = '@everyone can\'t be used as the role to ping.';
                else if (rules.some((r) => r.holderId === holderId && r.targetId === targetId && r.channelId === channelId)) state.note = 'That rule already exists.';
                else if (rules.length >= MAX_RULES) state.note = `You can have up to ${MAX_RULES} rules.`;
                else {
                    rules = [...rules, { holderId, targetId, channelId }];
                    await save(client, guildId, rules);
                    Object.assign(state, { holderId: null, targetId: null, channelId: null });
                    state.note = 'Rule added. Turn off "Allow anyone to @mention this role" so people can only ping it through me.';
                }
            }
            await i.update(render(sid, rules, state));
        } catch (error) {
            logger.error('[Ping] panel error:', error);
        }
    });
    collector.on('end', (_c, reason) => { if (reason !== 'closed') panel.delete().catch(() => {}); });
}
