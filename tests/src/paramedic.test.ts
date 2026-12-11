import { expect, test } from "vitest";
import { GameConfig, TeamMode } from "../../shared/gameConfig.ts";
import { InputMsg } from "../../shared/net/inputMsg.ts";
import { v2 } from "../../shared/utils/v2.ts";
import { createGame } from "./gameTestHelpers.ts";
import "./testHelpers.ts";

const reviveDur = GameConfig.player.reviveDuration + 0.1;

function setup() {
    const game = createGame(TeamMode.Squad, "test_faction");
    const team = game.playerBarn.addTeam(1);
    const paramedic = game.playerBarn.addTestPlayer({ team });
    paramedic.promoteToRole("paramedic");
    const patient = game.playerBarn.addTestPlayer({ team });
    patient.damage({
        amount: 999,
        damageType: GameConfig.DamageType.Airdrop,
        dir: v2.randomUnit(),
    });
    expect(patient.downed).toBeTruthy();
    return { game, paramedic, patient };
}

function press(player: { handleInput(msg: InputMsg): void }, input: number) {
    const msg = new InputMsg();
    msg.addInput(input);
    player.handleInput(msg);
}

test("Paramedic loadout", () => {
    const { paramedic } = setup();
    expect(paramedic.role).toBe("paramedic");
    expect(paramedic.hasPerk("trauma_care")).toBeTruthy();
    expect(paramedic.hasPerk("windwalk")).toBeTruthy();
    expect(paramedic.weapons[GameConfig.WeaponSlot.Primary].type).toBe("");
    expect(paramedic.weapons[GameConfig.WeaponSlot.Secondary].type).toBe("p30l_paramedic");
    expect(paramedic.helmet).toBe("helmet04_paramedic");
});

test("Paramedic carries, protects and puts down a downed teammate", () => {
    const { game, paramedic, patient } = setup();

    press(paramedic, GameConfig.Input.Carry);
    expect(paramedic.carryTarget).toBeSamePlayer(patient);
    expect(patient.carriedBy).toBeSamePlayer(paramedic);

    // carried players only take bleed-out (and gas) damage
    const hp = patient.health;
    patient.damage({
        amount: 50,
        damageType: GameConfig.DamageType.Player,
        source: paramedic,
        dir: v2.randomUnit(),
    });
    expect(patient.health).toBe(hp);

    // can't revive with your hands full
    press(paramedic, GameConfig.Input.Revive);
    expect(paramedic.playerBeingRevived).toBeUndefined();

    // walk at full speed and the patient comes along
    const start = v2.copy(paramedic.pos);
    const move = new InputMsg();
    move.moveRight = true;
    paramedic.handleInput(move);
    game.step(0.5);
    expect(paramedic.pos.x).toBeGreaterThan(start.x + 1);
    expect(v2.distance(patient.pos, paramedic.pos)).toBeLessThan(0.001);

    // the patient can't do anything while carried
    press(patient, GameConfig.Input.Cancel);
    expect(patient.carriedBy).toBeSamePlayer(paramedic);

    // put down exactly where the paramedic stands
    press(paramedic, GameConfig.Input.Carry);
    expect(paramedic.carryTarget).toBeUndefined();
    expect(patient.carriedBy).toBeUndefined();
    expect(v2.distance(patient.pos, paramedic.pos)).toBeLessThan(0.001);
});

test("Can't carry a teammate who is being revived", () => {
    const { game, paramedic, patient } = setup();
    const reviver = game.playerBarn.addTestPlayer({ team: paramedic.team! });

    press(reviver, GameConfig.Input.Revive);
    expect(reviver.playerBeingRevived).toBeSamePlayer(patient);

    press(paramedic, GameConfig.Input.Carry);
    expect(paramedic.carryTarget).toBeUndefined();
});

test("Trauma Care revive gives 50 health and 25 adrenaline", () => {
    const { game, paramedic, patient } = setup();

    press(paramedic, GameConfig.Input.Revive);
    expect(paramedic.playerBeingRevived).toBeSamePlayer(patient);
    game.step(reviveDur);

    expect(patient.downed).toBeFalsy();
    // 50 on revive, plus a tick of adrenaline regen
    expect(patient.health).toBeGreaterThanOrEqual(50);
    expect(patient.health).toBeLessThan(52);
    expect(patient.boost).toBeGreaterThanOrEqual(20);
});

test("Paramedic going down drops the patient", () => {
    const { game, paramedic, patient } = setup();
    // a second teammate so the paramedic is knocked, not killed
    game.playerBarn.addTestPlayer({ team: paramedic.team! });

    press(paramedic, GameConfig.Input.Carry);
    expect(patient.carriedBy).toBeSamePlayer(paramedic);

    paramedic.damage({
        amount: 999,
        damageType: GameConfig.DamageType.Airdrop,
        dir: v2.randomUnit(),
    });
    game.step(0.1);
    expect(patient.carriedBy).toBeUndefined();
    expect(paramedic.carryTarget).toBeUndefined();
});
