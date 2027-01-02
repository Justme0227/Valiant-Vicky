import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    MessageFlags,
    ModalBuilder,
    PermissionFlagsBits,
    RoleSelectMenuBuilder,
    TextInputBuilder,
    TextInputStyle,
} from 'discord.js';
import { RichEmbed } from './richEmbed.js';
import { logger } from './logger.js';
import { hasOwnerPower } from './ownerAccess.js';

// ---- Settings (edit these) ----
export const REAPPLY_HOURS = 24;          // how long someone must wait before sending the same application again
const ANSWER_WAIT_MS = 10 * 60_000;       // time to answer each question
const CONFIRM_WAIT_MS = 5 * 60_000;       // time to press Submit
const MAX_ANSWER_LENGTH = 3500;
// Everything the applicant sees uses Vicky's gold
export const GOLD = 0xf1c40f;
const COLOR = GOLD;
const GREEN = GOLD;
const RED = GOLD;
const YELLOW = GOLD;

const configKey = (guildId) => `dmapps:${guildId}`;
const subKey = (id) => `dmapp_sub:${id}`;
const lastKey = (guildId, slug, userId) => `dmapp_last:${guildId}:${slug}:${userId}`;

export const box = (title, description, color = COLOR) => new RichEmbed().setColor(color).setTitle(title).setDescription(description).setTimestamp();

// ---------------------------------------------------------------- settings

export async function getConfig(client, guildId) {
    const data = (await client.db.get(configKey(guildId)).catch(() => null)) || {};
    return { logChannelId: data.logChannelId || null, apps: data.apps && typeof data.apps === 'object' ? data.apps : {} };
}

export async function saveConfig(client, guildId, config) {
    await client.db.set(configKey(guildId), config);
}

/** The buttons under an application in the staff log. After a decision only "View answers" is left. */
export function reviewRow(subId, decided = false) {
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`dmapp-view-${subId}`).setLabel('View answers').setEmoji('👀').setStyle(ButtonStyle.Primary),
    );
    if (!decided) {
        row.addComponents(
            new ButtonBuilder().setCustomId(`dmapp-accept-${subId}`).setLabel('Accept').setEmoji('✅').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`dmapp-decline-${subId}`).setLabel('Decline').setEmoji('❌').setStyle(ButtonStyle.Danger),
        );
    }
    return row;
}

// ---------------------------------------------------------------- DM flow

const activeFlows = new Set(); // users who are in the middle of an application

async function findApplications(client, user) {
    const found = [];
    for (const guild of client.guilds.cache.values()) {
        const config = await getConfig(client, guild.id);
        if (!Object.keys(config.apps).length) continue;
        const member = guild.members.cache.get(user.id) ?? await guild.members.fetch(user.id).catch(() => null);
        if (!member) continue;
        for (const [slug, app] of Object.entries(config.apps)) found.push({ guild, config, slug, app });
    }
    return found;
}

/** Called for every DM. Starts an application when the person types something like `?staffapply` or `/staffapply`. */
export async function handleDmMessage(message, client) {
    const match = message.content.trim().match(/^[/?!]\s*([a-z0-9_-]{2,30})\s*$/i);
    if (!match || activeFlows.has(message.author.id)) return;
    const word = match[1].toLowerCase();

    const all = await findApplications(client, message.author);
    if (!all.length) return; // not in any server with applications: stay quiet

    const reply = (embed) => message.author.send({ embeds: [embed] }).catch(() => null);

    if (['apply', 'applications', 'help'].includes(word)) {
        const lines = all.map(({ guild, slug, app }) => `${app.open === false ? '🔒' : '📨'} \`?${slug}\` — **${app.title}** (${guild.name})${app.open === false ? ' · closed' : ''}`);
        return reply(box('📨 Applications you can send', lines.join('\n') + '\n\nType the command to start, for example `?' + all[0].slug + '`.'));
    }

    const matches = all.filter((x) => x.slug === word);
    if (!matches.length) {
        const names = all.map((x) => `\`?${x.slug}\``).join(', ');
        return reply(box('❓ Unknown application', `I don't have an application called \`${word}\`.\nAvailable: ${names}`, RED));
    }

    let chosen = matches[0];
    if (matches.length > 1) {
        const list = matches.map((x, i) => `**${i + 1}.** ${x.guild.name}`).join('\n');
        await reply(box('🏠 Which server?', `You can send this application to more than one server. Reply with a number:\n${list}`));
        const dm = await message.author.createDM();
        const answer = await dm.awaitMessages({ filter: (m) => m.author.id === message.author.id, max: 1, time: 60_000 }).catch(() => null);
        const index = Number(answer?.first()?.content) - 1;
        if (!Number.isInteger(index) || !matches[index]) return reply(box('⌛ Cancelled', 'No valid choice, so I cancelled it.', YELLOW));
        chosen = matches[index];
    }
    return runApplication(client, message.author, chosen);
}

async function runApplication(client, user, { guild, config, slug, app }) {
    const uid = user.id;
    const send = (embed, components = []) => user.send({ embeds: [embed], components });

    if (app.open === false) return send(box('🔒 Applications closed', `**${app.title}** isn't taking applications right now.`, RED)).catch(() => {});
    if (!config.logChannelId || !app.questions?.length) return send(box('🛠️ Not ready yet', `**${app.title}** isn't ready yet. Please try again later.`, YELLOW)).catch(() => {});

    const last = Number(await client.db.get(lastKey(guild.id, slug, uid)).catch(() => 0)) || 0;
    const readyAt = last + REAPPLY_HOURS * 3_600_000;
    // The server owner can apply as often as they like (handy for testing)
    if (Date.now() < readyAt && !hasOwnerPower(uid, guild)) {
        return send(box('⏳ Already sent', `You already sent this application. You can send it again <t:${Math.ceil(readyAt / 1000)}:R>.`, YELLOW)).catch(() => {});
    }

    activeFlows.add(uid);
    try {
        const dm = await user.createDM();
        await send(box(
            `📨 ${app.title}`,
            `**${guild.name}**\n\nI'll ask you **${app.questions.length}** question${app.questions.length === 1 ? '' : 's'}. Just type your answer as a normal message.\n\n⏱️ You have 10 minutes per question.\n🛑 Type \`cancel\` at any time to stop.`,
        ));

        const answers = [];
        for (let i = 0; i < app.questions.length; i++) {
            await send(new RichEmbed()
                .setColor(COLOR)
                .setTitle(`❓ Question ${i + 1} of ${app.questions.length}`)
                .setDescription(app.questions[i])
                .setFooter('Type your answer below • "cancel" to stop'));

            const collected = await dm.awaitMessages({ filter: (m) => m.author.id === uid, max: 1, time: ANSWER_WAIT_MS }).catch(() => null);
            const reply = collected?.first();
            if (!reply) return await send(box('⌛ Application timed out', 'You took too long, so I closed it. Start again any time.', YELLOW));
            if (reply.content.trim().toLowerCase() === 'cancel') return await send(box('🛑 Application cancelled', 'No problem. Start again any time.', YELLOW));

            let text = reply.content.trim();
            const files = [...reply.attachments.values()].map((a) => a.url);
            if (files.length) text += `${text ? '\n' : ''}${files.map((u) => `📎 ${u}`).join('\n')}`;
            if (text.length > MAX_ANSWER_LENGTH) text = `${text.slice(0, MAX_ANSWER_LENGTH)}… (cut off)`;
            answers.push({ q: app.questions[i], a: text || '*(no answer)*' });
        }

        // Confirm
        const sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`dmapp-${sid}-submit`).setLabel('Submit').setEmoji('✅').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`dmapp-${sid}-cancel`).setLabel('Cancel').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
        );
        const confirm = await send(box('📝 All done!', `You answered **${answers.length}** question${answers.length === 1 ? '' : 's'} for **${app.title}**.\nPress **Submit** to send it to the staff team.`, GREEN), [row]);
        const click = await confirm.awaitMessageComponent({ filter: (i) => i.user.id === uid, time: CONFIRM_WAIT_MS }).catch(() => null);
        if (!click) return await confirm.edit({ embeds: [box('⌛ Not submitted', 'You didn\'t press Submit in time, so nothing was sent.', YELLOW)], components: [] }).catch(() => {});
        if (click.customId.endsWith('cancel')) return await click.update({ embeds: [box('🗑️ Application deleted', 'Nothing was sent.', YELLOW)], components: [] });

        // Save + post to the staff log
        const subId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
        const submission = { id: subId, guildId: guild.id, slug, title: app.title, userId: uid, tag: user.tag ?? user.username, answers, at: Date.now() };
        const channel = guild.channels.cache.get(config.logChannelId) ?? await guild.channels.fetch(config.logChannelId).catch(() => null);
        if (!channel?.isTextBased()) {
            return await click.update({ embeds: [box('❌ Could not send', 'I couldn\'t reach the staff channel. Please tell a staff member.', RED)], components: [] });
        }
        await client.db.set(subKey(subId), submission);

        const logEmbed = new RichEmbed()
            .setColor(COLOR)
            .setTitle(`📨 New application — ${app.title}`)
            .setDescription(`<@${uid}> just sent an application.`)
            .addFields(
                { name: '👤 Applicant', value: `${user} (${user.tag ?? user.username})`, inline: true },
                { name: '🆔 User ID', value: uid, inline: true },
                { name: '📋 Questions answered', value: String(answers.length), inline: true },
                { name: '🕒 Submitted', value: `<t:${Math.floor(submission.at / 1000)}:F>`, inline: false },
            )
            .setThumbnail(user.displayAvatarURL())
            .setFooter(`Application ID: ${subId}`)
            .setTimestamp();
        await channel.send({
            embeds: [logEmbed],
            components: [reviewRow(subId)],
            allowedMentions: { parse: [] },
        });

        await client.db.set(lastKey(guild.id, slug, uid), Date.now());
        await click.update({ embeds: [box('✅ Application sent!', `Thanks! The staff team of **${guild.name}** will look at your **${app.title}** application soon.`, GREEN)], components: [] });
    } catch (error) {
        logger.error('[Applications] DM flow failed:', error);
        await send(box('❌ Something went wrong', 'Your application was not sent. Please try again later.', RED)).catch(() => {});
    } finally {
        activeFlows.delete(uid);
    }
}

// ---------------------------------------------------------------- viewing answers (staff)

export async function viewAnswers(interaction) {
    const subId = interaction.customId.slice('dmapp-view-'.length);
    const ephemeral = { flags: MessageFlags.Ephemeral };

    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        return interaction.reply({ embeds: [box('🔒 Staff only', 'Only staff can read applications.', RED)], ...ephemeral });
    }
    const submission = await interaction.client.db.get(subKey(subId)).catch(() => null);
    if (!submission) {
        return interaction.reply({ embeds: [box('❌ Not found', 'That application is no longer saved.', RED)], ...ephemeral });
    }

    // Split the answers over as many embeds as needed
    const blocks = submission.answers.map((x, i) => `**${i + 1}. ${x.q}**\n${x.a}`);
    const pages = [];
    let current = '';
    for (const block of blocks) {
        const piece = block.length > 3900 ? `${block.slice(0, 3897)}…` : block;
        if ((current + '\n\n' + piece).length > 3900 && current) { pages.push(current); current = piece; } else current = current ? `${current}\n\n${piece}` : piece;
    }
    if (current) pages.push(current);

    const embeds = pages.map((text, i) => new RichEmbed()
        .setColor(COLOR)
        .setTitle(i === 0 ? `📋 ${submission.tag}'s application — ${submission.title}` : `📋 Answers (continued ${i + 1}/${pages.length})`)
        .setDescription(text)
        .setFooter(`Application ID: ${submission.id}`)
        .setTimestamp(submission.at));

    await interaction.reply({ embeds: embeds.slice(0, 10), ...ephemeral, allowedMentions: { parse: [] } });
    for (let i = 10; i < embeds.length; i += 10) {
        await interaction.followUp({ embeds: embeds.slice(i, i + 10), ...ephemeral, allowedMentions: { parse: [] } });
    }
}


// ---------------------------------------------------------------- accepting / declining (staff)

const REVIEW_WAIT_MS = 5 * 60_000;
const reviewing = new Set(); // applications being decided right now (stops double clicks)
const hidden = { flags: MessageFlags.Ephemeral };
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

async function loadForReview(interaction, prefix) {
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        await interaction.reply({ embeds: [box('🔒 Staff only', 'Only staff can accept or decline applications.', RED)], ...hidden });
        return null;
    }
    const subId = interaction.customId.slice(prefix.length);
    const submission = await interaction.client.db.get(subKey(subId)).catch(() => null);
    if (!submission) {
        await interaction.reply({ embeds: [box('❌ Not found', 'That application is no longer saved.', RED)], ...hidden });
        return null;
    }
    if (submission.status) {
        await interaction.reply({ embeds: [box('ℹ️ Already answered', `This application was already **${submission.status}** by <@${submission.reviewerId}>.`, YELLOW)], ...hidden, allowedMentions: { parse: [] } });
        return null;
    }
    return submission;
}

/** Shows the modal and waits for it. Returns the submitted modal (or null if staff ignored it). */
async function askMessage(trigger, { title, label, placeholder, required }) {
    const modalId = `dmapp-m-${newId()}`;
    const modal = new ModalBuilder().setCustomId(modalId).setTitle(title).addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('text')
                .setLabel(label)
                .setPlaceholder(placeholder)
                .setStyle(TextInputStyle.Paragraph)
                .setRequired(required)
                .setMaxLength(1000),
        ),
    );
    await trigger.showModal(modal);
    return trigger.awaitModalSubmit({
        time: REVIEW_WAIT_MS,
        filter: (i) => i.customId === modalId && i.user.id === trigger.user.id,
    }).catch(() => null);
}

/** Saves the decision, gives the role, DMs the applicant and updates the log post. */
async function decide({ button, submit, subId, accepted, text, roleId }) {
    const client = button.client;
    if (reviewing.has(subId)) {
        return submit.reply({ embeds: [box('⏳ One moment', 'Someone is already answering this application.', YELLOW)], ...hidden });
    }
    reviewing.add(subId);
    try {
        const submission = await client.db.get(subKey(subId)).catch(() => null);
        if (!submission) return await submit.reply({ embeds: [box('❌ Not found', 'That application is no longer saved.', RED)], ...hidden });
        if (submission.status) {
            return await submit.reply({ embeds: [box('ℹ️ Already answered', `This application was already **${submission.status}**.`, YELLOW)], ...hidden });
        }
        await submit.deferReply(hidden);

        const guild = button.guild;
        const notes = [];
        let givenRole = null;

        if (accepted && roleId) {
            const role = guild.roles.cache.get(roleId) ?? await guild.roles.fetch(roleId).catch(() => null);
            const me = guild.members.me;
            const member = await guild.members.fetch(submission.userId).catch(() => null);
            if (!role) notes.push('⚠️ That role no longer exists, so no role was given.');
            else if (!member) notes.push('⚠️ They are no longer in the server, so no role was given.');
            else if (!me.permissions.has(PermissionFlagsBits.ManageRoles)) notes.push('⚠️ I need the **Manage Roles** permission to give roles.');
            else if (role.managed || role.id === guild.id || role.position >= me.roles.highest.position) notes.push(`⚠️ I can't give ${role} (it's above my highest role). Move my role higher in Server Settings → Roles.`);
            else {
                try {
                    await member.roles.add(role, `Application "${submission.title}" accepted by ${button.user.tag ?? button.user.username}`);
                    givenRole = role;
                } catch (error) {
                    logger.error('[Applications] giving role failed:', error);
                    notes.push(`⚠️ Discord wouldn't let me give ${role}.`);
                }
            }
        }

        // Message to the applicant
        const message = text || (accepted ? 'Congratulations! Your application was accepted.' : 'Unfortunately your application was not accepted this time.');
        const dm = new RichEmbed()
            .setColor(GOLD)
            .setTitle(accepted ? '🎉 Application accepted!' : '❌ Application declined')
            .setDescription(message)
            .addFields(
                { name: '📋 Application', value: submission.title, inline: true },
                { name: '🏠 Server', value: guild.name, inline: true },
                ...(givenRole ? [{ name: '🎖️ Role', value: givenRole.name, inline: true }] : []),
            )
            .setTimestamp();
        const applicant = await client.users.fetch(submission.userId).catch(() => null);
        const delivered = applicant ? await applicant.send({ embeds: [dm] }).then(() => true).catch(() => false) : false;
        if (!delivered) notes.push('⚠️ I couldn\'t DM them (their DMs are closed), so they didn\'t get the message.');

        // Save
        submission.status = accepted ? 'accepted' : 'declined';
        submission.reviewerId = button.user.id;
        submission.reviewedAt = Date.now();
        submission.reply = message;
        submission.roleId = givenRole?.id ?? null;
        await client.db.set(subKey(subId), submission);

        // Update the log post
        const old = button.message.embeds[0];
        const updated = (old ? new RichEmbed(old.toJSON()) : new RichEmbed())
            .setColor(accepted ? 0x57f287 : 0xed4245)
            .setTitle(`${accepted ? '✅ Accepted' : '❌ Declined'} — ${submission.title}`)
            .addFields(
                { name: accepted ? '✅ Accepted by' : '❌ Declined by', value: `${button.user} · <t:${Math.floor(Date.now() / 1000)}:R>`, inline: false },
                ...(givenRole ? [{ name: '🎖️ Role given', value: `${givenRole}`, inline: true }] : []),
                { name: accepted ? '💬 Message sent' : '📝 Reason', value: message.slice(0, 1000), inline: false },
            );
        await button.message.edit({ embeds: [updated], components: [reviewRow(subId, true)], allowedMentions: { parse: [] } }).catch((e) => logger.error('[Applications] log edit failed:', e));

        const summary = [
            `${accepted ? 'Accepted' : 'Declined'} **${submission.tag}**'s ${submission.title} application.`,
            givenRole ? `🎖️ Gave them ${givenRole}.` : null,
            delivered ? '📨 They got your message in their DMs.' : null,
            ...notes,
        ].filter(Boolean).join('\n');
        await submit.editReply({ embeds: [box(accepted ? '✅ Done' : '❌ Done', summary, GOLD)], allowedMentions: { parse: [] } });
    } finally {
        reviewing.delete(subId);
    }
}

export async function startDecline(interaction) {
    const submission = await loadForReview(interaction, 'dmapp-decline-');
    if (!submission) return;
    const submit = await askMessage(interaction, {
        title: 'Decline application',
        label: 'Reason (sent to the applicant)',
        placeholder: 'Tell them why, for example: we need more activity first.',
        required: true,
    });
    if (!submit) return;
    await decide({ button: interaction, submit, subId: submission.id, accepted: false, text: submit.fields.getTextInputValue('text').trim() });
}

export async function startAccept(interaction) {
    const submission = await loadForReview(interaction, 'dmapp-accept-');
    if (!submission) return;

    // The role saved on the application (/dmapp role) is already picked; staff can change it or remove it.
    const config = await getConfig(interaction.client, interaction.guildId);
    let roleId = config.apps[submission.slug]?.roleId ?? null;
    if (roleId && !interaction.guild.roles.cache.has(roleId)) roleId = null;

    const sid = newId();
    const select = new RoleSelectMenuBuilder()
        .setCustomId(`dmapp-ar-${sid}-role`)
        .setPlaceholder('Role to give (optional)')
        .setMinValues(0)
        .setMaxValues(1);
    if (roleId) select.setDefaultRoles(roleId);
    const go = new ButtonBuilder().setCustomId(`dmapp-ar-${sid}-go`).setLabel('Continue').setEmoji('✅').setStyle(ButtonStyle.Success);

    const response = await interaction.reply({
        embeds: [box('✅ Accept application', `Accepting **${submission.tag}**'s **${submission.title}** application.\n\n🎖️ Choose the role they should get (or clear it for no role), then press **Continue** to write your message to them.`, GOLD)],
        components: [new ActionRowBuilder().addComponents(select), new ActionRowBuilder().addComponents(go)],
        withResponse: true,
        ...hidden,
    });
    const picker = response.resource.message;
    const collector = picker.createMessageComponentCollector({ time: REVIEW_WAIT_MS, filter: (i) => i.user.id === interaction.user.id });

    collector.on('collect', async (i) => {
        try {
            if (i.isRoleSelectMenu()) {
                roleId = i.values[0] ?? null;
                return await i.deferUpdate();
            }
            collector.stop('continue');
            const submit = await askMessage(i, {
                title: 'Accept application',
                label: 'Message to the applicant (optional)',
                placeholder: 'Leave empty for a default congratulations message.',
                required: false,
            });
            if (!submit) return;
            await decide({ button: interaction, submit, subId: submission.id, accepted: true, text: submit.fields.getTextInputValue('text').trim(), roleId });
            interaction.deleteReply().catch(() => {});
        } catch (error) {
            if (![10062, 40060].includes(error.code)) logger.error('[Applications] accept failed:', error);
        }
    });
    collector.on('end', (_c, reason) => {
        if (reason === 'time') interaction.deleteReply().catch(() => {});
    });
}
