/**
 * emojiResolver.js
 * Turns what people type into Discord-ready emoji text.
 *
 *   - Unicode emojis (😀) are left untouched; they work everywhere.
 *   - Full custom emojis (<:name:id> / <a:name:id>) are kept when the bot can use them,
 *     otherwise replaced with ":name:" and reported as a warning.
 *   - Shortcodes (:name:) are converted: this server's emojis first, then common standard
 *     emojis, then the bot's application emojis, then emojis from any other server the bot is in.
 *   - Text inside `code` is never touched.
 *
 * Modals have no emoji picker/autocomplete, so typing :name: is the practical way to use
 * custom emojis from other servers there.
 */

const CUSTOM_RE = /<(a?):([A-Za-z0-9_~]{2,32}):(\d{17,21})>/g;
const SHORTCODE_RE = /:([A-Za-z0-9_+~-]{2,32}):/g;
const CODE_RE = /(```[\s\S]*?```|`[^`\n]+`)/g;

/** Common standard shortcodes (anything else can simply be pasted as an emoji). */
const STANDARD = {
    smile: '😄', grin: '😁', joy: '😂', rofl: '🤣', smiley: '😃', blush: '😊', wink: '😉', heart_eyes: '😍',
    sunglasses: '😎', thinking: '🤔', neutral_face: '😐', unamused: '😒', sob: '😭', cry: '😢', rage: '😡',
    angry: '😠', scream: '😱', skull: '💀', clown: '🤡', pleading_face: '🥺', partying_face: '🥳', star_struck: '🤩',
    eyes: '👀', wave: '👋', clap: '👏', pray: '🙏', muscle: '💪', ok_hand: '👌', thumbsup: '👍', '+1': '👍',
    thumbsdown: '👎', '-1': '👎', raised_hands: '🙌', point_right: '👉', point_left: '👈', point_up: '☝️',
    point_down: '👇', v: '✌️', handshake: '🤝', heart: '❤️', orange_heart: '🧡', yellow_heart: '💛',
    green_heart: '💚', blue_heart: '💙', purple_heart: '💜', black_heart: '🖤', white_heart: '🤍',
    broken_heart: '💔', sparkling_heart: '💖', two_hearts: '💕', fire: '🔥', sparkles: '✨', star: '⭐',
    star2: '🌟', boom: '💥', zap: '⚡', tada: '🎉', confetti_ball: '🎊', gift: '🎁', trophy: '🏆',
    first_place: '🥇', crown: '👑', gem: '💎', moneybag: '💰', rocket: '🚀', bell: '🔔', loudspeaker: '📢',
    mega: '📣', pushpin: '📌', round_pushpin: '📍', memo: '📝', pencil: '📝', book: '📖', books: '📚',
    link: '🔗', lock: '🔒', unlock: '🔓', key: '🔑', shield: '🛡️', crossed_swords: '⚔️', dagger: '🗡️',
    hammer: '🔨', wrench: '🔧', gear: '⚙️', tools: '🛠️', calendar: '📅', clock: '🕐', hourglass: '⌛',
    alarm_clock: '⏰', bulb: '💡', mag: '🔍', computer: '💻', video_game: '🎮', musical_note: '🎵',
    notes: '🎶', microphone: '🎤', headphones: '🎧', camera: '📷', art: '🎨', ticket: '🎫', tickets: '🎟️',
    envelope: '✉️', email: '📧', inbox_tray: '📥', outbox_tray: '📤', package: '📦', globe_with_meridians: '🌐',
    earth_americas: '🌎', sunny: '☀️', crescent_moon: '🌙', cloud: '☁️', rainbow: '🌈', snowflake: '❄️',
    christmas_tree: '🎄', jack_o_lantern: '🎃', rose: '🌹', cherry_blossom: '🌸', four_leaf_clover: '🍀',
    coffee: '☕', beer: '🍺', cake: '🍰', pizza: '🍕', dog: '🐶', cat: '🐱', wolf: '🐺', dragon: '🐉',
    white_check_mark: '✅', heavy_check_mark: '✔️', ballot_box_with_check: '☑️', x: '❌',
    negative_squared_cross_mark: '❎', warning: '⚠️', no_entry: '⛔', no_entry_sign: '🚫', exclamation: '❗',
    question: '❓', bangbang: '‼️', information_source: 'ℹ️', red_circle: '🔴', orange_circle: '🟠',
    yellow_circle: '🟡', green_circle: '🟢', blue_circle: '🔵', purple_circle: '🟣', black_circle: '⚫',
    white_circle: '⚪', arrow_right: '➡️', arrow_left: '⬅️', arrow_up: '⬆️', arrow_down: '⬇️',
    arrow_forward: '▶️', small_blue_diamond: '🔹', small_orange_diamond: '🔸', large_blue_diamond: '🔷',
    hundred: '💯', '100': '💯', new: '🆕', free: '🆓', up: '🆙', cool: '🆒', sos: '🆘', speech_balloon: '💬',
    thought_balloon: '💭', zzz: '💤', wave_dash: '〰️', infinity: '♾️', recycle: '♻️', triangular_flag_on_post: '🚩',
    checkered_flag: '🏁', medal: '🏅', military_medal: '🎖️', dart: '🎯', game_die: '🎲', joystick: '🕹️',
};

const formatEmoji = (e) => `<${e.animated ? 'a' : ''}:${e.name}:${e.id}>`;

let appEmojiCache = { at: 0, clientId: null, emojis: new Map() };
const guildEmojiCache = new Map(); // guildId -> { at, emojis }

/** Never let an emoji lookup hold up a button/command (Discord only waits 3 seconds). */
const withTimeout = (promise, ms = 1200) =>
    Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

/**
 * Many bots turn off the emoji cache to save memory, so guild.emojis.cache can be empty.
 * Fetch the server's emojis straight from Discord (cached here for 5 minutes).
 */
async function fetchGuildEmojis(guild, refresh) {
    if (!guild) return new Map();
    const hit = guildEmojiCache.get(guild.id);
    if (!refresh && hit && Date.now() - hit.at < 5 * 60_000) return hit.emojis;
    let emojis = guild.emojis?.cache ?? new Map();
    try {
        const fetched = await withTimeout(guild.emojis.fetch());
        if (fetched?.size !== undefined) emojis = fetched;
    } catch {
        // keep whatever is cached
    }
    guildEmojiCache.set(guild.id, { at: Date.now(), emojis });
    return emojis;
}

/**
 * Builds the lookup context once per session. Fetching application emojis is cached for 10 minutes.
 * @param {import('discord.js').Client} client
 * @param {import('discord.js').Guild|null} guild
 */
export async function createEmojiContext(client, guild, { refresh = false } = {}) {
    const fresh = Date.now() - appEmojiCache.at < 10 * 60_000 && appEmojiCache.clientId === client.user?.id;
    const appPromise = (async () => {
        if (!refresh && fresh) return;
        let emojis = appEmojiCache.emojis;
        try {
            if (client.application?.emojis?.fetch) emojis = await withTimeout(client.application.emojis.fetch());
        } catch {
            // no application emojis / slow: keep what we had
        }
        appEmojiCache = { at: Date.now(), clientId: client.user?.id, emojis };
    })();
    const [guildEmojis] = await Promise.all([fetchGuildEmojis(guild, refresh), appPromise]);
    return { client, guild, appEmojis: appEmojiCache.emojis, guildEmojis };
}

function usable(e) {
    return e && e.available !== false && e.id && e.name;
}

function lookupById(ctx, id) {
    const fromThisGuild = ctx.guildEmojis?.get?.(id);
    if (usable(fromThisGuild)) return { emoji: fromThisGuild, external: false };
    const fromGuilds = ctx.client.emojis.cache.get(id);
    if (usable(fromGuilds)) return { emoji: fromGuilds, external: fromGuilds.guild?.id !== ctx.guild?.id };
    const fromApp = ctx.appEmojis.get?.(id);
    if (usable(fromApp)) return { emoji: fromApp, external: false };
    return null;
}

function findInPool(pool, name) {
    if (!pool) return null;
    const list = [...pool.values()].filter(usable);
    return list.find((e) => e.name === name) ?? list.find((e) => e.name.toLowerCase() === name.toLowerCase()) ?? null;
}

function lookupByName(ctx, name) {
    const local = findInPool(ctx.guildEmojis, name) ?? findInPool(ctx.guild?.emojis?.cache, name);
    if (local) return { emoji: local, external: false, source: 'guild' };
    const standard = STANDARD[name.toLowerCase()];
    if (standard) return { unicode: standard };
    const app = findInPool(ctx.appEmojis, name);
    if (app) return { emoji: app, external: false, source: 'app' };
    const other = findInPool(ctx.client.emojis.cache, name);
    if (other) return { emoji: other, external: true, source: 'other' };
    return null;
}

/**
 * @param {string} text
 * @param {object} ctx           from createEmojiContext
 * @param {object} [opts]
 * @param {boolean} [opts.customAllowed=true] false where Discord can't render custom emojis (embed author/footer)
 * @param {string}  [opts.where]  label used in warnings
 * @returns {{ text: string, warnings: string[], external: boolean }}
 */
export function resolveEmojis(text, ctx, { customAllowed = true, where = '' } = {}) {
    if (!text) return { text: text ?? '', warnings: [], external: false };
    const warnings = [];
    let external = false;
    const held = [];
    const hold = (value) => `\u0000${held.push(value) - 1}\u0000`;
    const at = where ? ` (${where})` : '';

    // 1) protect code
    let out = text.replace(CODE_RE, (m) => hold(m));

    // 2) full custom emojis
    out = out.replace(CUSTOM_RE, (m, _a, name, id) => {
        const found = lookupById(ctx, id);
        if (!found) {
            warnings.push(`\`:${name}:\` isn't available to the bot (it must be in that emoji's server)${at}`);
            return hold(`:${name}:`);
        }
        if (!customAllowed) {
            warnings.push(`Custom emojis can't show in embed author/footer text, \`:${name}:\` is shown as text${at}`);
            return hold(`:${name}:`);
        }
        if (found.external) external = true;
        return hold(formatEmoji(found.emoji));
    });

    // 3) shortcodes
    out = out.replace(SHORTCODE_RE, (m, name) => {
        if (!/[A-Za-z]/.test(name) && STANDARD[name] === undefined) return m; // e.g. times like 12:30:45
        const found = lookupByName(ctx, name);
        if (!found) {
            warnings.push(`\`:${name}:\` isn't an emoji the bot can find, paste the emoji itself instead${at}`);
            return m;
        }
        if (found.unicode) return hold(found.unicode);
        if (!customAllowed) {
            warnings.push(`Custom emojis can't show in embed author/footer text, \`:${name}:\` is shown as text${at}`);
            return m;
        }
        if (found.external) external = true;
        return hold(formatEmoji(found.emoji));
    });

    // 4) restore
    out = out.replace(/\u0000(\d+)\u0000/g, (_m, i) => held[Number(i)]);
    return { text: out, warnings, external };
}

/** A few emoji names the bot can use, for help text. */
export function sampleEmojiNames(ctx, limit = 12) {
    const names = [];
    for (const pool of [ctx.guildEmojis, ctx.guild?.emojis?.cache, ctx.appEmojis, ctx.client.emojis.cache]) {
        for (const e of pool?.values?.() ?? []) {
            if (usable(e) && !names.includes(e.name)) names.push(e.name);
            if (names.length >= limit) return names;
        }
    }
    return names;
}
