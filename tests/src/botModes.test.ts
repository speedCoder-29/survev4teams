import { expect, test } from "vitest";
import {
    BOT_MATCH_MODES,
    resolveBotMode,
    shownBotPick,
    TEAM_SIZES,
    teamSizePickable,
} from "../../client/src/offline/offlineModes.ts";
import { MapDefs } from "../../shared/defs/mapDefs.ts";
import { TeamMode } from "../../shared/gameConfig.ts";

const idx = (label: string) => BOT_MATCH_MODES.findIndex((m) => m.label === label);

test("Every mode but the faction ones can be played solo, duo or squad", () => {
    for (const [i, mode] of BOT_MATCH_MODES.entries()) {
        if (mode.hidden) continue;
        const faction = !!MapDefs[mode.mapName].gameMode.factionMode;
        expect(teamSizePickable(i)).toBe(!faction);
        for (const size of TEAM_SIZES) {
            const played = resolveBotMode(i, size.teamMode);
            expect(played.mapName).toBe(mode.mapName);
            expect(played.teamMode).toBe(faction ? mode.teamMode : size.teamMode);
            if (!faction) expect(played.label).toBe(`${mode.label} (${size.label})`);
        }
    }
    expect(resolveBotMode(idx("Woods"), TeamMode.Squad)).toMatchObject({ mapName: "woods", teamMode: TeamMode.Squad });
    expect(resolveBotMode(idx("Savannah"), TeamMode.Duo)).toMatchObject({
        mapName: "savannah",
        teamMode: TeamMode.Duo,
    });
    expect(resolveBotMode(idx("50v50"), TeamMode.Solo).teamMode).toBe(TeamMode.Squad);
});

test("A Duo or Squad picked before the team size had its own buttons still plays the same", () => {
    for (const old of ["Duo", "Squad"]) {
        const i = idx(old);
        expect(BOT_MATCH_MODES[i].hidden).toBe(true);
        const pick = shownBotPick(i, TeamMode.Solo);
        expect(pick).toEqual({ modeIdx: idx("Normal"), teamMode: BOT_MATCH_MODES[i].teamMode });
        expect(resolveBotMode(i, TeamMode.Solo)).toMatchObject({
            mapName: "main",
            teamMode: BOT_MATCH_MODES[i].teamMode,
        });
    }
    // nothing saved yet, or something that makes no sense: the mode's own size
    expect(shownBotPick(idx("Desert"), undefined)).toEqual({ modeIdx: idx("Desert"), teamMode: TeamMode.Solo });
    expect(shownBotPick(idx("Desert"), 3)).toEqual({ modeIdx: idx("Desert"), teamMode: TeamMode.Solo });
    expect(shownBotPick(999, TeamMode.Duo)).toEqual({ modeIdx: 0, teamMode: TeamMode.Duo });
    expect(shownBotPick(Number.NaN, Number.NaN)).toEqual({ modeIdx: 0, teamMode: TeamMode.Solo });
});
