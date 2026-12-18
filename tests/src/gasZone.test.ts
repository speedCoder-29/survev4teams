import { expect, test } from "vitest";
import { Gas } from "../../server/src/game/objects/gas.ts";
import { TeamMode } from "../../shared/gameConfig.ts";
import { v2 } from "../../shared/utils/v2.ts";
import { createGame } from "./gameTestHelpers.ts";
import "./testHelpers.ts";

// generating a full map can take a few seconds
const TIMEOUT = 30000;

/** Closes the gas completely and returns the spot it ended on. */
function closeGas(gas: Gas) {
    gas.advanceGasStage();
    while (gas.radNew > 0) gas.update(gas.duration);
    return gas.posNew;
}

test.each(["faction", "faction_potato"] as const)("%s: the gas closes over a bunker", (mapName) => {
    const game = createGame(TeamMode.Squad, mapName);
    const bunkers = game.map.structures
        .filter((s) => s.type.startsWith("bunker_structure"))
        .map((s) => v2.add(s.pos, v2.mul(v2.add(s.bounds.min, s.bounds.max), 0.5)));
    expect(bunkers.length).toBeGreaterThan(0);

    for (let i = 0; i < 20; i++) {
        game.gas = new Gas(game);
        const end = closeGas(game.gas);
        expect(Math.min(...bunkers.map((b) => v2.distance(end, b)))).toBeLessThan(10);
    }
}, TIMEOUT);

test.each(
    ["faction_multi", "faction_multi_spring", "faction_multi_snow", "faction_multi_potato"] as const,
)("%s: the gas closes over the center, slower after two closures", (mapName) => {
    const { map, gas } = createGame(TeamMode.Squad, mapName);
    const end = closeGas(gas);
    expect(v2.distance(end, v2.create(map.width / 2, map.height / 2))).toBeLessThan(10);
    // the last stage normally takes 15 seconds
    expect(gas.duration).toBe(15 * 1.25);
}, TIMEOUT);
