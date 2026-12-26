/**
 * Server-side anti-cheat.
 *
 * The server already decides movement, fire rate, ammo, damage, loot and item use, so a modified
 * client can't speed hack, teleport, shoot faster than its gun or heal from nothing. What a client
 * *does* control is the packets it sends, where it aims and when it presses buttons. This file watches
 * exactly those:
 *
 *  - packets  messages a real client never sends, and message floods (dropped before the game sees them)
 *  - aimlock  shots that land dead-center on moving targets far more often than a human manages
 *  - snap     the aim jumping a long way onto a target and the shot going off at the same moment
 *  - trigger  firing the instant a slowly moving crosshair touches a target, over and over
 *  - esp      following or hitting players hidden in bushes, smoke, under roofs or on another floor
 *  - macro    clicks spaced with machine-perfect timing
 *  - spin     shots landing on target while the aim spins round and round (a "spinbot")
 *
 * Mobile players are judged differently. Their joysticks move and aim in any direction, the aim can
 * jump across in a single frame, pushing the aim stick *is* the shot, and when the aim stick is let go
 * the aim simply follows the movement stick. So for them the snap and trigger checks are skipped, and
 * the ESP check ignores moments where the aim is just following their movement. Movement itself is
 * never judged here (the server already moves everyone), so 360 degree joystick movement is fine.
 *
 * Every check adds to a per-player suspicion score that slowly decays, so one lucky moment fades away
 * but a pattern builds up. Crossing `reportScore` logs the player with the evidence (and posts it to
 * ANTICHEAT_WEBHOOK_URL if set). Crossing `kickScore` takes several strong findings; by default it then
 * kicks them and bans their account and address (`ban.hours`: a day, then a week, then a month). The
 * game server keeps the bans (antiCheatMemory.ts) and refuses banned players a match; with a database
 * they're saved there too, so they outlast a restart and show up with the moderators' own bans.
 * Packet floods are kicked straight away (an attack on the server, not a judgement call) but not banned.
 *
 * Leaving doesn't wipe the slate: once someone's score gets high, the game server remembers their account
 * and address for a while (antiCheatMemory.ts), and their next match starts with part of it as a floor
 * the score can't decay below. The floor is always under `reportScore`, so it never reports anyone on
 * its own; it just takes less fresh evidence the second time.
 *
 * Reports name the player, account and game, never the IP: moderators can look that up through the
 * private /get_player_ip route and ban with /ban_ip or /ban_account.
 *
 * Environment variables (all optional):
 *  ANTICHEAT_ENABLED=false     turn everything off
 *  (it's also off wherever `debug.allowEditMsg` is on, i.e. dev servers and offline bot matches)
 *  ANTICHEAT_ACTION=ban        (default) kick and ban players whose score reaches kickScore
 *  ANTICHEAT_ACTION=kick       only kick them; =log only reports them
 *  ANTICHEAT_WEBHOOK_URL=...   Discord webhook for reports
 */

import { BulletDefs } from "../../../shared/defs/gameObjects/bulletDefs.ts";
import type { GunDef } from "../../../shared/defs/gameObjects/gunDefs.ts";
import type { ObstacleDef } from "../../../shared/defs/mapObjects/obstacles/obstacleDefs.ts";
import { GameObjectDefs, MapObjectDefs } from "../../../shared/defs/register.ts";
import { GameConfig } from "../../../shared/gameConfig.ts";
import * as net from "../../../shared/net/net.ts";
import { ObjectType } from "../../../shared/net/objectSerializeFns.ts";
import type { GameWsDisconnectReason } from "../../../shared/types/api.ts";
import { collider } from "../../../shared/utils/collider.ts";
import { math } from "../../../shared/utils/math.ts";
import { util } from "../../../shared/utils/util.ts";
import { v2, type Vec2 } from "../../../shared/utils/v2.ts";
import { Config } from "../config.ts";
import type { Client } from "./client.ts";
import type { Game } from "./game.ts";
import type { Player } from "./objects/player.ts";
import { NoOpSocket } from "./socket.ts";

//
// Settings
//

// the offline bot mode runs this file in a browser worker, where there is no `process`
const env: Record<string, string | undefined> = typeof process !== "undefined" && process.env
    ? process.env
    : {};

export type AntiCheatCategory = "packets" | "flood" | "aimlock" | "snap" | "trigger" | "esp" | "macro" | "spin";

export const AntiCheatSettings = {
    enabled: env.ANTICHEAT_ENABLED !== "false",
    /**
     * What happens once a player reaches kickScore: "ban" (the default) kicks them and keeps them out for a
     * while (see `ban`), "kick" only disconnects them, "log" only reports them
     */
    action: (env.ANTICHEAT_ACTION === "log" || env.ANTICHEAT_ACTION === "kick" ? env.ANTICHEAT_ACTION : "ban") as
        | "log"
        | "kick"
        | "ban",
    webhookUrl: env.ANTICHEAT_WEBHOOK_URL ?? "",

    reportScore: 50,
    kickScore: 100,
    /** suspicion lost per second, so a single odd moment doesn't follow a player all game */
    decayPerSecond: 0.15,

    /**
     * Messages per second each client may send, as a token bucket (steady rate + burst).
     * The client sends an input every frame while anything changes, so high refresh rate monitors
     * legitimately reach 240-360 a second.
     */
    rates: {
        input: { perSecond: 400, burst: 800 },
        emote: { perSecond: 5, burst: 15 },
        dropItem: { perSecond: 15, burst: 40 },
        spectate: { perSecond: 10, burst: 30 },
        other: { perSecond: 5, burst: 20 },
    },
    /** dropping more than this many messages within one second is a flood: kicked regardless of `action` */
    floodKickPerSecond: 1500,

    /** how much each finding adds to the score */
    weights: {
        packets: 20,
        flood: 0.5,
        aimlock: 40,
        snap: 30,
        trigger: 30,
        esp: 35,
        macro: 20,
        spin: 35,
    } satisfies Record<AntiCheatCategory, number>,

    aim: {
        /** shots are only judged against targets this close (world units) */
        minDist: 6,
        maxDist: 45,
        /** targets slower than this (units/s) are too easy to hit dead-center to tell anything */
        minTargetSpeed: 3,
        /** "dead-center": within this fraction of the target's radius */
        deadCenter: 0.12,
        /** shots per sample window, and the dead-center share that is flagged */
        window: 30,
        flagRatio: 0.7,
    },
    snap: {
        /** aim turned at least this much (radians) and the cursor moved this far within `withinMs` */
        minAngle: 0.7,
        minCursorMove: 8,
        withinMs: 150,
        window: 20,
        flagCount: 8,
    },
    trigger: {
        /** a shot fired this soon after the aim first touched the target counts as instant */
        instantMs: 50,
        /** only when the crosshair was drifting (turned less than this in the last 100ms), not flicking */
        maxDriftAngle: 0.26,
        window: 20,
        flagCount: 15,
    },
    esp: {
        /** a target counts as hidden once it hasn't been visible to this player for this long */
        hiddenForMs: 1500,
        /** seconds spent following hidden, moving players (within 1.5 hitboxes) to get flagged */
        trackSeconds: 4,
        trackWindowSeconds: 30,
        /** hits on hidden moving targets, out of the last `hitWindow` hits */
        hitWindow: 20,
        flagHits: 8,
        checkInterval: 0.1,
    },
    macro: {
        window: 20,
        /** spacing between clicks varying less than this (std dev / mean) is too regular for a hand */
        maxVariation: 0.03,
    },
    spin: {
        /**
         * Aim turning round this many times a second, all the same way, over the second before a shot.
         * People do spin for fun, but they don't hit anything while they're at it.
         */
        turnsPerSecond: 2,
        lookbackMs: 1000,
        /** the last moment before the shot is left out: that's where a spinbot turns onto the target */
        ignoreLastMs: 80,
        /** shots on target, and how many of them fired mid-spin get flagged */
        window: 20,
        flagCount: 6,
    },
    ban: {
        /** how long (hours) for the first ban, the second, and every one after (kicks remembered meanwhile) */
        hours: [24, 24 * 7, 24 * 30],
        reason: "Cheating (detected automatically)",
    },
    /** what a player's next match starts with, after a high score in this one */
    repeat: {
        rememberMinutes: 30,
        /** recorded once the score gets this high */
        recordScore: 25,
        /** share of their highest score that carries over, plus this much for each time they were kicked */
        carry: 0.5,
        perKick: 15,
        /** the most that carries over: under reportScore, so a floor alone never reports anyone */
        maxFloor: 45,
    },
};

/** What a game server remembers about someone between matches (see antiCheatMemory.ts). */
export interface AntiCheatPrior {
    /** the highest score they reached */
    score: number;
    /** how many times they were kicked */
    kicks: number;
}

export interface AntiCheatRecord {
    userId: string | null;
    ip: string;
    score: number;
    /** this record is for a kick */
    kicked: boolean;
}

//
// Helpers
//

/** fixed size history, oldest entries get overwritten */
class Ring<T> {
    private items: T[] = [];
    private next = 0;

    constructor(readonly size: number) {}

    push(item: T) {
        if (this.items.length < this.size) this.items.push(item);
        else this.items[this.next] = item;
        this.next = (this.next + 1) % this.size;
    }

    /** newest first */
    *newest(): Generator<T> {
        const n = this.items.length;
        for (let i = 1; i <= n; i++) {
            yield this.items[(this.next - i + n * 2) % n];
        }
    }

    latest(): T | undefined {
        if (!this.items.length) return undefined;
        return this.items[(this.next - 1 + this.items.length) % this.items.length];
    }

    clear() {
        this.items.length = 0;
        this.next = 0;
    }

    get length() {
        return this.items.length;
    }
}

/** rolling window of yes/no results */
class Tally {
    private results: boolean[] = [];

    constructor(readonly size: number) {}

    add(result: boolean) {
        this.results.push(result);
        if (this.results.length > this.size) this.results.shift();
    }

    get full() {
        return this.results.length >= this.size;
    }

    get count() {
        return this.results.reduce((a, b) => a + (b ? 1 : 0), 0);
    }

    get ratio() {
        return this.results.length ? this.count / this.results.length : 0;
    }

    clear() {
        this.results.length = 0;
    }
}

class TokenBucket {
    private tokens: number;
    private last = performance.now();

    constructor(
        readonly perSecond: number,
        readonly burst: number,
    ) {
        this.tokens = burst;
    }

    take(now: number): boolean {
        this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.perSecond);
        this.last = now;
        if (this.tokens < 1) return false;
        this.tokens--;
        return true;
    }
}

interface AimSample {
    t: number;
    angle: number;
    /** cursor position relative to the player (on mobile: how far the aim stick is pushed) */
    cursor: Vec2;
    /** mobile aim that is only pointing where the movement stick goes, not aimed on purpose */
    followsMove: boolean;
}

interface PosSample {
    t: number;
    pos: Vec2;
}

/** angle the 10 bit unit vector in InputMsg can't resolve below */
const AIM_QUANTUM = (Math.PI * 2) / 1024;

function angleOf(v: Vec2) {
    return Math.atan2(v.y, v.x);
}

function msgCategory(type: net.MsgType): keyof typeof AntiCheatSettings.rates {
    switch (type) {
        case net.MsgType.Input:
            return "input";
        case net.MsgType.Emote:
            return "emote";
        case net.MsgType.DropItem:
            return "dropItem";
        case net.MsgType.Spectate:
            return "spectate";
        default:
            return "other";
    }
}

//
// Per player state
//

/** per connection, so spectators are rate limited too */
class Connection {
    buckets = new Map<string, TokenBucket>();
    droppedThisSecond = 0;
    droppedSecondStart = 0;
    kicked = false;
}

class Suspect {
    score = 0;
    /** score per category, for the report */
    reasons: Partial<Record<AntiCheatCategory, number>> = {};
    evidence: string[] = [];
    reported = false;
    kicked = false;
    /** joined on a phone/tablet, or most of their recent input is joystick input */
    mobile = false;
    /** which of the recent inputs were joystick input */
    touchInputs = new Tally(64);
    /** carried over from earlier matches: the score doesn't decay below it */
    floor = 0;
    priorKicks = 0;

    aim = new Ring<AimSample>(128);
    lastPressAt = 0;
    lastShootHold = false;

    shots = 0;
    hits = 0;
    deadCenter = new Tally(AntiCheatSettings.aim.window);
    /** last time each target was sampled for aimlock, so one long spray isn't 30 samples */
    lastAimSample = new WeakMap<Player, number>();
    snaps = new Tally(AntiCheatSettings.snap.window);
    triggers = new Tally(AntiCheatSettings.trigger.window);
    pressTimes = new Ring<number>(AntiCheatSettings.macro.window + 1);

    /** when each enemy was last plainly visible to this player */
    lastSeen = new WeakMap<Player, number>();
    hiddenTrack = new Ring<number>(512);
    hiddenHits = new Tally(AntiCheatSettings.esp.hitWindow);
    spinShots = new Tally(AntiCheatSettings.spin.window);
    /** the highest score passed on to the game server's memory, so the same score isn't sent twice */
    recordedScore = 0;
}

//
// The system
//

export class AntiCheat {
    private suspects = new WeakMap<Player, Suspect>();
    private connections = new WeakMap<Client, Connection>();
    /** recent positions of every living player (bots too, since they're targets) */
    private history = new WeakMap<Player, Ring<PosSample>>();
    private bushCache = new WeakMap<Player, { t: number; inBush: boolean }>();
    private espTicker = 0;
    private webhookQueue: string[] = [];
    private webhookBusy = false;

    constructor(readonly game: Game) {}

    /**
     * Off wherever the debug editor is allowed (dev servers and in-browser bot matches):
     * there players can legitimately teleport, fly through walls and spawn guns.
     */
    get enabled() {
        return AntiCheatSettings.enabled && !Config.debug.allowEditMsg;
    }

    /** bots and server-made players are never judged */
    private isHuman(player: Player | undefined): player is Player {
        return !!player && !player.bot && !(player.client.socket instanceof NoOpSocket);
    }

    private suspect(player: Player): Suspect {
        let s = this.suspects.get(player);
        if (!s) {
            s = new Suspect();
            this.suspects.set(player, s);
        }
        return s;
    }

    //
    // Packets
    //

    /**
     * Called for every message from a joined client before the game acts on it.
     * Returns false to drop the message.
     */
    onMsg(client: Client, type: net.MsgType, msg: net.Msg): boolean {
        if (!this.enabled) return true;
        const player = client.player;
        if (client.socket instanceof NoOpSocket) return true;

        const now = performance.now();
        let conn = this.connections.get(client);
        if (!conn) {
            conn = new Connection();
            this.connections.set(client, conn);
        }
        if (conn.kicked) return false;

        const cat = msgCategory(type);
        let bucket = conn.buckets.get(cat);
        if (!bucket) {
            const rate = AntiCheatSettings.rates[cat];
            bucket = new TokenBucket(rate.perSecond, rate.burst);
            conn.buckets.set(cat, bucket);
        }

        if (!bucket.take(now)) {
            if (now - conn.droppedSecondStart > 1000) {
                conn.droppedSecondStart = now;
                conn.droppedThisSecond = 0;
            }
            conn.droppedThisSecond++;
            if (conn.droppedThisSecond > AntiCheatSettings.floodKickPerSecond) {
                if (player) this.flag(player, "flood", 0, `${conn.droppedThisSecond}+ ${cat} msgs/s`);
                conn.kicked = true;
                this.kick(client, player, "rate_limited", "message flood");
            } else if (player && conn.droppedThisSecond % 50 === 1) {
                // score a little for every 50 dropped, so a sticky key or lag burst doesn't add up fast
                this.flag(player, "flood", AntiCheatSettings.weights.flood * 50, `too many ${cat} msgs`);
            }
            return false;
        }

        const problem = this.validate(type, msg);
        if (problem) {
            if (player) this.flag(player, "packets", AntiCheatSettings.weights.packets, problem);
            return false;
        }

        if (type === net.MsgType.Input && player && this.isHuman(player) && !player.dead) {
            this.recordInput(player, this.suspect(player), msg as net.InputMsg, now);
        }
        return true;
    }

    /** things the real client can never send */
    private validate(type: net.MsgType, msg: net.Msg): string | undefined {
        switch (type) {
            case net.MsgType.Input: {
                const input = msg as net.InputMsg;
                // the client keeps at most 7 different inputs per message
                if (input.inputs.length > 7) return `${input.inputs.length} inputs in one msg`;
                if (new Set(input.inputs).size !== input.inputs.length) return "repeated inputs in one msg";
                for (const i of input.inputs) {
                    if (!Number.isInteger(i) || i < 0 || i >= GameConfig.Input.Count) return `unknown input ${i}`;
                }
                if (!Number.isFinite(input.toMouseLen) || !Number.isFinite(input.touchMoveLen)) {
                    return "non-finite aim length";
                }
                if (input.useItem && !GameObjectDefs.typeToDefSafe(input.useItem)) {
                    return `unknown item ${input.useItem}`;
                }
                return undefined;
            }
            case net.MsgType.Emote: {
                const emote = msg as net.EmoteMsg;
                const def = GameObjectDefs.typeToDefSafe(emote.type);
                if (!def || (def.type !== "emote" && def.type !== "ping")) return `bad emote ${emote.type}`;
                if (emote.isPing !== (def.type === "ping")) return "emote/ping mismatch";
                return undefined;
            }
            case net.MsgType.DropItem: {
                const drop = msg as net.DropItemMsg;
                if (drop.item && !GameObjectDefs.typeToDefSafe(drop.item)) return `bad drop ${drop.item}`;
                if (drop.weapIdx >= GameConfig.WeaponSlot.Count) return `bad weapon slot ${drop.weapIdx}`;
                return undefined;
            }
        }
        return undefined;
    }

    private recordInput(player: Player, s: Suspect, msg: net.InputMsg, now: number) {
        // touch clients mark every input as joystick input. Joining as mobile costs them view distance, so
        // that's trusted; otherwise it has to be most of their input (one stray touch packet would
        // otherwise switch the snap, trigger and spin checks off for the rest of the match)
        s.touchInputs.add(msg.touchMoveActive);
        s.mobile = player.isMobile || s.touchInputs.ratio >= 0.5;

        const dir = v2.normalizeSafe(msg.toMouseDir);
        const angle = angleOf(dir);
        // when the aim stick isn't held, the mobile client turns the aim to face the way they're moving
        const followsMove = s.mobile
            && msg.touchMoveActive
            && msg.touchMoveLen > 0
            && Math.abs(math.angleDiff(angle, angleOf(msg.touchMoveDir))) < 0.05;
        s.aim.push({ t: now, angle, cursor: v2.mul(dir, msg.toMouseLen), followsMove });

        // a new click (the client sends shootStart once per press)
        if (msg.shootStart && !s.lastShootHold) {
            s.lastPressAt = now;
            const prev = s.pressTimes.latest();
            s.pressTimes.push(now);
            if (prev !== undefined && now - prev < 1000) this.checkMacro(player, s);
        }
        s.lastShootHold = msg.shootHold;
    }

    //
    // Shots
    //

    /** Called once per trigger pull that actually fired (not once per shotgun pellet). */
    onShot(player: Player, gun: GunDef) {
        if (!this.enabled || !this.isHuman(player)) return;
        const s = this.suspect(player);
        const now = performance.now();
        s.shots++;

        const target = this.findTarget(player, gun);
        if (!target) return;
        const { enemy, error, radius, dist } = target;
        const norm = error / radius;

        // spin: on target while the aim was spinning round (not on mobile: circling the aim stick fires
        // all round, and some of it hits)
        if (norm <= 1 && !s.mobile) {
            const rate = this.spinRate(s);
            s.spinShots.add(rate >= AntiCheatSettings.spin.turnsPerSecond);
            if (s.spinShots.full && s.spinShots.count >= AntiCheatSettings.spin.flagCount) {
                this.flag(
                    player,
                    "spin",
                    AntiCheatSettings.weights.spin,
                    `${s.spinShots.count}/${s.spinShots.size} shots on target while the aim spun (${
                        rate.toFixed(1)
                    } turns/s just now)`,
                );
                s.spinShots.clear();
            }
        }

        // aimlock: dead-center on a moving target, once per target per 250ms
        const speed = this.speedOf(enemy, now);
        const last = s.lastAimSample.get(enemy) ?? 0;
        const deadZone = Math.max(AntiCheatSettings.aim.deadCenter * radius, AIM_QUANTUM * 0.75);
        if (
            speed >= AntiCheatSettings.aim.minTargetSpeed
            && dist >= AntiCheatSettings.aim.minDist
            && deadZone <= radius * 0.35 // otherwise the aim precision can't tell people apart
            && now - last > 250
        ) {
            s.lastAimSample.set(enemy, now);
            s.deadCenter.add(error <= deadZone);
            if (s.deadCenter.full && s.deadCenter.ratio >= AntiCheatSettings.aim.flagRatio) {
                this.flag(
                    player,
                    "aimlock",
                    AntiCheatSettings.weights.aimlock,
                    `${
                        Math.round(s.deadCenter.ratio * 100)
                    }% of ${s.deadCenter.size} shots dead-center on moving targets`,
                );
                s.deadCenter.clear();
            }
        }

        // snap: a big jump onto the target right before the shot
        // (not on mobile: a joystick flick jumps the aim anywhere in one frame, that's just how it plays)
        if (norm <= 0.35 && !s.mobile) {
            const current = s.aim.latest();
            let snapped = false;
            if (current) {
                for (const sample of s.aim.newest()) {
                    const age = current.t - sample.t;
                    if (sample === current) continue;
                    if (age > AntiCheatSettings.snap.withinMs) break;
                    if (
                        Math.abs(math.angleDiff(sample.angle, current.angle)) >= AntiCheatSettings.snap.minAngle
                        && v2.distance(sample.cursor, current.cursor) >= AntiCheatSettings.snap.minCursorMove
                    ) {
                        snapped = true;
                        break;
                    }
                }
            }
            s.snaps.add(snapped);
            if (s.snaps.full && s.snaps.count >= AntiCheatSettings.snap.flagCount) {
                this.flag(
                    player,
                    "snap",
                    AntiCheatSettings.weights.snap,
                    `${s.snaps.count}/${s.snaps.size} shots snapped onto the target`,
                );
                s.snaps.clear();
            }
        }

        // trigger: a semi-auto click the moment a drifting crosshair touches the target
        // (not on mobile: pushing the aim stick both aims and fires, so every shot is "instant")
        const fromClick = gun.fireMode !== "auto" && now - s.lastPressAt < 100;
        if (fromClick && norm <= 1 && !s.mobile) {
            const reaction = this.timeOnTarget(player, s, enemy, now);
            if (reaction !== undefined) {
                s.triggers.add(reaction <= AntiCheatSettings.trigger.instantMs);
                if (s.triggers.full && s.triggers.count >= AntiCheatSettings.trigger.flagCount) {
                    this.flag(
                        player,
                        "trigger",
                        AntiCheatSettings.weights.trigger,
                        `${s.triggers.count}/${s.triggers.size} clicks fired the instant the aim reached a target`,
                    );
                    s.triggers.clear();
                }
            }
        }
    }

    /**
     * How many times a second the aim went round, all one way, over the second before now (leaving out
     * the last moment, where a spinbot turns onto its target). 0 when there isn't enough aim to tell.
     */
    private spinRate(s: Suspect): number {
        const cfg = AntiCheatSettings.spin;
        const current = s.aim.latest();
        if (!current) return 0;
        const end = current.t - cfg.ignoreLastMs;
        const start = end - cfg.lookbackMs;
        let net = 0;
        let newer: AimSample | undefined;
        let first = end;
        let last = start;
        for (const sample of s.aim.newest()) {
            if (sample.t < start) break;
            if (sample.t <= end) {
                if (newer && newer.t <= end) net += math.angleDiff(sample.angle, newer.angle);
                first = Math.min(first, sample.t);
                last = Math.max(last, sample.t);
            }
            newer = sample;
        }
        // (most of the second has to be covered, or a few far-apart samples could add up to anything)
        const span = last - first;
        if (span < cfg.lookbackMs * 0.7) return 0;
        return Math.abs(net) / (Math.PI * 2) / (span / 1000);
    }

    /** the enemy the shot was aimed at, if the aim was on (or leading) their hitbox */
    private findTarget(player: Player, gun: GunDef) {
        const aim = angleOf(player.dir);
        const bulletSpeed = BulletDefs[gun.bulletType]?.speed ?? 100;
        const now = performance.now();

        let best: { enemy: Player; error: number; radius: number; dist: number } | undefined;
        for (const enemy of this.game.playerBarn.livingPlayers) {
            if (enemy === player || enemy.teamId === player.teamId) continue;
            if (!util.sameLayer(enemy.layer, player.layer)) continue;
            const dist = v2.distance(player.pos, enemy.pos);
            if (dist > AntiCheatSettings.aim.maxDist || dist < 1) continue;

            const radius = Math.atan2(enemy.rad, dist);
            // aimbots aim at where the target will be when the bullet arrives, people mostly at the target
            const lead = v2.add(enemy.pos, v2.mul(this.velocityOf(enemy, now), dist / bulletSpeed));
            const error = Math.min(
                Math.abs(math.angleDiff(aim, angleOf(v2.sub(enemy.pos, player.pos)))),
                Math.abs(math.angleDiff(aim, angleOf(v2.sub(lead, player.pos)))),
            );
            if (error > radius) continue;
            if (!best || error / radius < best.error / best.radius) {
                best = { enemy, error, radius, dist };
            }
        }
        return best;
    }

    /**
     * How long (ms) the crosshair had been on the target before this click,
     * or undefined when the aim was flicking rather than drifting.
     */
    private timeOnTarget(player: Player, s: Suspect, enemy: Player, now: number): number | undefined {
        const current = s.aim.latest();
        if (!current) return undefined;

        let onSince = current.t;
        for (const sample of s.aim.newest()) {
            const age = current.t - sample.t;
            if (
                age <= 100
                && Math.abs(math.angleDiff(sample.angle, current.angle)) > AntiCheatSettings.trigger.maxDriftAngle
            ) {
                return undefined; // a flick, that's the snap check's business
            }
            const enemyPos = this.posAt(enemy, sample.t) ?? enemy.pos;
            const dist = Math.max(1, v2.distance(player.pos, enemyPos));
            const error = Math.abs(math.angleDiff(sample.angle, angleOf(v2.sub(enemyPos, player.pos))));
            if (error > Math.atan2(enemy.rad, dist)) break;
            onSince = sample.t;
            if (age > 1000) break;
        }
        return now - onSince;
    }

    private checkMacro(player: Player, s: Suspect) {
        const times = [...s.pressTimes.newest()];
        if (times.length <= AntiCheatSettings.macro.window) return;
        const gaps: number[] = [];
        for (let i = 0; i < times.length - 1; i++) {
            const gap = times[i] - times[i + 1];
            if (gap > 1000) return; // not one continuous burst of clicking
            gaps.push(gap);
        }
        const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
        const variance = gaps.reduce((a, b) => a + (b - mean) ** 2, 0) / gaps.length;
        const variation = Math.sqrt(variance) / mean;
        if (variation < AntiCheatSettings.macro.maxVariation) {
            this.flag(
                player,
                "macro",
                AntiCheatSettings.weights.macro,
                `${gaps.length} clicks every ${mean.toFixed(0)}ms (±${(variation * 100).toFixed(1)}%)`,
            );
            s.pressTimes.clear();
        }
    }

    //
    // Hits
    //

    /** Called for every bullet that hits a player. */
    onBulletHit(shooter: Player | undefined, victim: Player) {
        if (!this.enabled || !this.isHuman(shooter) || shooter === victim) return;
        if (shooter.teamId === victim.teamId) return;
        const s = this.suspect(shooter);
        const now = performance.now();
        s.hits++;

        const hidden = this.isHiddenFrom(shooter, victim, now);
        const moving = this.speedOf(victim, now) > 2;
        s.hiddenHits.add(hidden && moving);
        if (s.hiddenHits.full && s.hiddenHits.count >= AntiCheatSettings.esp.flagHits) {
            this.flag(
                shooter,
                "esp",
                AntiCheatSettings.weights.esp,
                `${s.hiddenHits.count}/${s.hiddenHits.size} hits on moving players that were hidden from them`,
            );
            s.hiddenHits.clear();
        }
    }

    //
    // Every tick
    //

    update(dt: number) {
        if (!this.enabled) return;
        const now = performance.now();

        for (const player of this.game.playerBarn.livingPlayers) {
            let hist = this.history.get(player);
            if (!hist) {
                hist = new Ring<PosSample>(16);
                this.history.set(player, hist);
            }
            const last = hist.latest();
            if (!last || now - last.t >= 40) hist.push({ t: now, pos: v2.copy(player.pos) });
        }

        for (const client of this.game.clientBarn.clients) {
            const player = client.player;
            if (!player || !this.isHuman(player)) continue;
            const s = this.suspects.get(player);
            if (!s || s.score <= s.floor) continue;
            s.score = Math.max(s.floor, s.score - AntiCheatSettings.decayPerSecond * dt);
        }

        this.espTicker -= dt;
        if (this.espTicker <= 0) {
            this.espTicker = AntiCheatSettings.esp.checkInterval;
            this.checkEspTracking(now);
        }
    }

    /** players whose crosshair keeps following enemies they can't see */
    private checkEspTracking(now: number) {
        const cfg = AntiCheatSettings.esp;
        for (const client of this.game.clientBarn.clients) {
            const player = client.player;
            if (!player || player.dead || !this.isHuman(player)) continue;
            const s = this.suspect(player);
            const aim = s.aim.latest();
            // only while they're actively aiming, and not when a mobile player's aim is just
            // facing the way they run (chasing someone into a house would look like tracking them)
            if (!aim || now - aim.t > 300 || aim.followsMove) continue;

            let tracking = false;
            for (const enemy of this.game.playerBarn.livingPlayers) {
                if (enemy === player || enemy.teamId === player.teamId) continue;
                const dist = v2.distance(player.pos, enemy.pos);
                if (dist > 50) continue;
                // the client can only know about players the server sent it
                if (!client.visibleObjects.has(enemy)) continue;

                if (!this.isHiddenFrom(player, enemy, now)) continue;
                if (dist < 5 || this.speedOf(enemy, now) < 2) continue;

                const radius = Math.atan2(enemy.rad, dist);
                const error = Math.abs(math.angleDiff(aim.angle, angleOf(v2.sub(enemy.pos, player.pos))));
                if (error <= radius * 1.5) {
                    tracking = true;
                    break;
                }
            }
            if (tracking) s.hiddenTrack.push(now);

            let recent = 0;
            for (const t of s.hiddenTrack.newest()) {
                if (now - t > cfg.trackWindowSeconds * 1000) break;
                recent++;
            }
            const seconds = recent * cfg.checkInterval;
            if (seconds >= cfg.trackSeconds) {
                this.flag(
                    player,
                    "esp",
                    AntiCheatSettings.weights.esp,
                    `aim followed hidden players for ${seconds.toFixed(1)}s in ${cfg.trackWindowSeconds}s`,
                );
                s.hiddenTrack.clear();
            }
        }
    }

    //
    // Visibility
    //

    /** true when `target` is concealed from `viewer` and has been for a while */
    private isHiddenFrom(viewer: Player, target: Player, now: number): boolean {
        const s = this.suspect(viewer);
        if (!this.concealed(viewer, target, now)) {
            s.lastSeen.set(target, now);
            return false;
        }
        const seen = s.lastSeen.get(target);
        // never seen counts as hidden; just went into cover doesn't
        return seen === undefined || now - seen >= AntiCheatSettings.esp.hiddenForMs;
    }

    private concealed(viewer: Player, target: Player, now: number): boolean {
        // underground / upstairs
        if (!util.sameLayer(viewer.layer, target.layer)) return true;
        // under a roof the viewer isn't under
        if (target.indoors && !viewer.indoors) return true;
        // inside smoke
        if (target.visionObscured && v2.distance(viewer.pos, target.pos) > 4) return true;
        // in a bush the viewer isn't in
        return this.inBush(target, now) && !this.inBush(viewer, now);
    }

    private inBush(player: Player, now: number): boolean {
        const cached = this.bushCache.get(player);
        if (cached && now - cached.t < 100) return cached.inBush;

        let inBush = false;
        const objs = this.game.grid.intersectCollider(collider.createCircle(player.pos, player.rad));
        for (const obj of objs) {
            if (obj.__type !== ObjectType.Obstacle || obj.dead) continue;
            if (!util.sameLayer(obj.layer, player.layer)) continue;
            const def = MapObjectDefs.typeToDefSafe(obj.type) as ObstacleDef | undefined;
            if (def?.type !== "obstacle" || !def.isBush) continue;
            if (collider.intersectCircle(obj.collider, player.pos, player.rad * 0.25)) {
                inBush = true;
                break;
            }
        }
        this.bushCache.set(player, { t: now, inBush });
        return inBush;
    }

    //
    // Movement history
    //

    private posAt(player: Player, t: number): Vec2 | undefined {
        const hist = this.history.get(player);
        if (!hist) return undefined;
        for (const sample of hist.newest()) {
            if (sample.t <= t) return sample.pos;
        }
        return undefined;
    }

    private velocityOf(player: Player, now: number): Vec2 {
        const hist = this.history.get(player);
        if (!hist) return v2.create(0, 0);
        let older: PosSample | undefined;
        for (const sample of hist.newest()) {
            older = sample;
            if (now - sample.t >= 150) break;
        }
        if (!older || now - older.t < 20) return v2.create(0, 0);
        return v2.mul(v2.sub(player.pos, older.pos), 1000 / (now - older.t));
    }

    private speedOf(player: Player, now: number): number {
        return v2.length(this.velocityOf(player, now));
    }

    //
    // Scoring, reports and kicks
    //

    /**
     * Someone who scored high in an earlier match (in the last half hour or so) starts this one with part
     * of it as a floor (see AntiCheatSettings.repeat).
     */
    carryOver(player: Player, prior: AntiCheatPrior | undefined) {
        if (!this.enabled || !prior || !this.isHuman(player)) return;
        const cfg = AntiCheatSettings.repeat;
        const floor = Math.min(prior.score * cfg.carry + prior.kicks * cfg.perKick, cfg.maxFloor);
        if (floor <= 0) return;
        const s = this.suspect(player);
        s.floor = floor;
        s.priorKicks = prior.kicks;
        s.score = Math.max(s.score, floor);
        s.recordedScore = prior.score;
        s.evidence.push(
            `[repeat] earlier match: score ${Math.round(prior.score)}${
                prior.kicks ? `, kicked ${prior.kicks}x` : ""
            }; starts at ${Math.round(floor)}`,
        );
        this.game.logger.debug(`Anti-cheat: "${player.name}" starts at ${Math.round(floor)} (earlier matches)`);
    }

    /** tells the game server about a high score (or a kick), for their next match */
    private remember(player: Player, s: Suspect, kicked: boolean) {
        if (!kicked && (s.score < AntiCheatSettings.repeat.recordScore || s.score <= s.recordedScore + 5)) return;
        s.recordedScore = Math.max(s.recordedScore, s.score);
        this.game.recordAntiCheat({
            userId: player.client.userId,
            ip: player.client.findGameIp,
            score: s.score,
            kicked,
        });
    }

    flag(player: Player, category: AntiCheatCategory, amount: number, detail: string) {
        const s = this.suspect(player);
        // (floods are in the report but not the score: they're the network as often as a cheat, and the
        // server deals with them itself, so lag can't get anyone banned)
        if (category !== "flood") s.score += amount;
        s.reasons[category] = (s.reasons[category] ?? 0) + amount;
        s.evidence.push(`[${category}] ${detail}`);
        if (s.evidence.length > 12) s.evidence.shift();

        this.game.logger.debug(`Anti-cheat: "${player.name}" ${category} +${amount} (${detail})`);

        if (!s.reported && s.score >= AntiCheatSettings.reportScore) {
            s.reported = true;
            this.report(player, s, "suspected of cheating");
        }

        if (
            !s.kicked
            && AntiCheatSettings.action !== "log"
            && s.score >= AntiCheatSettings.kickScore
        ) {
            const ban = AntiCheatSettings.action === "ban";
            this.report(player, s, ban ? "kicked and banned" : "kicked");
            this.kick(player.client, player, ban ? "ip_banned" : "invalid_packet", category);
            this.remember(player, s, true);
        } else {
            this.remember(player, s, false);
        }
    }

    private kick(client: Client, player: Player | undefined, reason: GameWsDisconnectReason, why: string) {
        if (player) {
            const s = this.suspect(player);
            if (s.kicked) return;
            s.kicked = true;
        }
        this.game.logger.warn(`Anti-cheat: kicking "${player?.name ?? "spectator"}" (${why})`);
        client.disconnect(reason);
    }

    /** a summary of a player's record, also useful for moderation tools */
    summary(player: Player) {
        const s = this.suspects.get(player);
        if (!s) return undefined;
        return {
            name: player.name,
            userId: player.client.userId,
            score: Math.round(s.score),
            reasons: Object.fromEntries(Object.entries(s.reasons).map(([k, v]) => [k, Math.round(v)])),
            /** carried over from earlier matches */
            floor: Math.round(s.floor),
            priorKicks: s.priorKicks,
            shots: s.shots,
            hits: s.hits,
            evidence: [...s.evidence],
        };
    }

    private report(player: Player, s: Suspect, what: string) {
        const summary = this.summary(player)!;
        const reasons = Object.entries(summary.reasons).map(([k, v]) => `${k} ${v}`).join(", ");
        const header = `"${player.name}" ${what} — score ${summary.score} (${reasons})`;
        const where = `game ${this.game.id} (map ${this.game.map.mapId})${
            summary.userId ? `, account ${summary.userId}` : ""
        }, ${summary.hits}/${summary.shots} shots hit${
            summary.floor ? `, started at ${summary.floor} from earlier matches` : ""
        }${summary.priorKicks ? ` (kicked ${summary.priorKicks}x before)` : ""}`;

        this.game.logger.warn(`Anti-cheat: ${header}; ${where}\n  ${s.evidence.join("\n  ")}`);

        if (AntiCheatSettings.webhookUrl) {
            this.webhookQueue.push(
                [`**${header.replaceAll("*", "\\*")}**`, where, "```", ...s.evidence, "```"].join("\n"),
            );
            this.flushWebhook();
        }
    }

    /** one request at a time, so a burst of reports doesn't get the webhook rate limited */
    private async flushWebhook() {
        if (this.webhookBusy) return;
        this.webhookBusy = true;
        try {
            while (this.webhookQueue.length) {
                const content = this.webhookQueue.shift()!.slice(0, 1900);
                await fetch(AntiCheatSettings.webhookUrl, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ username: "Anti-cheat", content }),
                }).catch((err) => this.game.logger.warn("Anti-cheat webhook failed:", err));
                await new Promise((resolve) => setTimeout(resolve, 1000));
            }
        } finally {
            this.webhookBusy = false;
        }
    }
}
