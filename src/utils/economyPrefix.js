import { buildLevelCard } from './levelCard.js';
import { ContainerBuilder, MessageFlags, SeparatorBuilder, SeparatorSpacingSize, TextDisplayBuilder } from 'discord.js';
import { COIN, ensureCoinEmoji, economyChannelBlock } from './coins.js';
import { logger } from './logger.js';
import coinsCommand from '../commands/Economy/coins.js';
import coinflipCommand from '../commands/Economy/coinflip.js';
import triviaCommand from '../commands/Economy/trivia.js';
import memoryCommand from '../commands/Economy/memory.js';
import minesCommand from '../commands/Economy/mines.js';
import blackjackCommand from '../commands/Economy/blackjack.js';
import statsCommand from '../commands/Economy/gamblingstats.js';
import dailyCommand from '../commands/Economy/daily.js';
import workCommand from '../commands/Economy/work.js';
import slotsCommand from '../commands/Economy/slots.js';
import payCommand from '../commands/Economy/pay.js';
import duelCommand from '../commands/Economy/duel.js';
import chessCommand from '../commands/Economy/chess.js';
import shopCommand from '../commands/Economy/shop.js';
import inventoryCommand from '../commands/Economy/inventory.js';
import helpCommand from '../commands/Core/help.js';
import { DIFFICULTIES } from './triviaQuestions.js';

// The short prefix for economy commands, e.g. ?bal  ?cf 100 t
export const ECONOMY_PREFIX = '?';

const SIDES = { h: 'heads', head: 'heads', heads: 'heads', t: 'tails', tail: 'tails', tails: 'tails' };

/** The `?eco` card: every economy shortcut, grouped, inside one container. */
function buildEcoCard() {
    const text = (content) => new TextDisplayBuilder().setContent(content);
    const sep = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);

    return new ContainerBuilder()
        .setAccentColor(0xf1c40f)
        .addTextDisplayComponents(text([
            `# ${COIN} Economy shortcuts`,
            'Everyone starts with **100 coins**. Every command also works as a `/slash` command; `?` is just the quick way.',
        ].join('\n')))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text([
            '### 👛 Your account',
            '`?bal [@user]` · balance',
            '`?lb` · leaderboard',
            '`?stats [@user]` · gambling stats',
            '`?inv` · your inventory',
        ].join('\n')))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text([
            '### 🎁 Earn coins',
            '`?daily` · free coins every day (100–800)',
            '`?work` · do a shift (every minute, up to 1,500 a day)',
            '`?trivia [easy/medium/hard/extreme/demon]` · answer for coins',
            '`?memory` · memory game',
        ].join('\n')))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text([
            '### 🎰 Games',
            '`?cf <amount> <h/t>` · coinflip (`?cf 232 t`, `?cf all h`)',
            '`?slots <amount>` · slot machine',
            '`?mines <amount> [mines]` · mines',
            '`?bj <amount>` · blackjack',
        ].join('\n')))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text([
            '### ⚔️ With other players',
            '`?duel @user <amount> [rps/dice/draw/horse/chess] [rounds]` · duel for coins',
            '`?chess` · chess commands, guide and Elo ratings',
            '`?pay @user <amount>` · give coins (`?give` works too)',
        ].join('\n')))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text([
            '### 🛒 Shop',
            '`?shop` · see what you can buy (roles and 🎲 rolls)',
            '`?nick <new name>` · change your nickname (needs the nickname pass)',
        ].join('\n')))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text('-# Amounts can be a number, `2k`, `half` or `all` · `?help` shows every bot command'));
}

/** The `?chess` card: how to play, ratings and the shortcuts. */
function buildChessCard() {
    const text = (content) => new TextDisplayBuilder().setContent(content);
    const sep = () => new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);

    return new ContainerBuilder()
        .setAccentColor(0xf1c40f)
        .addTextDisplayComponents(text([
            '# ♟️ Chess',
            'Play full games of chess against other members for coins, with an **Elo rating**. Every command also works as a `/slash` command.',
        ].join('\n')))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text([
            '### ⚔️ Start a game',
            '`?duel @user <amount> chess` · challenge someone (winner takes the pot, a draw returns the bets)',
            '`/duel user:@user amount:<amount> game:Chess` · the same as a slash command',
        ].join('\n')))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text([
            '### 📖 Learn',
            '`?chess guide` · a short guide that teaches chess from zero',
            'During a game press **Guide** under the board for the same help.',
        ].join('\n')))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text([
            '### 📈 Ratings',
            '`?chess rating [@user]` · Elo, rank and win/loss record',
            '`?chess lb` · the best players in this server',
        ].join('\n')))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text([
            '### 🕹️ In a game',
            '1️⃣ Pick a piece in the first menu · 2️⃣ pick its square in the second menu',
            '⌨️ **Type a move** (like `e2e4` or `Nf3`) · 🤝 **Offer draw** · 🏳️ **Resign** (press twice)',
            '⏱️ 5 minutes per move',
        ].join('\n')))
        .addSeparatorComponents(sep())
        .addTextDisplayComponents(text('-# Everyone starts at 1000 Elo · `?eco` shows the economy shortcuts'));
}

const CHESS_SUBS = { guide: 'guide', learn: 'guide', howto: 'guide', tutorial: 'guide', rating: 'rating', elo: 'rating', rank: 'rating', stats: 'rating', profile: 'rating', lb: 'leaderboard', top: 'leaderboard', leaderboard: 'leaderboard' };

const idFromMention = (text) => text?.match(/^<@!?(\d+)>$/)?.[1] ?? (/^\d{15,22}$/.test(text ?? '') ? text : null);

// Each entry builds the options for a command from the words after the alias.
const ROUTES = {
    bal: { command: coinsCommand, build: async (a, ctx) => ({ sub: 'balance', user: await ctx.user(a[0]) }) },
    lb: { command: coinsCommand, build: async () => ({ sub: 'leaderboard' }) },
    cf: {
        command: coinflipCommand,
        build: async (a) => {
            const sideWord = a.find((w) => SIDES[w.toLowerCase()]);
            const amount = a.find((w) => w !== sideWord);
            return { amount: amount ?? '', side: sideWord ? SIDES[sideWord.toLowerCase()] : null, _needs: ['amount', 'side'] };
        },
        usage: '`?cf <amount> <h/t>`, for example `?cf 100 t`',
    },
    trivia: {
        command: triviaCommand,
        build: async (a) => {
            const w = a[0]?.toLowerCase();
            const diff = w ? Object.keys(DIFFICULTIES).find((k) => k.startsWith(w)) : null;
            return { difficulty: diff ?? null };
        },
    },
    memory: { command: memoryCommand, build: async () => ({}) },
    daily: { command: dailyCommand, build: async () => ({}) },
    work: { command: workCommand, build: async () => ({}) },
    mines: {
        command: minesCommand,
        build: async (a) => ({ amount: a[0] ?? '', mines: Number.parseInt(a[1], 10) || null, _needs: ['amount'] }),
        usage: '`?mines <amount> [mines]`, for example `?mines 3000 5`',
    },
    bj: {
        command: blackjackCommand,
        build: async (a) => ({ amount: a[0] ?? '', _needs: ['amount'] }),
        usage: '`?bj <amount>`, for example `?bj 500` or `?bj all`',
    },
    slots: {
        command: slotsCommand,
        build: async (a) => ({ amount: a[0] ?? '', _needs: ['amount'] }),
        usage: '`?slots <amount>`, for example `?slots 100` or `?slots all`',
    },
    pay: {
        command: payCommand,
        build: async (a, ctx) => {
            const userWord = a.find((w) => idFromMention(w));
            const amount = a.find((w) => w !== userWord);
            return { user: await ctx.user(userWord), amount: amount ?? '', _needs: ['user', 'amount'] };
        },
        usage: '`?pay @user <amount>`, for example `?pay @Sephel 500`',
    },
    duel: {
        command: duelCommand,
        build: async (a, ctx) => {
            const userWord = a.find((w) => idFromMention(w));
            const rest = a.filter((w) => w !== userWord);
            const game = rest.find((w) => ['rps', 'dice', 'draw', 'horse', 'chess'].includes(w.toLowerCase()));
            const amount = rest[0] && rest[0].toLowerCase() !== game?.toLowerCase() ? rest[0] : null;   // the bet comes first
            const roundsWord = rest.slice(1).find((w) => /^\d{1,2}$/.test(w));
            return { user: await ctx.user(userWord), amount: amount ?? '', game: game?.toLowerCase() ?? null, rounds: roundsWord ? Number(roundsWord) : null, _needs: ['user', 'amount'] };
        },
        usage: '`?duel @user <amount> [rps/dice/draw/horse/chess] [rounds]`, for example `?duel @Sephel 500 dice 3`',
    },
    stats: { command: statsCommand, build: async (a, ctx) => ({ user: await ctx.user(a[0]) }) },
    shop: { command: shopCommand, build: async () => ({ sub: 'view' }) },
    inv: { command: inventoryCommand, build: async () => ({}) },
    help: { command: helpCommand, build: async () => ({}) },
    chess: {
        command: chessCommand,
        build: async (a, ctx) => {
            const sub = CHESS_SUBS[a[0]?.toLowerCase()] ?? 'rating';
            const userWord = a.find((w) => idFromMention(w));
            return { sub, user: await ctx.user(userWord) };
        },
    },
    nick: {
        command: shopCommand,
        build: async (a) => ({ sub: 'nickname', name: a.join(' ') || '', _needs: ['name'] }),
        usage: '`?nick <new name>` (or `?nick reset`)',
    },
    addcoins: {
        command: coinsCommand,
        build: async (a, ctx) => ({ sub: 'add', user: await ctx.user(a[0]), amount: Number.parseInt(a[1], 10) || null, _needs: ['user', 'amount'] }),
        usage: '`?addcoins @user <amount>`',
    },
    removecoins: {
        command: coinsCommand,
        build: async (a, ctx) => ({ sub: 'remove', user: await ctx.user(a[0]), amount: Number.parseInt(a[1], 10) || null, _needs: ['user', 'amount'] }),
        usage: '`?removecoins @user <amount>`',
    },
};

const ALIASES = {
    bal: 'bal', balance: 'bal', coins: 'bal', coin: 'bal', bank: 'bal', money: 'bal', wallet: 'bal',
    lb: 'lb', top: 'lb', leaderboard: 'lb', rich: 'lb', baltop: 'lb',
    cf: 'cf', coinflip: 'cf', flip: 'cf',
    trivia: 'trivia', tr: 'trivia', quiz: 'trivia',
    memory: 'memory', mem: 'memory',
    daily: 'daily', claim: 'daily',
    work: 'work', shift: 'work',
    mines: 'mines', mine: 'mines',
    bj: 'bj', blackjack: 'bj',
    slots: 'slots', slot: 'slots', spin: 'slots',
    duel: 'duel', fight: 'duel', challenge: 'duel',
    chess: 'chess', elo: 'chess',
    pay: 'pay', give: 'pay', send: 'pay', transfer: 'pay',
    stats: 'stats', gamblingstats: 'stats', gstats: 'stats',
    shop: 'shop', store: 'shop',
    inv: 'inv', inventory: 'inv', bag: 'inv',
    nick: 'nick', nickname: 'nick',
    help: 'help', commands: 'help', cmds: 'help',
    addcoins: 'addcoins', removecoins: 'removecoins',
};

// Words after ? that already do something (role words can't reuse them)
export const RESERVED_WORDS = [...Object.keys(ALIASES), 'eco', 'economy', 'coinhelp', 'level', 'lvl', 'rank', 'xp', 'ping', 'pingpanel'];

function makeInteraction(message, options) {
    let sent = null;
    const strip = (payload) => {
        const { flags, withResponse, ...rest } = typeof payload === 'string' ? { content: payload } : payload;
        if (flags && (flags & MessageFlags.IsComponentsV2)) rest.flags = MessageFlags.IsComponentsV2; // container messages need their flag
        return { rest, ephemeral: Boolean(flags) && (flags === MessageFlags.Ephemeral || (flags & MessageFlags.Ephemeral) !== 0) };
    };
    const noPing = { repliedUser: false, parse: [] };

    const interaction = {
        client: message.client,
        guild: message.guild,
        guildId: message.guild.id,
        channel: message.channel,
        user: message.author,
        member: message.member,
        memberPermissions: message.member?.permissions ?? null,
        replied: false,
        deferred: false,
        isPrefix: true,
        channelId: message.channel.id,
        options: {
            getSubcommand: () => options.sub ?? null,
            getString: (n) => (options[n] ?? null) === null ? null : String(options[n]),
            getInteger: (n) => options[n] ?? null,
            getUser: (n) => options[n] ?? null,
            getRole: (n) => options[n] ?? null,
        },
        async reply(payload) {
            const { rest, ephemeral } = strip(payload);
            interaction.replied = true;
            try {
                sent = await message.reply({ ...rest, allowedMentions: rest.allowedMentions ?? noPing });
            } catch (error) {
                logger.error('[Coins] could not reply to ? message:', error);
                await message.channel.send(`❌ I couldn't reply: ${String(error.message).slice(0, 200)}`).catch(() => {});
                throw error;
            }
            // "private" replies (errors) can't be private here, so clean them up
            if (ephemeral && !rest.components?.length) setTimeout(() => sent.delete().catch(() => {}), 8000);
            return { resource: { message: sent } };
        },
        async editReply(payload) {
            const { rest } = strip(payload);
            return sent ? sent.edit(rest) : interaction.reply(payload);
        },
        async followUp(payload) {
            const { rest } = strip(payload);
            return message.channel.send({ ...rest, allowedMentions: noPing });
        },
        async fetchReply() { return sent; },
        async deleteReply() { return sent?.delete(); },
    };
    return interaction;
}

/** Returns true when the message was an economy shortcut (so other prefix handling is skipped). */
export async function handleEconomyPrefix(message, client) {
    try {
        const content = message.content;
        if (!content.startsWith(ECONOMY_PREFIX)) return false;
        logger.info(`[Coins] ? message received: ${content.slice(0, 40)}`);
        const words = content.slice(ECONOMY_PREFIX.length).trim().split(/\s+/).filter(Boolean);
        if (!words.length) return false;

        const word = words[0].toLowerCase();

        // Economy and games only work in the economy channel (?level, ?help and non-economy words are left alone)
        const isEconomyWord = word === 'eco' || word === 'economy' || word === 'coinhelp' || word === 'chess' || (ALIASES[word] && ALIASES[word] !== 'help');
        if (isEconomyWord) {
            const blocked = economyChannelBlock(message.channel);
            if (blocked) {
                const warn = await message.reply({ content: blocked, allowedMentions: { repliedUser: false, parse: [] } }).catch(() => null);
                if (warn) setTimeout(() => warn.delete().catch(() => {}), 10000);
                return true;
            }
        }
        if (word === 'eco' || word === 'economy' || word === 'coinhelp') {
            await ensureCoinEmoji(client).catch(() => {});
            await message.reply({ components: [buildEcoCard()], flags: MessageFlags.IsComponentsV2, allowedMentions: { repliedUser: false, parse: [] } }).catch((e) => logger.error('[Coins] ?eco failed:', e));
            return true;
        }
        if (word === 'chess' && (!words[1] || ['help', 'commands', 'cmds'].includes(words[1].toLowerCase()))) {
            await message.reply({ components: [buildChessCard()], flags: MessageFlags.IsComponentsV2, allowedMentions: { repliedUser: false, parse: [] } }).catch((e) => logger.error('[Coins] ?chess failed:', e));
            return true;
        }
        if (['level', 'lvl', 'rank', 'xp'].includes(word)) {
            const id = words[1] ? idFromMention(words[1]) : message.author.id;
            const member = id ? await message.guild.members.fetch(id).catch(() => null) : null;
            if (!member) {
                await message.reply({ content: '❌ Usage: `?level [@user]`', allowedMentions: { repliedUser: false, parse: [] } }).catch(() => {});
                return true;
            }
            const card = await buildLevelCard(client, message.guild, member);
            await message.reply({ ...card, allowedMentions: { repliedUser: false, parse: [] } }).catch((e) => logger.error('[Level] ?level failed:', e));
            return true;
        }
        const key = ALIASES[word];
        if (!key) return false;
        const route = ROUTES[key];
        const args = words.slice(1);

        const ctx = {
            user: async (text) => {
                const id = idFromMention(text);
                return id ? client.users.fetch(id).catch(() => null) : null;
            },
        };
        logger.info(`[Coins] running ? command "${key}"`);
        const options = await route.build(args, ctx);
        const missing = (options._needs ?? []).filter((n) => options[n] === null || options[n] === undefined || options[n] === '');
        if (missing.length) {
            await message.reply({ content: `❌ Usage: ${route.usage}`, allowedMentions: { repliedUser: false, parse: [] } }).catch(() => {});
            return true;
        }
        const interaction = makeInteraction(message, options);
        await route.command.execute(interaction, null, client);
        return true;
    } catch (error) {
        logger.error('[Coins] economy prefix failed:', error);
        await message.channel.send(`❌ Economy error: ${String(error.message).slice(0, 200)}`).catch(() => {});
        return true;
    }
}
