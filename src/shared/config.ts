/** Every limit and tuning number, used by both the page and the server. */
export const ROOM = {
  /** No vowels (no accidental words) and no lookalikes. */
  alphabet: 'BCDFGHJKLMNPQRSTVWXZ',
  /** A short code is the room's name followed by a secret: BCDF-GHJK. Only the first half goes to the server. */
  nameLength: 4,
  secretLength: 4,
  /** Wrong short codes before the short code is switched off. The link keeps working. */
  codeTries: 3,
  /** More people means more honest mistakes. */
  groupCodeTries: 5,
  /** How many can join a group, besides whoever opened it. Each one costs that person another upload. */
  groupGuests: 8,
  /** Devices that left a group and may come back to their old place. */
  groupRemembers: 64,
  hours: 12,
  /** How long a room stays open with nobody in it. */
  emptyMinutes: 10,
  /** How long the second device's place is kept after it drops out. */
  guestGraceSeconds: 90,
} as const;

export const RELAY = {
  /** The largest message the server passes on, in bytes. */
  maxFrame: 66_000,
  /** In a group, the host's messages start with who they're for, or from. */
  address: 2,
  maxText: 4_000,
  /** The most one room may send through the server when no direct connection is possible. */
  maxBytes: 2 * 1024 ** 3,
  /** Small messages count as this much, so tiny ones can't be used to flood. */
  leastCost: 8_192,
  perSecond: 2_000,
} as const;
/** What a sealed message of this many bytes takes from `maxBytes`. */
export const relayCost = (bytes: number): number => Math.max(bytes, RELAY.leastCost);

export const ICE_SERVERS = [{ urls: 'stun:stun.cloudflare.com:3478' }];

export const TRANSFER = {
  chunk: 60 * 1024,
  /** Files are read from disk in blocks of this many chunks. */
  chunksPerRead: 16,
  /** Sent but not yet confirmed as saved by the other side. */
  windowDirect: 16 * 1024 ** 2,
  windowRelay: 2 * 1024 ** 2,
  /** How often the receiver confirms, in bytes. */
  confirmEvery: 512 * 1024,
  filesAtOnce: 4,
  /** How long to wait for a direct connection before using the server. */
  directWait: 6_000,
  /** Longer text travels as a .txt file. */
  noteLength: 10_000,
  filesPerBundle: 5_000,
  bundles: 1_000,
  /** How many bundles, and how many texts, a group's host passes on for one guest. Eight guests leave room for the host's own. */
  carried: 100,
  nameLength: 255,
  personLength: 40,
  pathLength: 1_024,
  maxFileSize: 2 ** 44,
  /** Names something for good, so a device that was offered it before knows it again. */
  uidLength: 32,
  /** Small pictures sent along with an offer: how many of one bundle, and how big one may be, in bytes. */
  previews: 60,
  previewBytes: 30_000,
} as const;
