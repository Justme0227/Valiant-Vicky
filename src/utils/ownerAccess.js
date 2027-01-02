// Gives the bot owner everything the server owner and administrators can do inside the bot.
// Discord's own limits still apply (the bot cannot act on roles above its own).
import { Events } from 'discord.js';
import { isBotOwner } from '../config/bot.js';

/** True for the bot owner and for the server owner. */
export const hasOwnerPower = (userId, guild) => isBotOwner(userId) || guild?.ownerId === userId;

const allow = (real) => new Proxy(real, {
  get(target, prop) {
    if (prop === 'has') return () => true;
    if (prop === 'missing') return () => [];
    const value = target[prop];
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

/**
 * Makes the permission checks on this ONE interaction or message answer "yes".
 * It works on a copy of the member, so the saved member is never changed.
 */
export function giveFullAccess(source) {
  try {
    if (source.memberPermissions) Object.defineProperty(source, 'memberPermissions', { value: allow(source.memberPermissions), configurable: true });
    const member = source.member;
    if (member?.permissions?.has) {
      const copy = Object.create(member);
      Object.defineProperty(copy, 'permissions', { value: allow(member.permissions), configurable: true });
      Object.defineProperty(source, 'member', { value: copy, configurable: true });
    }
  } catch { /* the command still runs, it may just do its own check */ }
}

/** Must run before any other listener, so call it when the client is created. */
export function installOwnerAccess(client) {
  client.prependListener(Events.InteractionCreate, (i) => { if (isBotOwner(i.user?.id)) giveFullAccess(i); });
  client.prependListener(Events.MessageCreate, (m) => { if (m.guild && isBotOwner(m.author?.id)) giveFullAccess(m); });
}
