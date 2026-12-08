import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { COIN, COLORS, coinEmbed, ephemeral, fmt, updateUser } from '../../utils/coins.js';

// ---- Settings (edit these) ----
const COOLDOWN_MINUTES = 5;    // wait between shifts
const DAILY_CAP = 1500;        // the most coins /work can give per 24 hours
const WINDOW_MS = 24 * 60 * 60 * 1000;

// Each job has a pay range and a few lines of flavor. {coins} is replaced with the pay.
const JOBS = [
    { name: 'Blacksmith', icon: '🔨', min: 60, max: 160, lines: ['You hammered out a sword for a passing warrior and earned {coins}.', 'You fixed a shield at the forge and were paid {coins}.'] },
    { name: 'Fisher', icon: '🎣', min: 40, max: 140, lines: ['You hauled in a huge catch at the docks and sold it for {coins}.', 'A big salmon took your bait. The market paid {coins}.'] },
    { name: 'Miner', icon: '⛏️', min: 70, max: 180, lines: ['You found a vein of silver and cashed it in for {coins}.', 'You dug deep and sold your ore for {coins}.'] },
    { name: 'Hunter', icon: '🏹', min: 50, max: 150, lines: ['You tracked down a boar and sold the meat for {coins}.', 'A clean shot dropped a stag. The butcher paid {coins}.'] },
    { name: 'Farmer', icon: '🌾', min: 30, max: 120, lines: ['You brought in the harvest and made {coins}.', 'You sold a cart of fresh vegetables for {coins}.'] },
    { name: 'Bard', icon: '🎶', min: 45, max: 170, lines: ['You sang in the tavern and the crowd tossed you {coins}.', 'Your song brought the hall to its feet. You earned {coins}.'] },
    { name: 'Guard', icon: '🛡️', min: 50, max: 130, lines: ['You watched the gates all night and were paid {coins}.', 'You caught a thief at the market and got a reward of {coins}.'] },
    { name: 'Merchant', icon: '🧺', min: 60, max: 200, lines: ['You sold rare spices to a traveler for {coins}.', 'A lucky trade put {coins} in your pocket.'] },
    { name: 'Baker', icon: '🥖', min: 30, max: 110, lines: ['Your fresh bread sold out in minutes. You made {coins}.', 'You baked honey cakes for the feast and earned {coins}.'] },
    { name: 'Explorer', icon: '🧭', min: 80, max: 220, lines: ['You found an old ruin and sold a relic for {coins}.', 'You mapped a hidden valley and were paid {coins}.'] },
];

const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

export default {
    slashOnly: true,
    data: new SlashCommandBuilder()
        .setName('work')
        .setDescription(`Do a shift for free coins (every ${COOLDOWN_MINUTES} minutes, up to ${DAILY_CAP} a day)`)
        .setDMPermission(false),

    async execute(interaction) {
        const client = interaction.client;
        try {
            const now = Date.now();
            const job = JOBS[Math.floor(Math.random() * JOBS.length)];
            const pay = rand(job.min, job.max);

            const result = await updateUser(client, interaction.guildId, interaction.user.id, (d) => {
                const readyAt = d.lastWork + COOLDOWN_MINUTES * 60_000;
                if (now < readyAt) return { noSave: true, readyAt };

                // Daily cap: 24h window starts with the first shift
                const fresh = !d.workDay.start || now - d.workDay.start >= WINDOW_MS;
                const earnedSoFar = fresh ? 0 : d.workDay.earned;
                const room = DAILY_CAP - earnedSoFar;
                if (room <= 0) return { noSave: true, capUntil: d.workDay.start + WINDOW_MS };

                const paid = Math.min(pay, room);
                d.coins += paid;
                d.lastWork = now;
                d.workDay = { earned: earnedSoFar + paid, start: fresh ? now : d.workDay.start };
                return { paid, left: DAILY_CAP - d.workDay.earned };
            });

            if (result.capUntil) {
                return await interaction.reply({
                    embeds: [coinEmbed({
                        title: '🚫 Daily work limit reached',
                        description: `You've earned the maximum of ${COIN} **${fmt(DAILY_CAP)}** coins from work today.\nYou can work again <t:${Math.ceil(result.capUntil / 1000)}:R>.`,
                        color: COLORS.lose,
                        balance: result.data.coins,
                    })],
                    flags: MessageFlags.Ephemeral,
                });
            }

            if (result.readyAt) {
                return await interaction.reply({
                    embeds: [coinEmbed({
                        title: '😴 You\'re tired',
                        description: `You can work again <t:${Math.ceil(result.readyAt / 1000)}:R>.`,
                        color: COLORS.lose,
                        balance: result.data.coins,
                    })],
                    flags: MessageFlags.Ephemeral,
                });
            }

            const line = job.lines[Math.floor(Math.random() * job.lines.length)].replace('{coins}', `${COIN} **${fmt(result.paid)}** coins`);
            const nextAt = Math.ceil((now + COOLDOWN_MINUTES * 60_000) / 1000);
            return await interaction.reply({
                embeds: [coinEmbed({
                    title: `${job.icon} ${job.name} shift`,
                    description: line,
                    color: COLORS.win,
                    balance: result.data.coins,
                    fields: [
                        { name: '⏳ Next shift', value: `<t:${nextAt}:R>`, inline: true },
                        { name: '📦 Work earnings left today', value: `${COIN} **${fmt(result.left)}** / ${fmt(DAILY_CAP)}`, inline: true },
                    ],
                })],
            });
        } catch (error) {
            logger.error('[Coins] /work failed:', error);
            const payload = ephemeral('❌ Something went wrong. Please try again.');
            return (interaction.replied || interaction.deferred ? interaction.followUp(payload) : interaction.reply(payload)).catch(() => {});
        }
    },
};
