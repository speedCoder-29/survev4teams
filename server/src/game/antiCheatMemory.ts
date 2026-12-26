import { type AntiCheatPrior, type AntiCheatRecord, AntiCheatSettings } from "./antiCheat.ts";

/** A ban the anti-cheat gave out, the way the client shows one. */
export interface AntiCheatBan {
    reason: string;
    permanent: boolean;
    /** ISO date */
    expiresIn: string;
}

interface Entry extends AntiCheatPrior {
    /** forgotten after this */
    until: number;
    /** kept out of matches until this */
    bannedUntil: number;
}

/**
 * Who scored high with the anti-cheat lately, by account and by address, kept by the game server (each match
 * runs in a process of its own, so this lives above them). Someone who cheats, gets kicked or leaves and joins
 * another match then starts that one with part of their score (see AntiCheat.carryOver), rather than a clean
 * slate. Someone kicked is banned for a while too (AntiCheatSettings.ban), longer each time, and the game
 * server refuses them a match until it's over.
 *
 * Kept in memory only: a restart forgets it (the game server saves bans to the database as well, if there is one).
 * Entries last half an hour, or half an hour past the end of a ban.
 */
export class AntiCheatMemory {
    private entries = new Map<string, Entry>();

    constructor(
        private readonly keepMs = AntiCheatSettings.repeat.rememberMinutes * 60 * 1000,
        private readonly now = () => Date.now(),
        /** ban lengths (see AntiCheatSettings.ban.hours); none: kicks don't ban */
        private readonly banHours: number[] = AntiCheatSettings.action === "ban" ? AntiCheatSettings.ban.hours : [],
    ) {}

    private keys(userId: string | null, ip: string) {
        const keys: string[] = [];
        if (userId) keys.push(`u:${userId}`);
        if (ip) keys.push(`ip:${ip}`);
        return keys;
    }

    /** everything known about this account or address (the worst of the two) */
    private lookup(userId: string | null, ip: string): Entry | undefined {
        const now = this.now();
        let out: Entry | undefined;
        for (const key of this.keys(userId, ip)) {
            const e = this.entries.get(key);
            if (!e || e.until < now) continue;
            out = out
                ? {
                    score: Math.max(out.score, e.score),
                    kicks: Math.max(out.kicks, e.kicks),
                    until: Math.max(out.until, e.until),
                    bannedUntil: Math.max(out.bannedUntil, e.bannedUntil),
                }
                : { ...e };
        }
        return out;
    }

    /** Remembers a high score or a kick. Returns the ban it led to, if it led to one. */
    record(rec: AntiCheatRecord): (AntiCheatBan & { hours: number }) | undefined {
        const now = this.now();
        this.prune(now);
        const before = this.lookup(rec.userId, rec.ip);
        const kicks = (before?.kicks ?? 0) + (rec.kicked ? 1 : 0);
        let bannedUntil = before?.bannedUntil ?? 0;
        let ban: (AntiCheatBan & { hours: number }) | undefined;
        if (rec.kicked && this.banHours.length) {
            const hours = this.banHours[Math.min(kicks, this.banHours.length) - 1];
            bannedUntil = Math.max(bannedUntil, now + hours * 60 * 60 * 1000);
            ban = { ...this.banInfo(bannedUntil), hours };
        }
        // the same person under both keys: both brought up to date
        const entry: Entry = {
            score: Math.max(before?.score ?? 0, rec.score),
            kicks,
            bannedUntil,
            until: Math.max(now, bannedUntil) + this.keepMs,
        };
        for (const key of this.keys(rec.userId, rec.ip)) this.entries.set(key, { ...entry });
        return ban;
    }

    /** what's remembered about this account or address (whichever is worse), if anything */
    priorFor(userId: string | null, ip: string): AntiCheatPrior | undefined {
        const e = this.lookup(userId, ip);
        return e && { score: e.score, kicks: e.kicks };
    }

    /** the ban on this account or address, while it lasts */
    banFor(userId: string | null, ip: string): AntiCheatBan | undefined {
        const e = this.lookup(userId, ip);
        if (!e || e.bannedUntil <= this.now()) return undefined;
        return this.banInfo(e.bannedUntil);
    }

    /** the ban on anyone in this group (a team is refused as a whole, like the ban check before a match) */
    banForAny(players: Array<{ userId: string | null; ip: string }>): AntiCheatBan | undefined {
        for (const p of players) {
            const ban = this.banFor(p.userId, p.ip);
            if (ban) return ban;
        }
        return undefined;
    }

    private banInfo(until: number): AntiCheatBan {
        return { reason: AntiCheatSettings.ban.reason, permanent: false, expiresIn: new Date(until).toISOString() };
    }

    private prune(now: number) {
        // (only now and then: a record is rare, and the map stays small)
        if (this.entries.size < 256) return;
        for (const [key, e] of this.entries) if (e.until < now) this.entries.delete(key);
    }

    get size() {
        return this.entries.size;
    }
}
