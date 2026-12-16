import { AttachmentBuilder } from 'discord.js';
import { isBotOwner } from '../config/bot.js';
import { RichEmbed } from './richEmbed.js';

/*
 * The look of giveaways.
 *
 * The owner designs ONE default look (the "template") with /giveawaystyle. Every giveaway copies that look when
 * it is created (so changing the template later does not change giveaways that are already running).
 * People the owner picks as "editors" may change the look of their own giveaway in /gcreate.
 *
 * Images are stored inside the template itself (base64), so they keep working even if the original is deleted.
 */

export const GOLD = 0xf1c40f;
export const ASSET_KEYS = ['image', 'thumbnail', 'authorIcon', 'footerIcon', 'video'];
const ASSET_FILE = { image: 'gw-image', thumbnail: 'gw-thumb', authorIcon: 'gw-author', footerIcon: 'gw-footer', video: 'gw-video' };
export const MAX_ASSET_BYTES = 5 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 6 * 1024 * 1024;
export const VIDEO_EXT = /\.(mp4|mov|webm|m4v)$/i;
export const MAX_FIELDS = 5;

export const DEFAULT_TEMPLATE = {
    title: '{prize}',
    description: 'Press the button below to enter!',
    color: GOLD,
    authorName: '',
    footer: '',
    showTimestamp: true,
    buttonLabel: 'Enter',
    fields: [],
    requirementLines: [],
    requiredRoleIds: [],
    minDays: 0,
    minMessages: 0,
    animationSeconds: 60,
    claimLabel: 'Claim Prize',
    claimMessage: 'Open a ticket in the tickets channel and tell staff you won this giveaway.',
    ticketChannelId: null,
    editors: { users: [], roles: [] },
    assets: {},
};

const templateKey = (guildId) => `gwtemplate:${guildId}`;

export async function getTemplate(client, guildId) {
    let stored = null;
    try { stored = await client.db.get(templateKey(guildId), null); } catch { /* use defaults */ }
    const t = stored && typeof stored === 'object' ? stored : {};
    return {
        ...DEFAULT_TEMPLATE,
        ...t,
        fields: Array.isArray(t.fields) ? t.fields : [],
        requirementLines: Array.isArray(t.requirementLines) ? t.requirementLines : [],
        requiredRoleIds: Array.isArray(t.requiredRoleIds) ? t.requiredRoleIds : [],
        editors: { users: t.editors?.users ?? [], roles: t.editors?.roles ?? [] },
        assets: t.assets && typeof t.assets === 'object' ? t.assets : {},
    };
}

export async function saveTemplate(client, guildId, template) {
    await client.db.set(templateKey(guildId), template);
    return template;
}

/** Bot owners and the server owner design the template and pick the editors. */
export function isTemplateOwner(guild, userId) {
    return isBotOwner(userId) || guild?.ownerId === userId;
}

/** May this member change the look of their own giveaway? */
export function canCustomizeLook(template, guild, member) {
    if (isTemplateOwner(guild, member.id)) return true;
    if (template.editors.users.includes(member.id)) return true;
    return member.roles?.cache?.some((r) => template.editors.roles.includes(r.id)) ?? false;
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

const assetName = (key, ext) => `${ASSET_FILE[key]}.${ext || 'png'}`;

/** Files to attach to a new giveaway message: the template images, unless `overrides` has its own ({ buffer, ext }). */
export function buildAssetFiles(template, overrides = {}) {
    const files = [];
    const names = {};
    for (const key of ASSET_KEYS) {
        const own = overrides[key];
        const stored = template.assets?.[key];
        if (own?.buffer) {
            const name = assetName(key, own.ext);
            files.push(new AttachmentBuilder(own.buffer, { name }));
            names[key] = name;
        } else if (stored?.b64) {
            const name = assetName(key, stored.ext);
            files.push(new AttachmentBuilder(Buffer.from(stored.b64, 'base64'), { name }));
            names[key] = name;
        }
    }
    return { files, names };
}

// ---------------------------------------------------------------------------
// Look (a copy of the template that a giveaway keeps)
// ---------------------------------------------------------------------------

export function makeLook(template, overrides = {}, assetNames = {}) {
    const pick = (key) => (overrides[key] !== undefined && overrides[key] !== null ? overrides[key] : template[key]);
    return {
        title: pick('title'),
        description: pick('description'),
        color: pick('color'),
        authorName: pick('authorName'),
        footer: pick('footer'),
        showTimestamp: template.showTimestamp,
        buttonLabel: template.buttonLabel,
        claimLabel: template.claimLabel,
        fields: template.fields,
        requirementLines: overrides.requirementLines ?? template.requirementLines,
        assets: assetNames,
    };
}

const DEFAULT_LOOK = makeLook(DEFAULT_TEMPLATE);

/** The requirements as lines of text (the written ones plus the ones the bot checks). */
export function requirementText(giveaway) {
    const lines = [...(giveaway.look?.requirementLines ?? [])];
    const req = giveaway.requirements ?? {};
    if (req.roleIds?.length) lines.push(`Must have ${req.roleIds.length > 1 ? 'one of these roles' : 'the role'}: ${req.roleIds.map((id) => `<@&${id}>`).join(' ')}`);
    if (req.minDays > 0) lines.push(`Must be in the server for at least ${req.minDays} day${req.minDays === 1 ? '' : 's'}`);
    if (req.minMessages > 0) lines.push(`Send at least ${req.minMessages} message${req.minMessages === 1 ? '' : 's'}${req.messageChannelId ? ` in <#${req.messageChannelId}>` : ''} while the giveaway is running`);
    return lines.map((l) => `• ${l}`).join('\n');
}

function expand(text, giveaway, winners = []) {
    const endsAt = giveaway.endsAt || giveaway.endTime;
    const map = {
        prize: giveaway.prize,
        host: `<@${giveaway.hostId}>`,
        winners: String(giveaway.winnerCount ?? 1),
        entries: String(giveaway.participants?.length ?? 0),
        ends: endsAt ? `<t:${Math.floor(endsAt / 1000)}:R>` : '',
        winner: winners.length ? winners.map((id) => `<@${id}>`).join(', ') : '',
        requirements: requirementText(giveaway),
    };
    return String(text ?? '').replace(/\{(prize|host|winners|entries|ends|winner|requirements)\}/g, (_, k) => map[k] ?? '');
}

/**
 * The giveaway message.
 * status: 'active' | 'ended' | 'reroll' | 'drawing'.  opts.thumbnail / opts.description are used by the animation.
 */
export function renderGiveawayEmbed(giveaway, status, winners = [], opts = {}) {
    const look = giveaway.look ?? DEFAULT_LOOK;
    const att = (key) => (look.assets?.[key] ? `attachment://${look.assets[key]}` : null);
    const ended = status === 'ended' || status === 'reroll';
    const reqs = requirementText(giveaway);
    const rawDescription = look.description ?? '';
    const embed = new RichEmbed().setColor(Number.isInteger(look.color) ? look.color : GOLD);

    embed.setTitle(expand(look.title || '{prize}', giveaway, winners).slice(0, 256));

    let description;
    if (opts.description) description = opts.description;
    else if (ended) {
        description = winners.length
            ? `🎉 **Winner${winners.length > 1 ? 's' : ''}:** ${winners.map((id) => `<@${id}>`).join(', ')}\n\n🏆 If you won, press **${look.claimLabel ?? 'Claim Prize'}** below.`
            : '😢 The giveaway ended with no valid entries.';
        if (status === 'reroll') description = `🔄 Rerolled!\n${description}`;
    } else description = expand(rawDescription, giveaway);
    embed.setDescription(description.slice(0, 4000));

    if (look.authorName) embed.setAuthor({ name: expand(look.authorName, giveaway, winners).slice(0, 256), iconURL: att('authorIcon') ?? undefined });

    for (const f of look.fields ?? []) {
        const name = expand(f.name, giveaway, winners).slice(0, 256);
        const value = expand(f.value, giveaway, winners).slice(0, 1024);
        if (name && value) embed.addFields({ name, value, inline: Boolean(f.inline) });
    }
    if (reqs && !/\{requirements\}/.test(rawDescription) && !opts.description) embed.addFields({ name: '📋 Requirements', value: reqs.slice(0, 1024) });

    const entries = String(giveaway.participants?.length ?? 0);
    embed.addFields(
        { name: '👤 Hosted by', value: `<@${giveaway.hostId}>`, inline: true },
        { name: '🏆 Winners', value: String(giveaway.winnerCount ?? 1), inline: true },
        { name: '👥 Entries', value: entries, inline: true },
    );
    if (status === 'active') {
        const endsAt = giveaway.endsAt || giveaway.endTime;
        embed.addFields({ name: '⏰ Ends', value: `<t:${Math.floor(endsAt / 1000)}:R>`, inline: false });
    }
    const claims = Object.keys(giveaway.claims ?? {}).filter((id) => (giveaway.winnerIds ?? []).includes(id));
    if (ended && claims.length) embed.addFields({ name: '✅ Claimed by', value: claims.map((id) => `<@${id}>`).join(', ').slice(0, 1024) });

    const avatar = opts.thumbnail ?? (ended && giveaway.winnerAvatar && !giveaway.rerolledAt ? giveaway.winnerAvatar : null);
    if (avatar) embed.setThumbnail(avatar);
    else if (att('thumbnail')) embed.setThumbnail(att('thumbnail'));
    if (att('image')) embed.setImage(att('image'));

    if (look.footer || att('footerIcon')) embed.setFooter({ text: (expand(look.footer, giveaway, winners) || '​').slice(0, 2048), iconURL: att('footerIcon') ?? undefined });
    if (look.showTimestamp) embed.setTimestamp();
    return embed;
}
