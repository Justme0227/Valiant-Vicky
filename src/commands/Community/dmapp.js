import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelSelectMenuBuilder,
    ChannelType,
    MessageFlags,
    ModalBuilder,
    PermissionFlagsBits,
    SlashCommandBuilder,
    StringSelectMenuBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';
import { logger } from '../../utils/logger.js';
import { RichEmbed } from '../../utils/richEmbed.js';
import { GOLD, REAPPLY_HOURS, box, getConfig, saveConfig } from '../../utils/dmApplications.js';
import { hasOwnerPower } from '../../utils/ownerAccess.js';

const MODAL_WAIT_MS = 10 * 60_000;
const nameOption = (o) => o.setName('name').setDescription('Application name (like staffapply)').setRequired(true).setAutocomplete(true);

export default {
    data: new SlashCommandBuilder()
        .setName('dmapp')
        .setDescription('Set up applications that people send by DMing the bot')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .setDMPermission(false)
        .addSubcommand((s) => s.setName('panel').setDescription('Open the control panel (easiest way to manage applications)'))
        .addSubcommand((s) => s
            .setName('create')
            .setDescription('Create an application')
            .addStringOption((o) => o.setName('name').setDescription('The word people DM, like staffapply (letters and numbers only)').setRequired(true).setMinLength(2).setMaxLength(20))
            .addStringOption((o) => o.setName('title').setDescription('Display name, like Staff Application').setRequired(true).setMaxLength(60)))
        .addSubcommand((s) => s.setName('addquestions').setDescription('Add questions (up to 5 at a time, repeat for more)').addStringOption(nameOption))
        .addSubcommand((s) => s.setName('questions').setDescription('See the questions of an application').addStringOption(nameOption))
        .addSubcommand((s) => s
            .setName('removequestion')
            .setDescription('Remove one question')
            .addStringOption(nameOption)
            .addIntegerOption((o) => o.setName('number').setDescription('Question number').setRequired(true).setMinValue(1)))
        .addSubcommand((s) => s
            .setName('toggle')
            .setDescription('Open or close an application')
            .addStringOption(nameOption))
        .addSubcommand((s) => s
            .setName('role')
            .setDescription('Role given automatically when you accept this application (leave empty to remove)')
            .addStringOption(nameOption)
            .addRoleOption((o) => o.setName('role').setDescription('The role to give')))
        .addSubcommand((s) => s.setName('delete').setDescription('Delete an application').addStringOption(nameOption))
        .addSubcommand((s) => s
            .setName('logchannel')
            .setDescription('Where finished applications are posted')
            .addChannelOption((o) => o.setName('channel').setDescription('Staff log channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true)))
        .addSubcommand((s) => s
            .setName('resetcooldown')
            .setDescription('Let someone send an application again right now')
            .addUserOption((o) => o.setName('user').setDescription('Who to reset').setRequired(true))
            .addStringOption((o) => o.setName('name').setDescription('Which application (leave empty for all of them)').setAutocomplete(true)))
        .addSubcommand((s) => s.setName('list').setDescription('See all applications and their status')),

    async autocomplete(interaction) {
        try {
            if (!hasOwnerPower(interaction.user.id, interaction.guild)) return await interaction.respond([]);
            const config = await getConfig(interaction.client, interaction.guildId);
            const typed = String(interaction.options.getFocused() ?? '').toLowerCase();
            const choices = Object.entries(config.apps)
                .filter(([slug, app]) => slug.includes(typed) || app.title.toLowerCase().includes(typed))
                .slice(0, 25)
                .map(([slug, app]) => ({ name: `${slug} — ${app.title}`.slice(0, 100), value: slug }));
            await interaction.respond(choices);
        } catch {
            await interaction.respond([]).catch(() => {});
        }
    },

    async execute(interaction) {
        const client = interaction.client;
        const guildId = interaction.guildId;
        const sub = interaction.options.getSubcommand();
        const hidden = { flags: MessageFlags.Ephemeral };
        const say = (title, text, color) => interaction.reply({ embeds: [box(title, text, color)], ...hidden });

        try {
            // Only the server owner can create or change applications
            if (!hasOwnerPower(interaction.user.id, interaction.guild)) {
                return await say('🔒 Owner only', 'Only the **server owner** can create or change applications.', 0xed4245);
            }
            if (sub === 'panel') return await openPanel(interaction);

            const config = await getConfig(client, guildId);

            if (sub === 'create') {
                const slug = interaction.options.getString('name').toLowerCase().replace(/[^a-z0-9]/g, '');
                const title = interaction.options.getString('title').trim();
                if (slug.length < 2) return await say('❌ Bad name', 'Use letters and numbers only, like `staffapply`.', 0xed4245);
                if (config.apps[slug]) return await say('❌ Already exists', `An application called \`${slug}\` already exists.`, 0xed4245);
                if (Object.keys(config.apps).length >= 25) return await say('❌ Too many', 'You can have up to 25 applications.', 0xed4245);
                config.apps[slug] = { title, questions: [], open: true, createdAt: Date.now() };
                await saveConfig(client, guildId, config);
                return await say('✅ Application created', `**${title}** is ready.\n\n1️⃣ Add questions: \`/dmapp addquestions name:${slug}\`\n2️⃣ Set the log channel (once): \`/dmapp logchannel\`\n3️⃣ People DM me \`?${slug}\` to apply.`, 0x57f287);
            }

            if (sub === 'logchannel') {
                const channel = interaction.options.getChannel('channel');
                const me = channel.permissionsFor(interaction.guild.members.me);
                if (!me?.has(PermissionFlagsBits.ViewChannel) || !me.has(PermissionFlagsBits.SendMessages) || !me.has(PermissionFlagsBits.EmbedLinks)) {
                    return await say('❌ I can\'t post there', `I need **View Channel**, **Send Messages** and **Embed Links** in ${channel}.`, 0xed4245);
                }
                config.logChannelId = channel.id;
                await saveConfig(client, guildId, config);
                return await say('📣 Log channel set', `Finished applications will be posted in ${channel}.`, 0x57f287);
            }

            if (sub === 'resetcooldown') {
                const target = interaction.options.getUser('user');
                const only = interaction.options.getString('name')?.toLowerCase();
                const slugs = only ? [only] : Object.keys(config.apps);
                if (only && !config.apps[only]) return await say('❌ Not found', `There's no application called \`${only}\`. Use \`/dmapp list\`.`, 0xed4245);
                if (!slugs.length) return await say('❌ No applications', 'There are no applications yet.', 0xed4245);
                for (const s of slugs) await client.db.set(`dmapp_last:${guildId}:${s}:${target.id}`, 0);
                return await say('🔓 Cooldown removed', `${target} can send ${only ? `**${config.apps[only].title}**` : 'any application'} again right now.`, 0x57f287);
            }

            if (sub === 'list') {
                const entries = Object.entries(config.apps);
                const lines = entries.map(([slug, app]) => `${app.open === false ? '🔒' : '🟢'} \`?${slug}\` — **${app.title}** · ${app.questions.length} question${app.questions.length === 1 ? '' : 's'}${app.roleId ? ` · 🎖️ <@&${app.roleId}>` : ''}`);
                return await say('📨 Applications', `${lines.join('\n') || 'None yet. Create one with `/dmapp create`.'}\n\n📣 Log channel: ${config.logChannelId ? `<#${config.logChannelId}>` : '**not set** (use `/dmapp logchannel`)'}\n🔁 People can re-apply after ${REAPPLY_HOURS} hours (you, the owner, can always re-apply).`, 0x5865f2);
            }

            // Everything below needs an existing application
            const slug = interaction.options.getString('name')?.toLowerCase();
            const app = config.apps[slug];
            if (!app) return await say('❌ Not found', `There's no application called \`${slug}\`. Use \`/dmapp list\`.`, 0xed4245);

            if (sub === 'questions') {
                const text = app.questions.map((q, i) => `**${i + 1}.** ${q}`).join('\n\n') || 'No questions yet.';
                return await say(`❓ ${app.title}`, text.slice(0, 4000), 0x5865f2);
            }

            if (sub === 'removequestion') {
                const number = interaction.options.getInteger('number');
                if (number > app.questions.length) return await say('❌ No such question', `That application only has ${app.questions.length} question(s).`, 0xed4245);
                const [removed] = app.questions.splice(number - 1, 1);
                await saveConfig(client, guildId, config);
                return await say('🗑️ Question removed', `Removed: ${removed}`, 0x57f287);
            }

            if (sub === 'toggle') {
                app.open = app.open === false;
                await saveConfig(client, guildId, config);
                return await say(app.open ? '🟢 Application opened' : '🔒 Application closed', `**${app.title}** is now ${app.open ? 'open' : 'closed'}.`, app.open ? 0x57f287 : 0xfee75c);
            }

            if (sub === 'role') {
                const role = interaction.options.getRole('role');
                if (!role) {
                    delete app.roleId;
                    await saveConfig(client, guildId, config);
                    return await say('🎖️ Role removed', `Accepting **${app.title}** applications won't give a role anymore.`, 0x57f287);
                }
                const me = interaction.guild.members.me;
                const problem = role.managed || role.id === interaction.guildId
                    ? 'That role can\'t be given to members.'
                    : !me.permissions.has(PermissionFlagsBits.ManageRoles)
                        ? 'I need the **Manage Roles** permission first.'
                        : role.position >= me.roles.highest.position
                            ? `${role} is above my highest role. Move my role higher in Server Settings → Roles.`
                            : null;
                app.roleId = role.id;
                await saveConfig(client, guildId, config);
                return await say('🎖️ Role saved', `When you accept a **${app.title}** application, ${role} is picked automatically (you can still change it on the Accept button).${problem ? `\n\n⚠️ ${problem}` : ''}`, problem ? 0xfee75c : 0x57f287);
            }

            if (sub === 'delete') {
                delete config.apps[slug];
                await saveConfig(client, guildId, config);
                return await say('🗑️ Application deleted', `**${app.title}** was deleted. Answers people already sent stay in your log channel.`, 0x57f287);
            }

            if (sub === 'addquestions') {
                const modalId = `dmapp-add-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
                const modal = new ModalBuilder().setCustomId(modalId).setTitle(`Add questions: ${app.title}`.slice(0, 45));
                for (let i = 1; i <= 5; i++) {
                    modal.addComponents(new ActionRowBuilder().addComponents(
                        new TextInputBuilder()
                            .setCustomId(`q${i}`)
                            .setLabel(`Question ${app.questions.length + i}${i === 1 ? '' : ' (optional)'}`)
                            .setStyle(TextInputStyle.Paragraph)
                            .setRequired(i === 1)
                            .setMaxLength(1000),
                    ));
                }
                await interaction.showModal(modal);
                const submit = await interaction.awaitModalSubmit({
                    time: MODAL_WAIT_MS,
                    filter: (i) => i.customId === modalId && i.user.id === interaction.user.id,
                }).catch(() => null);
                if (!submit) return;

                const fresh = await getConfig(client, guildId);
                const target = fresh.apps[slug];
                if (!target) return await submit.reply({ embeds: [box('❌ Not found', 'That application was deleted.', 0xed4245)], ...hidden });
                const added = [1, 2, 3, 4, 5].map((i) => submit.fields.getTextInputValue(`q${i}`)?.trim()).filter(Boolean);
                target.questions.push(...added);
                await saveConfig(client, guildId, fresh);
                return await submit.reply({
                    embeds: [box('✅ Questions added', `Added **${added.length}** question${added.length === 1 ? '' : 's'} to **${target.title}**. It now has **${target.questions.length}**.\n\nRun \`/dmapp addquestions name:${slug}\` again to add more.`, 0x57f287)],
                    ...hidden,
                });
            }
        } catch (error) {
            logger.error('[Applications] /dmapp failed:', error);
            const payload = { embeds: [box('❌ Something went wrong', String(error.message).slice(0, 500), 0xed4245)], ...hidden };
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};

// ---------------------------------------------------------------------------
// Control panel
// ---------------------------------------------------------------------------

async function openPanel(interaction) {
    const client = interaction.client;
    const guildId = interaction.guildId;
    const ownerId = interaction.user.id;
    const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const id = (n) => `dmapp-p-${sid}-${n}`;
    let selected = null;
    let confirming = false;

    const view = async () => {
        const config = await getConfig(client, guildId);
        const slugs = Object.keys(config.apps);
        if (!slugs.includes(selected)) selected = slugs[0] ?? null;
        const app = selected ? config.apps[selected] : null;

        const embed = new RichEmbed()
            .setColor(GOLD)
            .setTitle('📨 Application panel')
            .setDescription(slugs.length
                ? 'Pick an application in the menu, then use the buttons. People apply by DMing the bot `?name`.'
                : 'You have no applications yet. Press **➕ New application** to make your first one.')
            .addFields({ name: '📣 Log channel', value: config.logChannelId ? `<#${config.logChannelId}>` : '⚠️ Not set. Pick one in the last menu.', inline: true },
                { name: '🔁 Re-apply after', value: `${REAPPLY_HOURS} hours`, inline: true });
        if (app) {
            const questions = app.questions.map((q, i) => `**${i + 1}.** ${q.length > 150 ? `${q.slice(0, 147)}…` : q}`).join('\n') || '*No questions yet. Press ❓ Add questions.*';
            embed.addFields(
                { name: `${app.open === false ? '🔒' : '🟢'} ${app.title} — \`?${selected}\``, value: `${app.open === false ? 'Closed' : 'Open'} · ${app.questions.length} question${app.questions.length === 1 ? '' : 's'}`, inline: false },
                { name: '❓ Questions', value: questions.slice(0, 1024), inline: false },
            );
        }
        if (confirming) embed.addFields({ name: '⚠️ Delete this application?', value: `This deletes **${app?.title}** and its questions. Answers already sent stay in your log channel.` });

        if (confirming) {
            return { embeds: [embed], components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(id('confirm')).setLabel('Yes, delete it').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setCustomId(id('keep')).setLabel('Keep it').setEmoji('↩️').setStyle(ButtonStyle.Secondary),
            )] };
        }

        const rows = [];
        if (slugs.length) {
            rows.push(new ActionRowBuilder().addComponents(
                new StringSelectMenuBuilder().setCustomId(id('select')).setPlaceholder('Choose an application...').addOptions(slugs.slice(0, 25).map((slug) => ({
                    label: config.apps[slug].title.slice(0, 100),
                    description: `?${slug} · ${config.apps[slug].questions.length} questions · ${config.apps[slug].open === false ? 'Closed' : 'Open'}`.slice(0, 100),
                    value: slug,
                    emoji: config.apps[slug].open === false ? '🔒' : '🟢',
                    default: slug === selected,
                }))),
            ));
        }
        const none = !app;
        rows.push(new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(id('new')).setLabel('New application').setEmoji('➕').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(id('add')).setLabel('Add questions').setEmoji('❓').setStyle(ButtonStyle.Primary).setDisabled(none),
            new ButtonBuilder().setCustomId(id('remove')).setLabel('Remove question').setEmoji('➖').setStyle(ButtonStyle.Secondary).setDisabled(none || !app.questions.length),
            new ButtonBuilder().setCustomId(id('toggle')).setLabel(app?.open === false ? 'Open it' : 'Close it').setEmoji(app?.open === false ? '🔓' : '🔒').setStyle(ButtonStyle.Secondary).setDisabled(none),
            new ButtonBuilder().setCustomId(id('delete')).setLabel('Delete').setEmoji('🗑️').setStyle(ButtonStyle.Danger).setDisabled(none),
        ));
        rows.push(new ActionRowBuilder().addComponents(
            new ChannelSelectMenuBuilder().setCustomId(id('log')).setPlaceholder('📣 Set the log channel...').setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
        ));
        return { embeds: [embed], components: rows };
    };

    const response = await interaction.reply({ ...(await view()), flags: MessageFlags.Ephemeral, withResponse: true });
    const message = response?.resource?.message ?? (await interaction.fetchReply());
    const collector = message.createMessageComponentCollector({
        filter: (i) => i.customId.startsWith(`dmapp-p-${sid}-`) && i.user.id === ownerId,
        idle: 10 * 60_000,
    });

    const textInput = (customId, label, { style = TextInputStyle.Short, required = true, max = 100, placeholder } = {}) => {
        const field = new TextInputBuilder().setCustomId(customId).setLabel(label).setStyle(style).setRequired(required).setMaxLength(max);
        if (placeholder) field.setPlaceholder(placeholder);
        return new ActionRowBuilder().addComponents(field);
    };
    const ask = async (i, modal) => {
        await i.showModal(modal);
        return i.awaitModalSubmit({ time: 10 * 60_000, filter: (m) => m.customId === modal.data.custom_id && m.user.id === ownerId }).catch(() => null);
    };
    const rid = () => `dmapp-m-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

    collector.on('collect', async (i) => {
        try {
            const action = i.customId.slice(`dmapp-p-${sid}-`.length);

            if (action === 'select') { selected = i.values[0]; confirming = false; return await i.update(await view()); }
            if (action === 'log') {
                const channelId = i.values[0];
                const channel = i.guild.channels.cache.get(channelId);
                const me = channel?.permissionsFor(i.guild.members.me);
                if (!me?.has(PermissionFlagsBits.ViewChannel) || !me.has(PermissionFlagsBits.SendMessages) || !me.has(PermissionFlagsBits.EmbedLinks)) {
                    return await i.reply({ embeds: [box('❌ I can\'t post there', `I need **View Channel**, **Send Messages** and **Embed Links** in <#${channelId}>.`, 0xed4245)], flags: MessageFlags.Ephemeral });
                }
                const config = await getConfig(client, guildId);
                config.logChannelId = channelId;
                await saveConfig(client, guildId, config);
                return await i.update(await view());
            }
            if (action === 'toggle') {
                const config = await getConfig(client, guildId);
                if (config.apps[selected]) config.apps[selected].open = config.apps[selected].open === false;
                await saveConfig(client, guildId, config);
                return await i.update(await view());
            }
            if (action === 'delete') { confirming = true; return await i.update(await view()); }
            if (action === 'keep') { confirming = false; return await i.update(await view()); }
            if (action === 'confirm') {
                const config = await getConfig(client, guildId);
                delete config.apps[selected];
                await saveConfig(client, guildId, config);
                confirming = false;
                selected = null;
                return await i.update(await view());
            }

            if (action === 'new') {
                const modal = new ModalBuilder().setCustomId(rid()).setTitle('New application').addComponents(
                    textInput('name', 'Command word (letters and numbers)', { max: 20, placeholder: 'staffapply' }),
                    textInput('title', 'Display name', { max: 60, placeholder: 'Staff Application' }),
                );
                const submit = await ask(i, modal);
                if (!submit) return;
                const slug = submit.fields.getTextInputValue('name').toLowerCase().replace(/[^a-z0-9]/g, '');
                const title = submit.fields.getTextInputValue('title').trim();
                const config = await getConfig(client, guildId);
                if (slug.length < 2) return await submit.reply({ embeds: [box('❌ Bad name', 'Use letters and numbers only, like `staffapply`.', 0xed4245)], flags: MessageFlags.Ephemeral });
                if (config.apps[slug]) return await submit.reply({ embeds: [box('❌ Already exists', `\`${slug}\` already exists.`, 0xed4245)], flags: MessageFlags.Ephemeral });
                if (Object.keys(config.apps).length >= 25) return await submit.reply({ embeds: [box('❌ Too many', 'You can have up to 25 applications.', 0xed4245)], flags: MessageFlags.Ephemeral });
                config.apps[slug] = { title, questions: [], open: true, createdAt: Date.now() };
                await saveConfig(client, guildId, config);
                selected = slug;
                return await submit.update(await view());
            }

            if (action === 'add') {
                const config = await getConfig(client, guildId);
                const count = config.apps[selected]?.questions.length ?? 0;
                const modal = new ModalBuilder().setCustomId(rid()).setTitle('Add questions').addComponents(
                    ...[1, 2, 3, 4, 5].map((n) => textInput(`q${n}`, `Question ${count + n}${n === 1 ? '' : ' (optional)'}`, { style: TextInputStyle.Paragraph, required: n === 1, max: 1000 })),
                );
                const submit = await ask(i, modal);
                if (!submit) return;
                const fresh = await getConfig(client, guildId);
                const added = [1, 2, 3, 4, 5].map((n) => submit.fields.getTextInputValue(`q${n}`)?.trim()).filter(Boolean);
                if (fresh.apps[selected]) fresh.apps[selected].questions.push(...added);
                await saveConfig(client, guildId, fresh);
                return await submit.update(await view());
            }

            if (action === 'remove') {
                const modal = new ModalBuilder().setCustomId(rid()).setTitle('Remove a question').addComponents(
                    textInput('number', 'Question number to remove', { max: 3, placeholder: '1' }),
                );
                const submit = await ask(i, modal);
                if (!submit) return;
                const number = Number.parseInt(submit.fields.getTextInputValue('number'), 10);
                const config = await getConfig(client, guildId);
                const app = config.apps[selected];
                if (!app || !Number.isInteger(number) || number < 1 || number > app.questions.length) {
                    return await submit.reply({ embeds: [box('❌ No such question', `Type a number from 1 to ${app?.questions.length ?? 0}.`, 0xed4245)], flags: MessageFlags.Ephemeral });
                }
                app.questions.splice(number - 1, 1);
                await saveConfig(client, guildId, config);
                return await submit.update(await view());
            }
        } catch (error) {
            if (error?.code === 10062 || error?.code === 40060) return;
            logger.error('[Applications] panel action failed:', error);
        }
    });

    collector.on('end', () => { interaction.editReply({ components: [] }).catch(() => {}); });
}
