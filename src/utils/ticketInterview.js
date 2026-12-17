/**
 * ticketInterview.js
 * After a ticket opens, the bot asks the questions the owner set up, one by one in the ticket channel.
 * It reads the member's answers and writes them into the first "Ticket Questions" embed.
 */
import { RichEmbed } from './richEmbed.js';
import { logger } from './logger.js';

const trunc = (s, n) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s);

function summaryEmbed(questions, answers, doneText) {
    const embed = new RichEmbed()
        .setColor(0xf1c40f)
        .setTitle('📝 Ticket Questions')
        .setDescription(doneText ?? 'Please answer the questions below. Your answers show up here.');
    embed.addFields(questions.map((q, n) => ({
        name: trunc(`${n + 1}. ${q.text}`, 256),
        value: answers[n] !== undefined ? trunc(answers[n] || '—', 700) : (n === answers.length ? '*Waiting for an answer…*' : '*Not asked yet*'),
        inline: false,
    })));
    return embed;
}

function readAnswer(message) {
    const parts = [];
    if (message.content?.trim()) parts.push(message.content.trim());
    for (const a of message.attachments?.values?.() ?? []) parts.push(a.url);
    return parts.join('\n') || '—';
}

/**
 * @param {object} opts
 * @param {import('discord.js').TextChannel} opts.channel the ticket channel
 * @param {import('discord.js').GuildMember} opts.member who opened it
 * @param {{ pingUser?: boolean, pingStaff?: boolean, timeoutMin?: number, questions: {text:string, enabled:boolean}[] }} opts.interview
 * @param {string|null} opts.staffRoleId
 */
export async function runTicketInterview({ channel, member, interview, staffRoleId }) {
    const questions = (interview.questions ?? []).filter((q) => q.enabled !== false && q.text).slice(0, 10);
    if (!questions.length) return;
    const timeoutMs = Math.min(Math.max(Number(interview.timeoutMin) || 10, 1), 60) * 60_000;
    const mention = interview.pingUser === false ? undefined : member.toString();
    const answers = [];

    // Wait until the member says something in the ticket first, then start asking.
    const hello = await channel.awaitMessages({
        filter: (m) => m.author.id === member.id && !m.author.bot,
        max: 1,
        time: 30 * 60_000,
    }).catch(() => null);
    if (!hello?.size) return;

    const summary = await channel.send({ content: mention, embeds: [summaryEmbed(questions, answers)] });

    for (let n = 0; n < questions.length; n++) {
        const ask = await channel.send({
            content: mention,
            embeds: [new RichEmbed().setColor(0xf1c40f).setTitle(`❓ Question ${n + 1} of ${questions.length}`).setDescription(questions[n].text)],
        });

        const got = await channel.awaitMessages({
            filter: (m) => m.author.id === member.id && !m.author.bot,
            max: 1,
            time: timeoutMs,
        }).catch(() => null);
        const reply = got?.first();

        if (!reply) {
            await ask.edit({ embeds: [new RichEmbed().setColor(0x95a5a6).setTitle(`❓ Question ${n + 1} of ${questions.length}`).setDescription(`${questions[n].text}\n\n*No answer, so the rest of the questions were skipped.*`)] }).catch(() => {});
            await summary.edit({ embeds: [summaryEmbed(questions, answers, 'The member did not answer in time, so the remaining questions were skipped.')] }).catch(() => {});
            return;
        }

        answers.push(readAnswer(reply));
        await summary.edit({ embeds: [summaryEmbed(questions, answers)] }).catch((error) => logger.warn(`[TicketInterview] could not update the answers embed: ${error.message}`));
    }

    await summary.edit({ embeds: [summaryEmbed(questions, answers, '✅ All questions answered. Staff will read this and get back to you.')] }).catch(() => {});
    const staff = interview.pingStaff !== false && staffRoleId ? `<@&${staffRoleId}>` : '';
    await channel.send({
        content: staff || undefined,
        embeds: [new RichEmbed().setColor(0x2ecc71).setDescription(`✅ Thanks ${member}, you answered everything. Please wait, staff will be with you shortly.`)],
    }).catch(() => {});
}
