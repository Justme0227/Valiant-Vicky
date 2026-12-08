import {
    ActionRowBuilder,
    ChannelType,
    MessageFlags,
    ModalBuilder,
    PermissionFlagsBits,
    SlashCommandBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';
import { logger } from '../../utils/logger.js';
import { REAPPLY_HOURS, box, getConfig, saveConfig } from '../../utils/dmApplications.js';

const MODAL_WAIT_MS = 10 * 60_000;
const nameOption = (o) => o.setName('name').setDescription('Application name (like staffapply)').setRequired(true).setAutocomplete(true);

export default {
    data: new SlashCommandBuilder()
        .setName('dmapp')
        .setDescription('Set up applications that people send by DMing the bot')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .setDMPermission(false)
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
        .addSubcommand((s) => s.setName('delete').setDescription('Delete an application').addStringOption(nameOption))
        .addSubcommand((s) => s
            .setName('logchannel')
            .setDescription('Where finished applications are posted')
            .addChannelOption((o) => o.setName('channel').setDescription('Staff log channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true)))
        .addSubcommand((s) => s.setName('list').setDescription('See all applications and their status')),

    async autocomplete(interaction) {
        try {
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

            if (sub === 'list') {
                const entries = Object.entries(config.apps);
                const lines = entries.map(([slug, app]) => `${app.open === false ? '🔒' : '🟢'} \`?${slug}\` — **${app.title}** · ${app.questions.length} question${app.questions.length === 1 ? '' : 's'}`);
                return await say('📨 Applications', `${lines.join('\n') || 'None yet. Create one with `/dmapp create`.'}\n\n📣 Log channel: ${config.logChannelId ? `<#${config.logChannelId}>` : '**not set** (use `/dmapp logchannel`)'}\n🔁 People can re-apply after ${REAPPLY_HOURS} hours.`, 0x5865f2);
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
