import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    PermissionFlagsBits,
    RoleSelectMenuBuilder,
    SlashCommandBuilder,
    StringSelectMenuBuilder,
} from 'discord.js';
import { logger } from '../../utils/logger.js';
import { RichEmbed } from '../../utils/richEmbed.js';
import { MAX_PARENTS, canManageRole, getGroups, saveGroups, syncMember } from '../../utils/roleGroups.js';

const PAGE_SIZE = 25;
const PANEL_WAIT_MS = 15 * 60_000;
const GOLD = 0xf1c40f;

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('rolegroups')
        .setDescription('Give roles parent roles (members get the parents automatically)')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .setDMPermission(false),

    async execute(interaction) {
        try {
            if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
                return await interaction.reply({ content: '🔒 Only administrators can use this.', flags: MessageFlags.Ephemeral });
            }
            return await openPanel(interaction);
        } catch (error) {
            logger.error('[RoleGroups] /rolegroups failed:', error);
            const payload = { content: '❌ Something went wrong. Please try again.', flags: MessageFlags.Ephemeral };
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};

async function openPanel(interaction) {
    const client = interaction.client;
    const guild = interaction.guild;
    const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const id = (n) => `rg-${sid}-${n}`;
    let page = 0;
    let selected = new Set(); // the child roles picked (can be several, even across pages)
    let note = '';

    const orderedRoles = async () => {
        await guild.roles.fetch().catch(() => {});
        // Top of the server's role list first, like Server Settings → Roles
        return [...guild.roles.cache.values()]
            .filter((r) => r.id !== guild.id && !r.managed)
            .sort((a, b) => b.position - a.position);
    };

    const view = async () => {
        const roles = await orderedRoles();
        const groups = await getGroups(client, guild.id);
        const parentIds = new Set(Object.values(groups).flat());
        const pages = Math.max(1, Math.ceil(roles.length / PAGE_SIZE));
        page = Math.min(Math.max(page, 0), pages - 1);
        const slice = roles.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
        for (const sel of [...selected]) if (!roles.some((r) => r.id === sel)) selected.delete(sel);

        const lines = slice.map((role, i) => {
            const n = page * PAGE_SIZE + i + 1;
            const parents = (groups[role.id] ?? []).filter((p) => guild.roles.cache.has(p));
            const mark = selected.has(role.id) ? '👉 ' : '';
            const parentTag = parentIds.has(role.id) ? ' 📁' : '';
            const warn = parentIds.has(role.id) && !canManageRole(guild, role) ? ' ⚠️' : '';
            return `${mark}\`${String(n).padStart(2, '0')}\` ${role}${parentTag}${warn}${parents.length ? `\n      ↳ 🔗 ${parents.map((p) => `<@&${p}>`).join(' ')}` : ''}`;
        });

        const embed = new RichEmbed()
            .setColor(GOLD)
            .setTitle('🧩 Role groups')
            .setDescription([
                'Your roles, **in server order** (top = highest). Pick **one or more** roles below, then choose up to **2 parent roles** for all of them.',
                'Anyone who has that role automatically gets its parents, and loses a parent when they have none of its child roles left.',
                '',
                lines.join('\n') || 'No roles found.',
                '',
                '📁 = used as a parent · 🔗 = parents of the role above · ⚠️ = I can\'t manage that role (move my role higher)',
                note ? `\n${note}` : '',
            ].join('\n').slice(0, 4000))
            .setFooter(`Page ${page + 1}/${pages} · ${roles.length} roles · after changing groups press "Sync members"`);

        const roleMenu = new StringSelectMenuBuilder()
            .setCustomId(id('role'))
            .setPlaceholder(selected.size ? `1️⃣ ${selected.size} role${selected.size === 1 ? '' : 's'} selected (pick more)` : '1️⃣ Pick the child roles (you can pick several)')
            .setMinValues(1)
            .setMaxValues(Math.max(1, slice.length))
            .addOptions(slice.map((role) => {
                const parents = (groups[role.id] ?? []).map((p) => guild.roles.cache.get(p)?.name).filter(Boolean);
                return {
                    label: role.name.slice(0, 100),
                    value: role.id,
                    description: parents.length ? `Parents: ${parents.join(', ')}`.slice(0, 100) : 'No parents',
                    default: selected.has(role.id),
                };
            }));

        const parentMenu = new RoleSelectMenuBuilder()
            .setCustomId(id('parents'))
            .setPlaceholder(selected.size ? `2️⃣ Parents for the ${selected.size} selected role${selected.size === 1 ? '' : 's'} (up to ${MAX_PARENTS}, clear = none)` : '2️⃣ Pick roles above first')
            .setMinValues(0)
            .setMaxValues(MAX_PARENTS)
            .setDisabled(!selected.size);
        // Show the current parents only when all selected roles share the same ones
        const sets = [...selected].map((c) => (groups[c] ?? []).filter((p) => guild.roles.cache.has(p)).sort().join(','));
        if (selected.size && sets.every((x) => x === sets[0]) && sets[0]) parentMenu.setDefaultRoles(...sets[0].split(','));

        const buttons = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(id('prev')).setLabel('Prev').setEmoji('◀️').setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
            new ButtonBuilder().setCustomId(id('next')).setLabel('Next').setEmoji('▶️').setStyle(ButtonStyle.Secondary).setDisabled(page >= pages - 1),
            new ButtonBuilder().setCustomId(id('sync')).setLabel('Sync members').setEmoji('🔄').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(id('clear')).setLabel('Clear picks').setEmoji('🧹').setStyle(ButtonStyle.Secondary).setDisabled(!selected.size),
            new ButtonBuilder().setCustomId(id('done')).setLabel('Close').setEmoji('✖️').setStyle(ButtonStyle.Secondary),
        );

        return {
            embeds: [embed],
            components: [
                new ActionRowBuilder().addComponents(roleMenu),
                new ActionRowBuilder().addComponents(parentMenu),
                buttons,
            ],
            allowedMentions: { parse: [] },
        };
    };

    const response = await interaction.reply({ ...(await view()), flags: MessageFlags.Ephemeral, withResponse: true });
    const panel = response.resource.message;
    const collector = panel.createMessageComponentCollector({ time: PANEL_WAIT_MS, filter: (i) => i.user.id === interaction.user.id });

    collector.on('collect', async (i) => {
        try {
            const action = i.customId.slice(`rg-${sid}-`.length);
            note = '';

            if (action === 'role') {
                // Keep picks from other pages, replace the picks of this page
                const onPage = new Set((await orderedRoles()).slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((r) => r.id));
                for (const sel of [...selected]) if (onPage.has(sel)) selected.delete(sel);
                i.values.forEach((v) => selected.add(v));
            } else if (action === 'clear') selected.clear();
            else if (action === 'prev') page -= 1;
            else if (action === 'next') page += 1;
            else if (action === 'done') { collector.stop('done'); return await i.update({ content: '✅ Closed.', embeds: [], components: [] }); }
            else if (action === 'parents') {
                const groups = await getGroups(client, guild.id);
                const children = [...selected];
                const picked = i.values.slice(0, MAX_PARENTS);
                let skipped = false;
                for (const child of children) {
                    const parents = picked.filter((p) => p !== child);
                    if (parents.length !== picked.length) skipped = true;
                    if (parents.length) groups[child] = parents;
                    else delete groups[child];
                }
                await saveGroups(client, guild.id, groups);
                const who = children.length === 1 ? `<@&${children[0]}>` : `**${children.length} roles**`;
                const bad = picked.map((p) => guild.roles.cache.get(p)).filter((r) => !canManageRole(guild, r));
                note = picked.length
                    ? `✅ Saved: ${who} → ${picked.map((p) => `<@&${p}>`).join(' ')}. Press **Sync members** to apply it to everyone now.`
                    : `🧹 Removed the parents of ${who}.`;
                if (skipped) note += '\n⚠️ A role can\'t be its own parent, so I skipped that.';
                if (bad.length) note += `\n⚠️ I can't give ${bad.map((r) => `<@&${r.id}>`).join(' ')} yet. Move my role higher in Server Settings → Roles (and make sure I have Manage Roles).`;
            } else if (action === 'sync') {
                await i.deferUpdate();
                const groups = await getGroups(client, guild.id);
                if (!Object.keys(groups).length) {
                    note = 'ℹ️ No role groups set yet, nothing to sync.';
                    return await i.editReply(await view());
                }
                await i.editReply({ content: '🔄 Syncing members… this can take a minute on a big server.', components: [] });
                const members = await guild.members.fetch();
                let changed = 0;
                let failed = 0;
                for (const member of members.values()) {
                    try {
                        const n = await syncMember(member, groups);
                        if (n) { changed += 1; await new Promise((r) => setTimeout(r, 300)); }
                    } catch {
                        failed += 1;
                    }
                }
                note = `🔄 Synced **${members.size}** members: **${changed}** got their roles updated${failed ? `, ${failed} failed` : ''}.`;
                return await i.editReply({ content: '', ...(await view()) });
            }
            return await i.update(await view());
        } catch (error) {
            if (![10062, 40060].includes(error.code)) logger.error('[RoleGroups] panel failed:', error);
        }
    });
    collector.on('end', (_c, reason) => {
        if (reason === 'time') interaction.deleteReply().catch(() => {});
    });
}
