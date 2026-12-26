import { expect, test } from "vitest";
import { cleanSettings } from "../../client/src/host/hostSession.ts";
import { OfflineBotManager } from "../../client/src/offline/offlineBots.ts";
import { aimDelayAt, PROB_RULES, probAt, type ProbRule } from "../../client/src/offline/probabilityBots.ts";
import type { Player } from "../../server/src/game/objects/player.ts";
import type { GunDef } from "../../shared/defs/gameObjects/gunDefs.ts";
import { GameObjectDefs } from "../../shared/defs/register.ts";
import { GameConfig, TeamMode } from "../../shared/gameConfig.ts";
import { v2 } from "../../shared/utils/v2.ts";
import { createGame } from "./gameTestHelpers.ts";
import "./testHelpers.ts";

const { WeaponSlot } = GameConfig;

function place(player: Player, x: number, y: number) {
    v2.set(player.pos, v2.create(x, y));
    player.game.grid.updateObject(player);
    player.setDirty();
}

test("Probability rules: the spec's chances at level 4-5, good play more likely and mistakes less likely higher up", () => {
    for (const [rule, { p, trend }] of Object.entries(PROB_RULES) as Array<[ProbRule, { p: number; trend: number }]>) {
        expect(probAt(rule, 4.5)).toBeCloseTo(p, 6);
        const low = probAt(rule, 1);
        const high = probAt(rule, 10);
        expect(low).toBeGreaterThan(0);
        expect(high).toBeLessThan(1);
        if (trend > 0) expect(high).toBeGreaterThan(low);
        else if (trend < 0) expect(high).toBeLessThan(low);
        else expect(high).toBe(low);
    }
    expect(probAt("cover", 4.5)).toBeCloseTo(0.5);
    expect(aimDelayAt(1)).toBeCloseTo(0.3);
    expect(aimDelayAt(5)).toBeCloseTo(0.15);
    expect(aimDelayAt(10)).toBeCloseTo(0.01);
});

test("Probability bots go into melee at close range as often as the melee matrix says", () => {
    const game = createGame(TeamMode.Solo, "test_normal");
    const bots = new OfflineBotManager(game, 5);
    bots.probability = true;
    bots.addBot("Prob", 5, { style: "balanced" });
    const bot = bots.bots[0] as any;
    const p: Player = bot.player;
    p.bot = true;
    expect(bot.prob).toBeDefined();
    p.weaponManager.setWeapon(WeaponSlot.Melee, "machete", 0);
    p.weaponManager.setWeapon(WeaponSlot.Primary, "mp5", 30);
    p.invManager.set("9mm", 120);
    const enemy = game.playerBarn.addTestPlayer({});
    const cx = game.map.width / 2;
    const cy = game.map.height / 2;
    place(p, cx, cy);
    place(enemy, cx + 3, cy);
    bot.target = enemy;
    bot.targetVisible = true;
    bot.retreating = false;

    const rate = (n: number) => {
        let yes = 0;
        for (let i = 0; i < n; i++) {
            bot.prob.melee = undefined;
            if (bot.prob.wantsMelee()) yes++;
        }
        return yes / n;
    };
    const n = 4000;
    // ammo in the gun, a melee weapon in hand
    expect(rate(n)).toBeCloseTo(probAt("meleeAmmoWithMelee", 5), 1);
    // the gun's empty (ammo left in the backpack)
    p.weapons[WeaponSlot.Primary].ammo = 0;
    expect(rate(n)).toBeCloseTo(probAt("meleeEmptyWithMelee", 5), 1);
    // only fists, gun empty
    p.weaponManager.setWeapon(WeaponSlot.Melee, "fists", 0);
    expect(rate(n)).toBeCloseTo(probAt("meleeEmptyFists", 5), 1);
});

test("Probability bots aim where the target was a moment ago: far behind at level 1, nearly on them at level 10", () => {
    const lag = (level: number) => {
        const game = createGame(TeamMode.Solo, "test_normal");
        const bots = new OfflineBotManager(game, level);
        bots.probability = true;
        bots.addBot("Prob", level, { style: "balanced" });
        const bot = bots.bots[0] as any;
        const p: Player = bot.player;
        p.bot = true;
        const enemy = game.playerBarn.addTestPlayer({});
        enemy.damage = () => {};
        const cx = game.map.width / 2;
        const cy = game.map.height / 2;
        place(p, cx, cy);
        const dt = 1 / 30;
        let err = 0;
        let n = 0;
        for (let t = 0; t < 2; t += dt) {
            // running across in front of them at 10 units a second
            place(enemy, cx + 15, cy - 10 + t * 10);
            enemy.moveVel = v2.create(0, 10);
            bots.update(dt);
            game.update(dt);
            // (a level 1 bot takes a while to notice anyone: this is only about the aim once it has)
            bot.target = enemy;
            bot.prob.update(0);
            if (t < 0.8) continue;
            // (every shot aimed true, leading the right way, for this)
            Object.assign(bot.prob, { aimTrue: true, aimRollAt: Infinity, leadWrong: false, leadRollAt: Infinity });
            bot.target = enemy;
            const point = bot.prob.aimPoint(enemy, undefined);
            err += v2.distance(point, enemy.pos);
            n++;
        }
        return err / n;
    };
    expect(lag(1)).toBeGreaterThan(2.4);
    expect(lag(10)).toBeLessThan(0.4);
});

test("Probability bots miss about a quarter of their aim on purpose", () => {
    const game = createGame(TeamMode.Solo, "test_normal");
    const bots = new OfflineBotManager(game, 5);
    bots.probability = true;
    bots.addBot("Prob", 5, { style: "balanced" });
    const bot = bots.bots[0] as any;
    const enemy = game.playerBarn.addTestPlayer({});
    const gun = GameObjectDefs.typeToDefSafe("mosin") as GunDef;
    place(bot.player, 100, 100);
    place(enemy, 120, 100);
    let off = 0;
    const n = 2000;
    for (let i = 0; i < n; i++) {
        bot.prob.aimRollAt = 0;
        bot.prob.update(0);
        const point = bot.prob.aimPoint(enemy, gun);
        if (v2.distance(point, enemy.pos) > enemy.rad) off++;
    }
    expect(off / n).toBeGreaterThan(0.2);
    expect(off / n).toBeLessThan(0.3);
});

test("Probability bots back off sideways from heavy melee damage (when the roll says so)", () => {
    const game = createGame(TeamMode.Solo, "test_normal");
    const bots = new OfflineBotManager(game, 5);
    bots.probability = true;
    bots.addBot("Prob", 5, { style: "balanced" });
    const bot = bots.bots[0] as any;
    const p: Player = bot.player;
    const enemy = game.playerBarn.addTestPlayer({});
    enemy.weaponManager.setCurWeapIndex(WeaponSlot.Melee);
    place(p, 100, 100);
    place(enemy, 102, 100);
    bot.prob.roll = () => true;
    bot.prob.update(1 / 30);
    expect(bot.prob.kiteUntil).toBe(0);
    // two big hits from them in quick succession
    for (const hit of [16, 16]) {
        p.health -= hit;
        p.lastDamagedBy = enemy;
        bot.prob.update(1 / 30);
    }
    expect(bot.prob.kiteUntil).toBeGreaterThan(bot.comms.time);
    const dir = v2.create(1, 0);
    const move = bot.prob.meleeMove(enemy, dir, 2, 2.5);
    expect(v2.dot(move, dir)).toBeLessThan(0);
});

test("Bots join over time like people do instead of all at once, and the rest of a party joins the same squad", () => {
    const game = createGame(TeamMode.Squad, "test_normal");
    game.playerBarn.addTestPlayer({});
    const bots = new OfflineBotManager(game, 5);
    bots.queueBots(40);
    bots.admit(0);
    const atStart = bots.bots.length;
    expect(atStart).toBeGreaterThan(0);
    expect(atStart).toBeLessThan(25);
    for (let t = 0; t < 10; t += 0.5) bots.admit(0.5);
    const after10 = bots.bots.length;
    expect(after10).toBeGreaterThan(atStart);
    expect(after10).toBeLessThan(40);
    for (let t = 10; t < 45; t += 0.5) bots.admit(0.5);
    expect(bots.bots.length).toBe(40);
    expect(bots.arriving).toBe(0);

    // a party of four arriving together: one squad
    const solo = new OfflineBotManager(game, 5);
    solo.queueParty(0, ["A", "B", "C", "D"].map((name) => ({ name, level: 5 })));
    solo.admit(0);
    const groups = new Set(solo.bots.map((b) => b.player.groupId));
    expect(solo.bots.length).toBe(4);
    expect(groups.size).toBe(1);
});

test("A match of probability bots plays out: they find each other and fight", () => {
    const game = createGame(TeamMode.Solo, "test_normal");
    const bots = new OfflineBotManager(game, 5);
    bots.probability = true;
    bots.addBots(16);
    for (const b of bots.bots) b.player.bot = true;
    expect(bots.bots.every((b) => !!b.prob)).toBe(true);
    const dt = 1 / 30;
    for (let t = 0; t < 40 && !game.over; t += dt) {
        bots.update(dt);
        game.update(dt);
    }
    const hurt = bots.bots.filter((b) => b.player.dead || b.player.health < 100).length;
    expect(hurt).toBeGreaterThan(2);
});

test("Hosting keeps the custom bots and probability bots settings", () => {
    expect(cleanSettings({}).customBots).toBe(false);
    expect(cleanSettings({}).probability).toBe(false);
    const s = cleanSettings({ customBots: true, probability: true });
    expect(s.customBots).toBe(true);
    expect(s.probability).toBe(true);
});
