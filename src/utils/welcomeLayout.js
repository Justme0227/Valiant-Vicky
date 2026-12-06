/**
 * welcomeLayout.js
 * Single source of truth for the welcome message:
 *   - default layout + field limits
 *   - placeholder formatting
 *   - persistent banner storage (disk)
 *   - the Components V2 container builder (used by BOTH the live join message and the editor preview)
 */
import {
    AttachmentBuilder,
    ContainerBuilder,
    MediaGalleryBuilder,
    MediaGalleryItemBuilder,
    MessageFlags,
    SectionBuilder,
    SeparatorBuilder,
    SeparatorSpacingSize,
    TextDisplayBuilder,
    ThumbnailBuilder,
    escapeMarkdown,
} from 'discord.js';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Where uploaded banners are stored. Override with WELCOME_IMAGE_DIR (e.g. a mounted volume). */
export const WELCOME_IMAGE_DIR = process.env.WELCOME_IMAGE_DIR
    ? path.resolve(process.env.WELCOME_IMAGE_DIR)
    : path.resolve(__dirname, '../../data/welcome-images');

export const CARD_FILE_NAME = 'welcome-card.png';

// ---------------------------------------------------------------------------
// Layout defaults & limits
// ---------------------------------------------------------------------------

/** Every editable piece of text. Empty string = that piece is hidden. */
export const DEFAULT_LAYOUT = Object.freeze({
    title: '## 👋 ❙ WELCOME',
    userInfo: '> -# **User:** {user}\n> -# **User-ID:** {userId}',
    sectionHeading: '## QUICK OVERVIEW',
    sectionBody: '> - Read the rules\n> - Grab your roles\n> - Say hi in chat',
    notice: '-# ⚠️ Take a moment to look around and get settled in!',
    cardTitle: '{displayName}',
    cardSubtitle: '@{username}',
    cardButton: 'WELCOME',
});

export const DEFAULT_MESSAGE = '';

export const LIMITS = Object.freeze({
    title: 100,
    userInfo: 300,
    message: 1000,
    sectionHeading: 100,
    sectionBody: 1000,
    notice: 300,
    cardTitle: 64,
    cardSubtitle: 64,
    cardButton: 20,
});

export const PLACEHOLDER_HELP = '{user} {username} {displayName} {userId} {server} {memberCount}';

/** Merges a stored (possibly partial / legacy) layout with the defaults. */
export function resolveLayout(stored) {
    const layout = { ...DEFAULT_LAYOUT };
    if (stored && typeof stored === 'object') {
        for (const key of Object.keys(DEFAULT_LAYOUT)) {
            if (typeof stored[key] === 'string') layout[key] = stored[key];
        }
    }
    return layout;
}

// ---------------------------------------------------------------------------
// Placeholders
// ---------------------------------------------------------------------------

/**
 * Replaces placeholders. Compatible with the old {user} {username} {server} {memberCount}.
 * @param {string} text
 * @param {import('discord.js').GuildMember} member
 * @param {{ markdown?: boolean }} [opts] markdown=true escapes names for Discord text, false for the image
 */
export function applyPlaceholders(text, member, { markdown = true } = {}) {
    if (!text) return '';
    const esc = (v) => (markdown ? escapeMarkdown(String(v ?? '')) : String(v ?? ''));
    const user = member.user ?? member;
    const guild = member.guild;
    const values = {
        user: markdown ? `<@${user.id}>` : `@${user.username}`,
        username: esc(user.username),
        displayname: esc(member.displayName ?? user.globalName ?? user.username),
        userid: user.id,
        tag: esc(user.tag ?? user.username),
        server: esc(guild?.name ?? ''),
        membercount: String(guild?.memberCount ?? ''),
    };
    return text.replace(/\{(\w+)\}/g, (match, key) => values[key.toLowerCase()] ?? match);
}

// ---------------------------------------------------------------------------
// Banner storage (persistent — never relies on expiring Discord CDN links)
// ---------------------------------------------------------------------------

/** Writes the banner atomically and returns the stored file name (saved in the DB). */
export async function saveBannerImage(guildId, buffer, ext = 'jpg') {
    await mkdir(WELCOME_IMAGE_DIR, { recursive: true });
    const safeExt = /^(jpe?g|png|webp|gif)$/i.test(ext) ? ext.toLowerCase() : 'jpg';
    // Unique name, so the previous banner stays valid until the DB update succeeds.
    const fileName = `${guildId}-${Date.now()}.${safeExt}`;
    const finalPath = path.join(WELCOME_IMAGE_DIR, fileName);
    const tmpPath = `${finalPath}.${process.pid}.tmp`;
    await writeFile(tmpPath, buffer);
    await rename(tmpPath, finalPath);
    return fileName;
}

export async function deleteBannerImage(fileName) {
    if (!fileName) return;
    try {
        await unlink(path.join(WELCOME_IMAGE_DIR, path.basename(fileName)));
    } catch (error) {
        if (error.code !== 'ENOENT') logger.warn(`[Welcome] Could not delete banner ${fileName}: ${error.message}`);
    }
}

/**
 * Loads the configured banner for a guild config.
 * Priority: legacy/dashboard URL (welcomeImage) → stored file (welcomeImageFile).
 * The editor clears welcomeImage when it saves a file, so whichever was set last wins.
 */
export async function loadBannerForConfig(config) {
    if (!config) return null;
    if (config.welcomeImage && /^https?:\/\//i.test(config.welcomeImage)) {
        try {
            const res = await fetch(config.welcomeImage, { signal: AbortSignal.timeout(8000) });
            if (res.ok) return Buffer.from(await res.arrayBuffer());
        } catch (error) {
            logger.warn(`[Welcome] Could not fetch welcome image URL: ${error.message}`);
        }
    }
    // Saved in the database: survives Railway redeploys/restarts.
    if (config.welcomeImageData) {
        try {
            const buf = Buffer.from(config.welcomeImageData, 'base64');
            if (buf.length) return buf;
        } catch (error) {
            logger.warn(`[Welcome] Stored banner data unreadable: ${error.message}`);
        }
    }
    // Old setups: a file on disk (gets wiped on redeploy unless a volume is mounted).
    if (config.welcomeImageFile) {
        try {
            return await readFile(path.join(WELCOME_IMAGE_DIR, path.basename(config.welcomeImageFile)));
        } catch (error) {
            logger.warn(`[Welcome] Stored banner ${config.welcomeImageFile} missing (re-upload it with /welcome setup to store it in the database): ${error.message}`);
        }
    }
    return null;
}

async function fetchAvatar(member) {
    const url = (member.user ?? member).displayAvatarURL({ extension: 'png', forceStatic: true, size: 256 });
    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (res.ok) return Buffer.from(await res.arrayBuffer());
    } catch {
        /* handled below */
    }
    return null;
}

// ---------------------------------------------------------------------------
// Components V2 builder
// ---------------------------------------------------------------------------

/** Loads the card renderer lazily so the bot still works (with a fallback card) if canvas is missing. */
let rendererPromise;
function getRenderer() {
    rendererPromise ??= import('./welcomeCard.js').catch((error) => {
        logger.warn(`[Welcome] @napi-rs/canvas unavailable, using fallback profile section: ${error.message}`);
        return null;
    });
    return rendererPromise;
}

/**
 * Builds the full welcome message payload.
 * @param {object} params
 * @param {import('discord.js').GuildMember} params.member
 * @param {object}  params.layout   resolved layout (see resolveLayout)
 * @param {string}  [params.message] intro text (welcomeMessage)
 * @param {Buffer|null} [params.banner] banner image bytes
 * @param {boolean} [params.ping]   actually notify the member
 * @returns {Promise<import('discord.js').BaseMessageOptions & { flags: number }>}
 */
export async function buildWelcomePayload({ member, layout, message = '', banner = null, ping = false }) {
    const fmt = (t) => applyPlaceholders(t, member).trim();
    const container = new ContainerBuilder();

    const separator = () =>
        new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);

    // 1) header: title, user info, intro text
    const header = [fmt(layout.title), fmt(layout.userInfo)].filter(Boolean).join('\n');
    const intro = fmt(message);
    const headerBlock = [header, intro].filter(Boolean).join('\n\n');

    // 2) section: heading, body, notice
    const sectionBlock = [
        [fmt(layout.sectionHeading), fmt(layout.sectionBody)].filter(Boolean).join('\n'),
        fmt(layout.notice),
    ].filter(Boolean).join('\n');

    const blocks = [headerBlock, sectionBlock].filter(Boolean);
    blocks.forEach((content, i) => {
        if (i > 0) container.addSeparatorComponents(separator());
        container.addTextDisplayComponents(new TextDisplayBuilder().setContent(content.slice(0, 3800)));
    });

    // 3) profile card
    const files = [];
    const renderer = await getRenderer();
    const cardTitle = applyPlaceholders(layout.cardTitle, member, { markdown: false }).trim();
    const cardSubtitle = applyPlaceholders(layout.cardSubtitle, member, { markdown: false }).trim();

    if (blocks.length) container.addSeparatorComponents(separator());

    let cardRendered = false;
    if (renderer) {
        try {
            const png = await renderer.renderWelcomeCard({
                avatar: await fetchAvatar(member),
                background: banner,
                title: cardTitle,
                subtitle: cardSubtitle,
                buttonLabel: layout.cardButton.trim(),
            });
            files.push(new AttachmentBuilder(png, { name: CARD_FILE_NAME, description: `Welcome card for ${cardTitle}` }));
            container.addMediaGalleryComponents(
                new MediaGalleryBuilder().addItems(
                    new MediaGalleryItemBuilder().setURL(`attachment://${CARD_FILE_NAME}`).setDescription(`Welcome ${cardTitle}`),
                ),
            );
            cardRendered = true;
        } catch (error) {
            logger.warn(`[Welcome] Card render failed, using fallback: ${error.message}`);
        }
    }

    if (!cardRendered) {
        // Fallback: native section with avatar thumbnail (+ banner below if configured)
        const user = member.user ?? member;
        const lines = [`### ${escapeMarkdown(cardTitle || user.username)}`];
        if (cardSubtitle) lines.push(`-# ${escapeMarkdown(cardSubtitle)}`);
        if (layout.cardButton.trim()) lines.push(`\`${layout.cardButton.trim()}\``);
        container.addSectionComponents(
            new SectionBuilder()
                .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')))
                .setThumbnailAccessory(new ThumbnailBuilder().setURL(user.displayAvatarURL({ size: 256 }))),
        );
        if (banner) {
            files.push(new AttachmentBuilder(banner, { name: 'welcome-banner.jpg' }));
            container.addMediaGalleryComponents(
                new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL('attachment://welcome-banner.jpg')),
            );
        }
    }

    return {
        components: [container],
        files,
        flags: MessageFlags.IsComponentsV2,
        // Mentions still render as blue @names; only the member is pinged, and only when enabled.
        allowedMentions: { parse: [], users: ping ? [(member.user ?? member).id] : [] },
    };
}

/**
 * Sends the welcome message for a member that just joined. Call this from guildMemberAdd.
 * @returns {Promise<boolean>} whether a message was sent
 */
export async function sendWelcomeMessage(member, config) {
    if (!config?.enabled || !config.channelId) return false;
    const channel = member.guild.channels.cache.get(config.channelId)
        ?? (await member.guild.channels.fetch(config.channelId).catch(() => null));
    if (!channel?.isTextBased()) {
        logger.warn(`[Welcome] Channel ${config.channelId} not found for guild ${member.guild.id}`);
        return false;
    }

    const payload = await buildWelcomePayload({
        member,
        layout: resolveLayout(config.welcomeLayout),
        message: config.welcomeMessage ?? DEFAULT_MESSAGE,
        banner: await loadBannerForConfig(config),
        ping: Boolean(config.welcomePing),
    });
    await channel.send(payload);
    return true;
}
