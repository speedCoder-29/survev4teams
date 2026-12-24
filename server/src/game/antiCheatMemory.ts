import { type AntiCheatPrior, type AntiCheatRecord, AntiCheatSettings } from "./antiCheat.ts";

/**
 * Who scored high with the anti-cheat lately, by account and by address, kept by the game server (each match
 * runs in a process of its own, so this lives above them). Someone who cheats, gets kicked or leaves and joins
 * another match then starts that one with part of their score (see AntiCheat.carryOver), rather than a clean
 * slate. Kept in memory only, for half an hour or so: it's about a session of play, not a record.
 */
export class AntiCheatMemory {
    private entries = new Map<string, AntiCheatPrior & { until: number }>();

    constructor(
        private readonly keepMs = AntiCheatSettings.repeat.rememberMinutes * 60 * 1000,
        private readonly now = () => Date.now(),
    ) {}

    private keys(userId: string | null, ip: string) {
        const keys: string[] = [];
        if (userId) keys.push(`u:${userId}`);
        if (ip) keys.push(`ip:${ip}`);
        return keys;
    }

    record(rec: AntiCheatRecord) {
        const now = this.now();
        this.prune(now);
        // the same person under both keys: one entry each, both brought up to date
        const prior = this.priorFor(rec.userId, rec.ip);
        const entry = {
            score: Math.max(prior?.score ?? 0, rec.score),
            kicks: (prior?.kicks ?? 0) + (rec.kicked ? 1 : 0),
            until: now + this.keepMs,
        };
        for (const key of this.keys(rec.userId, rec.ip)) this.entries.set(key, { ...entry });
    }

    /** what's remembered about this account or address (whichever is worse), if anything */
    priorFor(userId: string | null, ip: string): AntiCheatPrior | undefined {
        const now = this.now();
        let worst: AntiCheatPrior | undefined;
        for (const key of this.keys(userId, ip)) {
            const e = this.entries.get(key);
            if (!e || e.until < now) continue;
            if (!worst || e.score + e.kicks * 100 > worst.score + worst.kicks * 100) {
                worst = { score: e.score, kicks: e.kicks };
            }
        }
        return worst;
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
