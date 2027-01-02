/**
 * The Primo Victoria look of the ticket panel (banner, thumbnail, dividers) used in one channel.
 * The dropdown is the one set up in `/ticket panel`, so ticket types, emojis and questions stay the same.
 */
import {
    ActionRowBuilder, AttachmentBuilder, ContainerBuilder, MediaGalleryBuilder, MediaGalleryItemBuilder,
    MessageFlags, SectionBuilder, TextDisplayBuilder, ThumbnailBuilder,
} from 'discord.js';
import { fileURLToPath } from 'node:url';

export const PV_PANEL_CHANNEL_ID = '1519564232738340984';
const RULES_CHANNEL_ID = '1348413784833658970';
const HEADER_EMOJI = '<:Emoji_8:1582343309974708357>';
const GOLD = 0xf1c40f;

const FILES = ['ticket-banner.png', 'ticket-thumbnail.png', 'ticket-divider.png'];
const text = (content) => new TextDisplayBuilder().setContent(content);
const picture = (name) => new MediaGalleryBuilder().addItems(new MediaGalleryItemBuilder().setURL(`attachment://${name}`));

/** `rows` are the dropdown rows of the normal ticket panel. */
export function buildPvPanel(rows) {
    const container = new ContainerBuilder()
        .setAccentColor(GOLD)
        .addMediaGalleryComponents(picture(FILES[0]))
        .addSectionComponents(new SectionBuilder()
            .addTextDisplayComponents(text(`## ${HEADER_EMOJI} Support Center\nNeed help from the staff? Pick a ticket type in the menu below and a private channel opens for you.`))
            .setThumbnailAccessory(new ThumbnailBuilder().setURL(`attachment://${FILES[1]}`)))
        .addMediaGalleryComponents(picture(FILES[2]))
        .addTextDisplayComponents(text([
            '**BEFORE YOU OPEN**',
            '1. One ticket per problem',
            '2. Explain everything in your first message',
            "3. Don't ping staff, someone will reply",
            `4. Read the rules in <#${RULES_CHANNEL_ID}>`,
        ].join('\n')))
        .addActionRowComponents(...rows.map((r) => ActionRowBuilder.from(r)));
    return {
        components: [container],
        files: FILES.map((name) => new AttachmentBuilder(fileURLToPath(new URL(`../assets/${name}`, import.meta.url)), { name })),
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] },
    };
}
