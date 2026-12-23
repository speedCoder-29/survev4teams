import { afterEach, describe, expect, test, vi } from "vitest";
import type { Loot } from "../../server/src/game/objects/loot.ts";
import { MapObjectDefs } from "../../shared/defs/register.ts";
import { GameConfig, TeamMode } from "../../shared/gameConfig.ts";
import { v2 } from "../../shared/utils/v2.ts";
import { createGame } from "./gameTestHelpers.ts";
import "./testHelpers.ts";

afterEach(() => {
    vi.restoreAllMocks();
});

function dropLoot(game: ReturnType<typeof createGame>, type: string, pos = v2.create(0, 0)): Loot {
    game.lootBarn.addLoot(type, pos, 0, 1, { noSideAmmo: true });
    return game.lootBarn.loots.findLast((l) => l.type === type && !l.destroyed)!;
}

function gunSlot(player: { weapons: Array<{ type: string }> }, type: string) {
    return player.weapons.findIndex((w) => w.type === type);
}

describe(".22 ammo", () => {
    test("iP1 is locked to whoever picked it up first and their team", () => {
        const game = createGame(TeamMode.Squad, "test_normal");
        const groupA = game.playerBarn.addGroup(false);
        const owner = game.playerBarn.addTestPlayer({ group: groupA });
        const teammate = game.playerBarn.addTestPlayer({ group: groupA });
        const enemy = game.playerBarn.addTestPlayer({});

        owner.pickupLoot(dropLoot(game, "ip1", owner.pos));
        const slot = gunSlot(owner, "ip1");
        expect(slot).toBeGreaterThanOrEqual(0);
        expect(owner.weapons[slot].smartLockKey).toBe(owner.smartLockKey());
        // the gun comes with its RFID watch
        expect(owner.hasPerk("rfid_watch")).toBe(true);

        owner.weaponManager.dropGun(slot);
        expect(owner.hasPerk("rfid_watch")).toBe(false);
        const dropped = game.lootBarn.loots.findLast((l) => l.type === "ip1" && !l.destroyed)!;
        expect(dropped.smartLockKey).toBe(owner.smartLockKey());

        // someone from another squad can't take it
        enemy.pickupTicker = 0;
        enemy.pickupLoot(dropped);
        expect(gunSlot(enemy, "ip1")).toBe(-1);
        expect(dropped.destroyed).toBe(false);

        // a teammate can, and it stays locked to the squad
        teammate.pickupTicker = 0;
        teammate.pickupLoot(dropped);
        const tSlot = gunSlot(teammate, "ip1");
        expect(tSlot).toBeGreaterThanOrEqual(0);
        expect(teammate.weapons[tSlot].smartLockKey).toBe(owner.smartLockKey());
    });

    test("other guns aren't locked", () => {
        const game = createGame(TeamMode.Solo, "test_normal");
        const a = game.playerBarn.addTestPlayer({});
        const b = game.playerBarn.addTestPlayer({});
        a.pickupLoot(dropLoot(game, "fiveseven", a.pos));
        const slot = gunSlot(a, "fiveseven");
        a.weaponManager.dropGun(slot);
        const dropped = game.lootBarn.loots.findLast((l) => l.type === "fiveseven" && !l.destroyed)!;
        expect(dropped.smartLockKey).toBe("");
        b.pickupLoot(dropped);
        expect(gunSlot(b, "fiveseven")).toBeGreaterThanOrEqual(0);
    });

    function fireAtStone(bulletType: string, weapon: string) {
        const game = createGame(TeamMode.Solo, "test_normal");
        const shooter = game.playerBarn.addTestPlayer({});
        // a stone off to the side; the round comes in from its right and should bounce back right
        const stonePos = v2.add(shooter.pos, v2.create(-30, 0));
        const stone = game.map.genObstacle("stone_01", stonePos, 0, 0, 1);
        const def = MapObjectDefs.typeToDef(stone.type, "obstacle");
        expect(def.reflectBullets).toBeFalsy();
        game.bulletBarn.fireBullet({
            bulletType,
            gameSourceType: weapon,
            pos: v2.add(stone.pos, v2.create(12, 0)),
            dir: v2.create(-1, 0),
            layer: 0,
            damageMult: 1,
            damageType: GameConfig.DamageType.Player,
            playerId: shooter.__id,
        });
        for (let i = 0; i < 20; i++) game.bulletBarn.update(0.03);
        // bullets aren't recycled in tests (nothing is sent to clients), so every bounce is still in the pool
        return game.bulletBarn.bullets.filter((b) => b.reflectCount > 0);
    }

    test(".22 bullets can ricochet off obstacles that don't normally reflect bullets", () => {
        // ricochet roll always succeeds
        vi.spyOn(Math, "random").mockReturnValue(0);
        const bounces = fireAtStone("bullet_hdm", "hdm");
        expect(bounces.length).toBeGreaterThan(0);
        expect(bounces[0].dir.x).toBeGreaterThan(0);

        // a normal 9mm bullet doesn't
        expect(fireAtStone("bullet_mp5", "mp5").length).toBe(0);
    });

    test("a spent .22 round can skip once off water", () => {
        const game = createGame(TeamMode.Solo, "test_normal");
        const shooter = game.playerBarn.addTestPlayer({});
        vi.spyOn(Math, "random").mockReturnValue(0);
        vi.spyOn(game.map, "isOnWater").mockReturnValue(true);

        game.bulletBarn.fireBullet({
            bulletType: "bullet_ar7",
            gameSourceType: "ar7",
            // start clear of the shooter: a skipped round can hit them
            pos: v2.add(shooter.pos, v2.create(0, 5)),
            dir: v2.create(0, 1),
            layer: shooter.layer,
            damageMult: 1,
            damageType: GameConfig.DamageType.Player,
            playerId: shooter.__id,
            clipDistance: true,
            distance: 2,
        });
        for (let i = 0; i < 60; i++) game.bulletBarn.update(0.03);
        // exactly one skip: the skipped round doesn't skip again
        const skips = game.bulletBarn.bullets.filter((b) => b.reflectCount > 0);
        expect(skips.length).toBe(1);
        expect(skips[0].distanceMult).toBe(0.5);
        expect(skips[0].speedMult).toBeLessThan(1);
        expect(skips[0].dir.y).toBeGreaterThan(0.9);
    });

    test("Savannah spawns a mystery crate and .22 loot tables resolve", () => {
        const game = createGame(TeamMode.Solo, "savannah");
        expect(game.map.obstacles.some((o) => o.type === "crate_mystery_sv")).toBe(true);
        expect(game.map.mapDef.lootTable.tier_mystery_sv.some((l) => l.name === "ip1")).toBe(true);
        expect(game.map.mapDef.lootTable.tier_ammo.some((l) => l.name === "22")).toBe(true);
    });
});
