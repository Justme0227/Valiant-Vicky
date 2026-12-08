import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { RichEmbed } from './richEmbed.js';
import { logger } from './logger.js';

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
    if (Date.now() < readyAt) {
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
            components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`dmapp-view-${subId}`).setLabel('View answers').setEmoji('👀').setStyle(ButtonStyle.Primary),
            )],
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
