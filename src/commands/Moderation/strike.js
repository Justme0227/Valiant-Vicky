import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, EmbedBuilder, MessageFlags } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import {
    MAX_STRIKE,
    STRIKE_LEVELS,
    giveStrike,
    getStrikes,
    saveStrikes,
    getStrikeSettings,
    saveStrikeSettings,
    logStrike,
} from '../../utils/strikeSystem.js';
import { RichEmbed } from '../../utils/richEmbed.js';

const RED = 0xed4245, YELLOW = 0xfee75c, GREEN = 0x57f287, BLUE = 0x5865f2;
const note = (title, description, color = GREEN, fields = []) => ({
    embeds: [new RichEmbed().setColor(color).setTitle(title).setDescription(description).addFields(fields).setTimestamp()],
    allowedMentions: { parse: [] },
});
const VANISH_MS = 20_000;
/** Shows the embed, then removes it after 20 seconds. */
async function replyThenVanish(interaction, payload) {
    const result = await interaction.editReply(payload);
    setTimeout(() => interaction.deleteReply().catch(() => {}), VANISH_MS);
    return result;
}
const strikeIcon = (n) => (n >= 5 ? '🔴' : n >= 3 ? '🟠' : n >= 1 ? '🟡' : '🟢');

const levelChoices = Object.entries(STRIKE_LEVELS).map(([n, l]) => ({ name: `Strike ${n}: ${l.punishment}`, value: Number(n) }));

export default {
    data: new SlashCommandBuilder()
        .setName('strike')
        .setDescription('Strike system: add, clear and check strikes')
        .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
        .addSubcommand(s => s
            .setName('add')
            .setDescription('Give a member strikes yourself (applies the punishment of their new strike level)')
            .addUserOption(o => o.setName('user').setDescription('Member to strike').setRequired(true))
            .addIntegerOption(o => o.setName('amount').setDescription('How many strikes to add (default 1)').setMinValue(1).setMaxValue(MAX_STRIKE))
            .addStringOption(o => o.setName('reason').setDescription('Why').setMaxLength(500))
            .addBooleanOption(o => o.setName('punish').setDescription('Apply the mute/ban for the new level (default: yes)')))
        .addSubcommand(s => s
            .setName('clear')
            .setDescription('Remove strikes from a member')
            .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
            .addIntegerOption(o => o.setName('amount').setDescription('How many strikes to remove (leave empty = all)').setMinValue(1).setMaxValue(MAX_STRIKE))
            .addBooleanOption(o => o.setName('unmute').setDescription('Also remove their current mute (default: no)')))
        .addSubcommand(s => s
            .setName('remove')
            .setDescription('Remove strikes from a member (same as /strike clear)')
            .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
            .addIntegerOption(o => o.setName('amount').setDescription('How many strikes to remove (leave empty = all)').setMinValue(1).setMaxValue(MAX_STRIKE))
            .addBooleanOption(o => o.setName('unmute').setDescription('Also remove their current mute (default: no)')))
        .addSubcommand(s => s
            .setName('check')
            .setDescription("See a member's strikes and history")
            .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)))
        .addSubcommand(s => s
            .setName('settings')
            .setDescription('Turn auto-strikes on/off and pick a log channel')
            .addBooleanOption(o => o.setName('auto_detect').setDescription('Automatically strike slurs/discrimination (default: on)'))
            .addChannelOption(o => o.setName('log_channel').setDescription('Where strikes are logged').addChannelTypes(ChannelType.GuildText))
            .addChannelOption(o => o.setName('ignore_channel').setDescription('Turn auto-strikes off (or back on) in this channel')))
        .addSubcommand(s => s
            .setName('word-add')
            .setDescription('Block an extra word or phrase')
            .addStringOption(o => o.setName('word').setDescription('Word or phrase').setRequired(true).setMaxLength(100))
            .addIntegerOption(o => o.setName('level').setDescription('Minimum strike level it gives').setRequired(true).addChoices(...levelChoices)))
        .addSubcommand(s => s
            .setName('word-remove')
            .setDescription('Unblock a word you added')
            .addStringOption(o => o.setName('word').setDescription('Word or phrase').setRequired(true).setMaxLength(100)))
        .addSubcommand(s => s
            .setName('levels')
            .setDescription('Show the strike levels, punishments and extra blocked words')),
    category: 'moderation',

    async execute(interaction) {
        const deferred = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        if (!deferred) return;
        const sub = interaction.options.getSubcommand();
        const guild = interaction.guild;
        const client = interaction.client;
        const mod = interaction.user;

        try {
            if (sub === 'add') {
                const user = interaction.options.getUser('user');
                const amount = interaction.options.getInteger('amount') ?? 1;
                const reason = interaction.options.getString('reason') || 'No reason given';
                const punish = interaction.options.getBoolean('punish') ?? true;

                if (user.bot) return interaction.editReply(note('❌ Can\'t do that', '🤖 You can\'t strike bots.', RED));
                if (user.id === mod.id) return interaction.editReply(note('❌ Can\'t do that', '🙅 You can\'t strike yourself.', RED));
                const target = await guild.members.fetch(user.id).catch(() => null);
                if (target && interaction.member.roles.highest.position <= target.roles.highest.position && guild.ownerId !== mod.id) {
                    return interaction.editReply(note('❌ Can\'t do that', '👑 You can\'t strike someone with an equal or higher role than you.', RED));
                }

                const r = await giveStrike({ guild, user, add: amount, reason, by: `${mod.tag} (${mod.id})`, punish });
                return replyThenVanish(interaction, note(`${strikeIcon(r.level)} Strike added`, `⚠️ ${user} is now on **Strike ${r.level}** (was ${r.previous}).`, r.level >= 5 ? RED : YELLOW, [
                    { name: '📝 Reason', value: reason.slice(0, 1024), inline: true },
                    { name: '🔨 Punishment', value: String(r.outcome).slice(0, 1024), inline: true },
                ]));
            }

            if (sub === 'clear' || sub === 'remove') {
                const user = interaction.options.getUser('user');
                const amount = interaction.options.getInteger('amount');
                const unmute = interaction.options.getBoolean('unmute') ?? false;

                const data = await getStrikes(client, guild.id, user.id);
                const previous = data.level;
                if (!previous) return interaction.editReply(note('ℹ️ Nothing to remove', `🟢 ${user} has no strikes.`, BLUE));

                data.level = amount ? Math.max(0, previous - amount) : 0;
                data.lastAt = 0;
                data.history.push({ at: Date.now(), from: previous, to: data.level, reason: 'Strikes cleared', by: `${mod.tag} (${mod.id})` });
                await saveStrikes(client, guild.id, user.id, data);

                let extra = '';
                if (unmute) {
                    const member = await guild.members.fetch(user.id).catch(() => null);
                    if (member?.isCommunicationDisabled()) {
                        await member.timeout(null, `Strikes cleared by ${mod.tag}`).then(() => { extra = ' Their mute was removed.'; })
                            .catch(() => { extra = ' (Could not remove their mute.)'; });
                    }
                }

                await logStrike(guild, { user, previous, level: data.level, reason: `Cleared ${previous - data.level} strike(s)${extra}`, by: `${mod.tag} (${mod.id})`, title: `Strikes cleared ${previous} → ${data.level}` });
                return replyThenVanish(interaction, note('🧹 Strikes removed', `✅ Removed **${previous - data.level}** strike(s) from ${user}.\n${strikeIcon(data.level)} They're now on **Strike ${data.level}**.${extra ? `\n🔊${extra}` : ''}`, GREEN));
            }

            if (sub === 'check') {
                const user = interaction.options.getUser('user');
                const data = await getStrikes(client, guild.id, user.id);
                const history = data.history.slice(-10).reverse()
                    .map(h => `<t:${Math.floor(h.at / 1000)}:R> **${h.from} → ${h.to}** · ${h.reason}${h.content ? `\n> 💬 ${h.content.replace(/\n/g, ' ').slice(0, 100)}` : ''} · *${String(h.by).split(' (')[0]}*`)
                    .join('\n');
                const embed = new RichEmbed()
                    .setColor(data.level >= 5 ? 0xed4245 : data.level ? 0xfee75c : 0x57f287)
                    .setTitle(`📋 Strikes for ${user.tag}`)
                    .setThumbnail(user.displayAvatarURL())
                    .addFields(
                        { name: `${strikeIcon(data.level)} Current`, value: data.level ? `**Strike ${data.level}** / ${MAX_STRIKE} (${STRIKE_LEVELS[data.level].name})` : '🟢 No strikes' },
                        { name: '🕘 Recent history', value: (history || 'Nothing yet').slice(0, 1024) },
                    );
                return interaction.editReply({ embeds: [embed] });
            }

            if (sub === 'settings') {
                const settings = { ...(await getStrikeSettings(client, guild.id)) };
                const auto = interaction.options.getBoolean('auto_detect');
                const channel = interaction.options.getChannel('log_channel');
                if (auto !== null) settings.enabled = auto;
                if (channel) settings.logChannelId = channel.id;
                const ignore = interaction.options.getChannel('ignore_channel');
                let toggled = '';
                if (ignore) {
                    const list = new Set(settings.ignoredChannels ?? []);
                    if (list.delete(ignore.id)) toggled = `✅ Auto-strikes are **back on** in ${ignore}.`; else { list.add(ignore.id); toggled = `🔕 Auto-strikes are now **off** in ${ignore}.`; }
                    settings.ignoredChannels = [...list];
                }
                await saveStrikeSettings(client, guild.id, settings);
                return interaction.editReply(note('⚙️ Settings saved', toggled || 'Your strike settings were updated.', GREEN, [
                    { name: '🤖 Auto-detect', value: settings.enabled ? '✅ On' : '⛔ Off', inline: true },
                    { name: '📣 Log channel', value: settings.logChannelId ? `<#${settings.logChannelId}>` : 'Not set', inline: true },
                    { name: '🔕 Auto-strikes off in', value: settings.ignoredChannels?.length ? settings.ignoredChannels.map((id) => `<#${id}>`).join(', ') : 'No channels', inline: false },
                ]));
            }

            if (sub === 'word-add' || sub === 'word-remove') {
                const word = interaction.options.getString('word').trim().toLowerCase();
                const settings = { ...(await getStrikeSettings(client, guild.id)) };
                settings.words = settings.words.filter(w => w.word !== word);
                if (sub === 'word-add') {
                    const level = interaction.options.getInteger('level');
                    settings.words.push({ word, level });
                    await saveStrikeSettings(client, guild.id, settings);
                    return interaction.editReply(note('🚫 Word blocked', `Blocked ||${word}||.\n${strikeIcon(level)} It gives at least **Strike ${level}**.`, GREEN));
                }
                await saveStrikeSettings(client, guild.id, settings);
                return interaction.editReply(note('✅ Word unblocked', `||${word}|| is no longer blocked (if it was one you added).`, GREEN));
            }

            if (sub === 'levels') {
                const settings = await getStrikeSettings(client, guild.id);
                const levels = Object.entries(STRIKE_LEVELS).map(([n, l]) => `${Number(n) >= 5 ? '🔴' : '🟡'} **Strike ${n}**: ${l.name} → ${l.punishment}`).join('\n');
                const auto = [
                    '• 🤬 N-word (any spelling) → at least **Strike 6**',
                    '• 🚷 Hate speech / discriminatory remarks → at least **Strike 4**',
                    '• 💔 Telling someone to kill themselves → at least **Strike 4**',
                    '• 😡 Insulting / offending someone → at least **Strike 2**',
                    '• 🗯️ Any other slur → **+1 strike**',
                    '• 🙊 Banned swears (b****, c***, motherf***er) → **+1 strike**. Normal swearing is allowed.',
                    '',
                    '➕ Every offense adds at least +1 strike. 👑 Admins are never auto-struck.',
                ].join('\n');
                const words = settings.words.length ? settings.words.map(w => `||${w.word}|| → Strike ${w.level}`).join('\n') : 'None';
                const embed = new RichEmbed()
                    .setColor(0x5865f2)
                    .setTitle('🛡️ Strike system')
                    .addFields(
                        { name: '📊 Levels', value: levels },
                        { name: `🤖 Auto-detect (${settings.enabled ? 'On' : 'Off'})`, value: auto },
                        { name: '🚫 Extra blocked words', value: words.slice(0, 1024) },
                    );
                return interaction.editReply({ embeds: [embed] });
            }
        } catch (error) {
            logger.error('[Strikes] Command failed:', error);
            return interaction.editReply(note('❌ Something went wrong', String(error.message).slice(0, 1500), RED)).catch(() => {});
        }
    },
};
