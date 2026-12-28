// The "Being Raided" / "Raid Alert" buttons on sticky messages.
import {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ContainerBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits,
    SeparatorBuilder, SeparatorSpacingSize, TextDisplayBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';

const COOLDOWN = 30_000;
const cooldowns = new Map();

export const RAID_TYPES = {
    help: { button: 'Being Raided', emoji: '🚨', style: ButtonStyle.Danger, color: 0xe74c3c, title: '🚨 Backup needed! I\'m getting raided', ask: 'What is happening?', example: 'Backup needed, I\'m getting raided at my base!' },
    find: { button: 'Raid Find / Alert', emoji: '⚔️', style: ButtonStyle.Primary, color: 0xf1c40f, title: '⚔️ Raid alert! Come join', ask: 'What did you find?', example: 'Found a base to raid, need 3 more!' },
};

export const raidButtons = () => new ActionRowBuilder().addComponents(
    Object.entries(RAID_TYPES).map(([type, t]) => new ButtonBuilder().setCustomId(`raidbtn-${type}`).setLabel(t.button).setEmoji(t.emoji).setStyle(t.style)),
);

const reply = (i, content) => i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const neat = (s) => s.replace(/@/g, '@\u200b').replace(/<@\u200b/g, '<@'); // typed @everyone stays plain text

/** Required roles the member doesn't have (all are needed; admins always pass). */
export function missingRoles(member, required = []) {
    if (member.permissions.has(PermissionFlagsBits.Administrator)) return [];
    return required.filter((id) => !member.roles.cache.has(id));
}

/** The alert posted for everyone. Only `roleId` gets pinged. */
export function buildAlert(type, roleId, userId, details, join) {
    const t = RAID_TYPES[type];
    const container = new ContainerBuilder().setAccentColor(t.color)
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`## ${t.title}\n<@&${roleId}>`))
        .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small))
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(`${neat(details)}\n\n**🔗 Join (link or user):** ${neat(join)}\n**👤 Sent by:** <@${userId}>`));
    const url = join.match(/https?:\/\/\S+/)?.[0];
    if (url && url.length <= 512 && URL.canParse(url)) {
        container.addActionRowComponents(new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Join').setURL(url)));
    }
    return { components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [], roles: [roleId] } };
}

/** `onSent(channelId)` runs after an alert was posted. */
export async function handleRaidButton(interaction, sticky, onSent) {
    const type = interaction.customId.split('-')[1];
    const t = RAID_TYPES[type];
    if (!t) return;
    const raid = sticky?.raid;
    if (!raid) return void (await reply(interaction, '❌ Raid alerts are turned off for this channel.'));
    const missing = missingRoles(interaction.member, raid.requiredRoleIds);
    if (missing.length) {
        return void (await reply(interaction, `🔒 You need ${missing.map((id) => `<@&${id}>`).join(' and ')} to send alerts.`));
    }
    const roleId = type === 'find' && raid.findRoleId ? raid.findRoleId : raid.roleId;
    const role = interaction.guild.roles.cache.get(roleId);
    const channel = interaction.guild.channels.cache.get(raid.alertChannelId) ?? interaction.channel;
    if (!role) return void (await reply(interaction, '❌ The ping role was deleted. Ask staff to set it again with `/sticky raid`.'));

    const cd = `${interaction.user.id}:${type}`;
    const wait = (cooldowns.get(cd) ?? 0) + COOLDOWN - Date.now();
    if (wait > 0) return void (await reply(interaction, `⏳ You just sent one. Try again in ${Math.ceil(wait / 1000)}s.`));

    const modalId = `raidform-${interaction.id}`;
    const input = (id, label, style, placeholder, max) => new ActionRowBuilder().addComponents(
        new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setPlaceholder(placeholder).setRequired(true).setMaxLength(max),
    );
    await interaction.showModal(new ModalBuilder().setCustomId(modalId).setTitle(t.button).addComponents(
        input('details', t.ask, TextInputStyle.Paragraph, t.example, 800),
        input('join', 'Server link or username to join', TextInputStyle.Short, 'https://… or your username', 300),
    ));
    const form = await interaction.awaitModalSubmit({ time: 5 * 60_000, filter: (m) => m.customId === modalId }).catch(() => null);
    if (!form) return;

    const details = form.fields.getTextInputValue('details').trim();
    const join = form.fields.getTextInputValue('join').trim();
    if (!details || !join) return void (await reply(form, '❌ Fill in both boxes, including a link or username so others can join.'));
    if (!role.mentionable && !channel.permissionsFor(interaction.guild.members.me)?.has(PermissionFlagsBits.MentionEveryone)) {
        return void (await reply(form, `❌ I can't ping that role in ${channel}. Staff need to give me **Mention @everyone, @here and All Roles** there.`));
    }
    cooldowns.set(cd, Date.now());
    await form.deferReply({ flags: MessageFlags.Ephemeral });
    try {
        await channel.send(buildAlert(type, role.id, interaction.user.id, details, join));
        await onSent?.(channel.id);
        await form.editReply(`✅ Your alert was sent in ${channel}.`);
    } catch (error) {
        cooldowns.delete(cd);
        await form.editReply(`❌ I couldn't send it in ${channel}: ${error.message}`);
    }
}
