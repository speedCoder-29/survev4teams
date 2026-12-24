import type { MapDefKey } from "../../../shared/defs/mapDefs.ts";
import type { TeamMode } from "../../../shared/gameConfig.ts";
import type { FindGamePrivateBody, ServerGameConfig } from "../utils/types.ts";
import type { AntiCheatPrior, AntiCheatRecord } from "./antiCheat.ts";
import type { SpectateTokenData } from "./game.ts";

export interface GameData {
    id: string;
    teamMode: TeamMode;
    mapName: MapDefKey;
    canJoin: boolean;
    aliveCount: number;
    /** connected people, including spectators; bots are not counted */
    humanCount: number;
    startedTime: number;
    stopped: boolean;
    timeRunning: number;

    livingPlayers: Array<{
        id: number;
        userId: string | null;
        name: string;
        disconnected: boolean;
    }>;
}

export enum ProcessMsgType {
    Create,
    KeepAlive,
    UpdateData,
    AddJoinToken,
    AddSpectateToken,
    /** a match tells the game server about someone the anti-cheat scored high (see AntiCheatMemory) */
    AntiCheatRecord,
}

export interface CreateGameMsg {
    type: ProcessMsgType.Create;
    config: ServerGameConfig;
    id: string;
}

export interface KeepAliveMsg {
    type: ProcessMsgType.KeepAlive;
}

export interface UpdateDataMsg extends GameData {
    type: ProcessMsgType.UpdateData;
}

/** a player joining, with what the anti-cheat remembers about them from earlier matches */
export type JoinTokenPlayer = FindGamePrivateBody["playerData"][number] & { priorSuspicion?: AntiCheatPrior };

export interface AddJoinTokenMsg {
    type: ProcessMsgType.AddJoinToken;
    autoFill: boolean;
    tokens: JoinTokenPlayer[];
}

export interface AntiCheatRecordMsg extends AntiCheatRecord {
    type: ProcessMsgType.AntiCheatRecord;
}

export interface AddSpectateTokenMsg {
    type: ProcessMsgType.AddSpectateToken;
    token: string;
    data: SpectateTokenData;
}

export type ProcessMsg =
    | CreateGameMsg
    | KeepAliveMsg
    | UpdateDataMsg
    | AddJoinTokenMsg
    | AddSpectateTokenMsg
    | AntiCheatRecordMsg;
