import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    MessageFlags,
    PermissionFlagsBits,
    SlashCommandBuilder,
    StringSelectMenuBuilder,
} from 'discord.js';
import { logger } from '../../utils/logger.js';
import { RichEmbed } from '../../utils/richEmbed.js';

const IDLE_MS = 5 * 60_000;
const COLOR = 0x5865f2;
const OVERVIEW = 'overview';

// Commands used outside this channel get a hidden "go to <channel>" notice instead.
const HELP_CHANNEL_ID = '1579354750313431131';

// An emoji for each command. Anything not listed uses its category's icon.
const COMMAND_EMOJI = {
    commands: '🎛️', configwizard: '🧙', help: '📖', ping: '🏓', stats: '📊', support: '💬', uptime: '⏱️',
    coinflip: '🎲', coins: '🪙', daily: '🎁', work: '⚒️', mines: '💣', blackjack: '🃏', slots: '🎰', pay: '🤝', rolegroups: '🧩', duel: '⚔️', gamblingstats: '📊', inventory: '🎒', memory: '🧩', shop: '🛒', trivia: '🧠',
    count: '🔢', fight: '⚔️', roll: '🎰',
    gcreate: '🎁', gdelete: '🗑️', gend: '🏁', greroll: '🔄',
    jointocreate: '🔊',
    leaderboard: '🏆', level: '⭐', leveladd: '➕', levelremove: '➖', levelset: '🎚️', rank: '🥇',
    logging: '📝', reactroles: '🎭', serverstats: '📈',
    claim: '🙋', close: '🔒', priority: '🚩', ticket: '🎫',
    baseconvert: '🔁', calculate: '🧮', countdown: '⏳', embedbuilder: '🧱', generatepassword: '🔑', hexcolor: '🎨',
    poll: '📊', randomuser: '🎯', shorten: '🔗', time: '🕒', unixtime: '🕰️',
    avatar: '🖼️', firstmsg: '💌', report: '🚨', serverinfo: 'ℹ️', todo: '✅', userinfo: '👤', weather: '🌦️', wipedata: '🧹',
    autoverify: '🤖', verification: '🛡️', verify: '✅',
    autorole: '🏷️', goodbye: '👋', greet: '🎉', welcome: '👋',
    ban: '🔨', cases: '📂', dm: '✉️', kick: '👢', lock: '🔐', massban: '🔨', masskick: '👢', purge: '🧽', say: '💬',
    strike: '⚠️', timeout: '⏳', unban: '🕊️', unlock: '🔓', untimeout: '🔊', usernotes: '🗒️', warn: '⚠️', warnings: '📋',
    'app-admin': '📬', dmapp: '📨', apply: '📝',
};

// Pretty names + icons for the command folders. Anything not listed still shows up.
const CATEGORY_INFO = {
    Core: { name: 'General', icon: '📋' },
    Economy: { name: 'Coins & Games', icon: '🪙' },
    Fun: { name: 'Fun', icon: '🎲' },
    Leveling: { name: 'Leveling', icon: '📊' },
    Utility: { name: 'Utility', icon: '🔧' },
    Tools: { name: 'Tools', icon: '🛠️' },
    Ticket: { name: 'Tickets', icon: '🎫' },
    Welcome: { name: 'Welcome', icon: '👋' },
    Giveaway: { name: 'Giveaways', icon: '🎉' },
    Reaction_roles: { name: 'Reaction Roles', icon: '🎭' },
    Community: { name: 'Community', icon: '👥' },
    Verification: { name: 'Verification', icon: '✅' },
    JoinToCreate: { name: 'Join To Create', icon: '🔊' },
    ServerStats: { name: 'Server Stats', icon: '📈' },
    Logging: { name: 'Logging', icon: '📝' },
    Moderation: { name: 'Moderation', icon: '🛡️' },
    Music: { name: 'Music', icon: '🎶' },
    Counter: { name: 'Counters', icon: '🔢' },
    Birthday: { name: 'Birthdays', icon: '🎂' },
    Search: { name: 'Search', icon: '🔍' },
};

// Categories that only Administrators can see in /help (hidden for everyone else).
const ADMIN_ONLY_CATEGORIES = new Set(['Utility', 'Community', 'Ticket', 'Tools', 'Verification']);

// Shown first, in this order. The rest follow alphabetically.
const CATEGORY_ORDER = ['Core', 'Economy', 'Fun', 'Leveling', 'Utility'];

const emojiFor = (name, key) => COMMAND_EMOJI[name.toLowerCase()] ?? categoryInfo(key).icon;

function categoryInfo(key) {
    if (CATEGORY_INFO[key]) return CATEGORY_INFO[key];
    const name = key.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\b\w/g, (c) => c.toUpperCase());
    return { name, icon: '📁' };
}

/** Every command the person can use, grouped by folder. Staff-only commands are hidden. */
function collectCommands(client, interaction) {
    const groups = new Map();
    const seen = new Set();

    for (const command of client.commands?.values?.() ?? []) {
        const json = command?.data?.toJSON?.();
        if (!json?.name || seen.has(json.name)) continue;
        seen.add(json.name);

        if (json.default_member_permissions) {
            let allowed = false;
            try { allowed = Boolean(interaction?.memberPermissions?.has(BigInt(json.default_member_permissions))); } catch { /* hidden */ }
            if (!allowed) continue;
        }

        const key = command.category || 'Other';
        if (ADMIN_ONLY_CATEGORIES.has(key) && !interaction?.memberPermissions?.has(PermissionFlagsBits.Administrator)) continue;
        if (!groups.has(key)) groups.set(key, []);

        const subs = [];
        for (const option of json.options ?? []) {
            if (option.type === 1) subs.push({ name: `${json.name} ${option.name}`, description: option.description });
            else if (option.type === 2) {
                for (const inner of option.options ?? []) {
                    subs.push({ name: `${json.name} ${option.name} ${inner.name}`, description: inner.description });
                }
            }
        }
        groups.get(key).push({ name: json.name, description: json.description, subs });
    }

    for (const list of groups.values()) list.sort((a, b) => a.name.localeCompare(b.name));
    return [...groups.entries()].sort(([a], [b]) => {
        const ia = CATEGORY_ORDER.indexOf(a);
        const ib = CATEGORY_ORDER.indexOf(b);
        if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        return categoryInfo(a).name.localeCompare(categoryInfo(b).name);
    });
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function overviewEmbed(guild, groups, total) {
    const embed = new RichEmbed()
        .setColor(COLOR)
        .setTitle(`📖 ${guild?.name ?? 'Server'} — Commands`)
        .setDescription([
            '📂 Pick a category in the menu below to see what every command does.',
            '🔒 Staff commands are hidden unless you have the permission for them.',
            '🙈 Only you can see this menu — press **🌍 Make public** to share it with the channel.',
            '',
            '🪙 **Coins & Games** also work with a short `?` prefix: `?bal` · `?cf 100 t` · `?lb` · `?trivia` · `?memory`. Type `?eco` for the full list.',
        ].join('\n'))
        .setFooter({ text: `${guild?.name ?? 'Server'} • ${total} commands` })
        .setTimestamp();

    for (const [key, list] of groups.slice(0, 24)) {
        const { name, icon } = categoryInfo(key);
        embed.addFields({
            name: `${icon} ${name} (${list.length})`,
            value: clip(list.map((c) => `${emojiFor(c.name, key)} \`/${c.name}\``).join('  ·  '), 1024),
        });
    }
    return embed;
}

function categoryEmbed(guild, key, list) {
    const { name, icon } = categoryInfo(key);
    const lines = [];
    for (const command of list) {
        lines.push(`${emojiFor(command.name, key)} **\`/${command.name}\`** — ${command.description}`);
        for (const sub of command.subs.slice(0, 12)) lines.push(`> ↳ \`/${sub.name}\` — ${sub.description}`);
        if (command.subs.length > 12) lines.push(`> ↳ …and ${command.subs.length - 12} more`);
    }

    const embed = new RichEmbed()
        .setColor(COLOR)
        .setTitle(`${icon} ${name}`)
        .setDescription(clip(lines.join('\n') || 'No commands here yet.', 4000))
        .setFooter({ text: `${guild?.name ?? 'Server'} • ${list.length} command${list.length === 1 ? '' : 's'} • use the menu to switch category` })
        .setTimestamp();

    if (key === 'Economy') {
        embed.addFields(
            {
                name: '⌨️ Short `?` commands',
                value: [
                    '`?bal` (`?coins`) — your balance · `?lb` — leaderboard',
                    '`?daily` — free coins every day · `?work` — do a shift for coins',
                    '`?cf <amount> <h/t>` — coinflip · `?trivia [difficulty]` · `?memory`',
                    '`?mines <amount> [mines]` · `?bj <amount>` · `?slots <amount>` — gambling games · `?stats` — gambling stats',
                    '`?pay @user <amount>` (`?give`) — give coins to another member',
                    '`?duel @user <amount> [rps/dice/draw/horse] [rounds]` — duel someone for coins',
                    '`?shop` · `?inv` — shop and inventory · `?nick <name>` — change nickname',
                ].join('\n'),
            },
            {
                name: '🪙 How coins work',
                value: 'Everyone starts with **100 coins**. Win more from `/trivia` (30–200 coins) and `/memory`, or risk them on `/coinflip`. Spend them in `/shop` on roles and a nickname pass. Play as much as you like — if you go too fast, the bot tells you to wait a few seconds.',
            },
        );
    }
    return embed;
}

function menuRow(sid, groups, selected = OVERVIEW) {
    const options = [
        { label: 'Overview', description: 'All categories at a glance', value: OVERVIEW, emoji: '🏠', default: selected === OVERVIEW },
        ...groups.slice(0, 24).map(([key, list]) => {
            const { name, icon } = categoryInfo(key);
            return {
                label: name.slice(0, 100),
                description: `${list.length} command${list.length === 1 ? '' : 's'}`,
                value: key,
                emoji: icon,
                default: selected === key,
            };
        }),
    ];
    return new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder().setCustomId(`help-${sid}-menu`).setPlaceholder('📂 Choose a category...').addOptions(options),
    );
}

/** Kept so older code that imports it still works. */
export async function createInitialHelpMenu(client, interaction = null) {
    const groups = collectCommands(client, interaction);
    const total = groups.reduce((n, [, list]) => n + list.length, 0);
    const guild = interaction?.guild ?? null;
    return { embeds: [overviewEmbed(guild, groups, total)], components: [] };
}

export default {
    data: new SlashCommandBuilder()
        .setName('help')
        .setDescription('See every command, organized by category')
        .setDMPermission(false),

    async execute(interaction, _guildConfig, clientArg) {
        const client = clientArg ?? interaction.client;
        try {
            // Anywhere except the help channel: a hidden notice pointing to it
            if (interaction.channelId !== HELP_CHANNEL_ID && interaction.channel?.id !== HELP_CHANNEL_ID) {
                const notice = new RichEmbed()
                    .setColor(COLOR)
                    .setTitle('📖 Help lives in another channel')
                    .setDescription(`🧭 This command goes to <#${HELP_CHANNEL_ID}>.\nHead over there and run \`/help\` to see every command!`)
                    .setTimestamp();
                return await interaction.reply({ embeds: [notice], flags: MessageFlags.Ephemeral });
            }

            const groups = collectCommands(client, interaction);
            const total = groups.reduce((n, [, list]) => n + list.length, 0);
            const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const viewerId = interaction.user.id;
            const isPrefix = Boolean(interaction.isPrefix);

            const currentEmbed = (choice) => {
                const list = groups.find(([key]) => key === choice)?.[1];
                return choice === OVERVIEW || !list
                    ? overviewEmbed(interaction.guild, groups, total)
                    : categoryEmbed(interaction.guild, choice, list);
            };
            const publicRow = () => new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`help-${sid}-public`).setLabel('Make public').setEmoji('🌍').setStyle(ButtonStyle.Success),
            );

            let selected = OVERVIEW;
            const response = await interaction.reply({
                embeds: [currentEmbed(OVERVIEW)],
                components: isPrefix ? [menuRow(sid, groups)] : [menuRow(sid, groups), publicRow()],
                flags: MessageFlags.Ephemeral,
                withResponse: true,
            });
            const message = response?.resource?.message ?? (await interaction.fetchReply());

            // Wires the menu to a message (the private one first, the public copy later)
            const attach = (target, id, onEnd) => {
                const collector = target.createMessageComponentCollector({
                    filter: (i) => i.customId.startsWith(`help-${sid}-`),
                    idle: IDLE_MS,
                });
                collector.on('collect', async (i) => {
                    if (i.user.id !== viewerId) {
                        return i.reply({ content: '📖 This menu isn\'t yours. Run `/help` to open your own!', flags: MessageFlags.Ephemeral }).catch(() => {});
                    }
                    try {
                        if (i.customId === `help-${sid}-public`) {
                            await i.deferUpdate();
                            const copy = await interaction.channel.send({
                                embeds: [currentEmbed(selected)],
                                components: [menuRow(sid, groups, selected)],
                                allowedMentions: { parse: [] },
                            });
                            collector.stop('public');
                            attach(copy, `${id}-pub`, () => copy.edit({ components: [] }).catch(() => {}));
                            await i.editReply({ content: '🌍 Posted publicly in the channel!', embeds: [], components: [] });
                            return;
                        }
                        selected = i.values[0];
                        const rows = [menuRow(sid, groups, selected)];
                        if (id === 'private' && !isPrefix) rows.push(publicRow());
                        await i.update({ embeds: [currentEmbed(selected)], components: rows });
                    } catch (error) {
                        if (error?.code === 10062 || error?.code === 40060) return;
                        logger.error('[Help] menu failed:', error);
                    }
                });
                collector.on('end', (_c, reason) => { if (reason !== 'public') onEnd(); });
            };

            attach(message, 'private', () => { interaction.editReply({ components: [] }).catch(() => {}); });
        } catch (error) {
            logger.error('[Help] /help failed:', error);
            const payload = { content: '❌ Something went wrong. Please try again.', flags: MessageFlags.Ephemeral };
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
