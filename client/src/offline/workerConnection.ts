// A Connection that talks to a game running in a Web Worker (offline mode)
// instead of a game server over a WebSocket.

import { Connection, ConnectionState } from "../../../shared/net/connection.ts";
import { BALANCED_BOT_LEVEL, defaultBotsFor, maxBotsFor } from "./offlineModes.ts";

export type OfflineToWorker =
    | {
        type: "create";
        teamMode: number;
        mapName: string;
        botCount: number;
        botLevel: number;
        customBots: CustomBot[];
        joinToken: string;
    }
    | { type: "data"; data: ArrayBuffer }
    | { type: "close" };

export type OfflineFromWorker =
    | { type: "open" }
    | { type: "data"; data: ArrayBuffer }
    | { type: "close"; reason: string };

export const OFFLINE_URL_PREFIX = "offline://";

/** A bot the player named (and maybe picked a level for: 0 = the match's level) on the home page. */
export interface CustomBot {
    name: string;
    level: number;
}

/** Cleans up a custom bot list from the URL or saved settings: real names, sensible levels, no repeats. */
export function cleanCustomBots(list: unknown): CustomBot[] {
    if (!Array.isArray(list)) return [];
    const seen = new Set<string>();
    const out: CustomBot[] = [];
    for (const b of list) {
        const name = String(b?.name ?? "").trim().slice(0, 16);
        if (!name || seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        const level = Math.round(Number(b?.level) || 0);
        out.push({ name, level: level >= 1 && level <= 10 ? level : 0 });
    }
    return out;
}

/** Builds the pseudo game URL that makes Game.tryJoinGame start an offline match. */
export function makeOfflineUrl(
    teamMode: number,
    mapName = "main",
    botCount = 0,
    botLevel = 5,
    customBots: CustomBot[] = [],
) {
    const params = new URLSearchParams({ teamMode: `${teamMode}`, map: mapName, level: `${botLevel}` });
    if (botCount > 0) params.set("bots", `${botCount}`);
    if (customBots.length) params.set("custom", JSON.stringify(customBots));
    return `${OFFLINE_URL_PREFIX}game?${params.toString()}`;
}

export function isOfflineUrl(url: string) {
    return url.startsWith(OFFLINE_URL_PREFIX);
}

export class WorkerConnection extends Connection {
    private worker: Worker;
    private _state = ConnectionState.Connecting;

    get state(): ConnectionState {
        return this._state;
    }

    get bufferedAmount(): number {
        return 0;
    }

    constructor(url: string, joinToken: string) {
        super();

        const params = new URL(url.replace(OFFLINE_URL_PREFIX, "http://offline/")).searchParams;
        const teamMode = Number(params.get("teamMode")) || 1;
        const mapName = params.get("map") || "main";
        const requested = Number(params.get("bots")) || defaultBotsFor(mapName, teamMode);
        const botCount = Math.min(Math.max(1, Math.floor(requested)), maxBotsFor(mapName));
        const botLevel = Math.min(Math.max(1, Math.round(Number(params.get("level")) || 5)), BALANCED_BOT_LEVEL);
        let customBots: CustomBot[] = [];
        try {
            customBots = cleanCustomBots(JSON.parse(params.get("custom") ?? "[]")).slice(0, botCount);
        } catch {
            customBots = [];
        }

        this.worker = new Worker(new URL("./offlineWorker.ts", import.meta.url), {
            type: "module",
            name: "survev-offline-game",
        });

        this.worker.onmessage = (e: MessageEvent<OfflineFromWorker>) => {
            const msg = e.data;
            switch (msg.type) {
                case "open":
                    this._state = ConnectionState.Open;
                    this.onOpen();
                    break;
                case "data":
                    this.onMessage(msg.data);
                    break;
                case "close":
                    this.finish(1000, msg.reason);
                    break;
            }
        };
        this.worker.onerror = (e) => {
            console.error("Offline game worker error:", e.message);
            this.onError();
            this.finish(1011, "server_crashed");
        };

        this.post({ type: "create", teamMode, mapName, botCount, botLevel, customBots, joinToken });
    }

    private post(msg: OfflineToWorker, transfer: Transferable[] = []) {
        this.worker.postMessage(msg, transfer);
    }

    private finish(code: number, reason: string) {
        if (this._state === ConnectionState.Closed) return;
        this._state = ConnectionState.Closed;
        this.worker.terminate();
        this.onClose(code, reason);
    }

    send(data: BufferSource): void {
        if (this._state !== ConnectionState.Open) return;
        let buf: ArrayBuffer;
        if (ArrayBuffer.isView(data)) {
            buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
        } else {
            buf = (data as ArrayBuffer).slice(0);
        }
        this.post({ type: "data", data: buf }, [buf]);
    }

    close(_reason?: string): void {
        if (this._state === ConnectionState.Closed) return;
        this.post({ type: "close" });
        this.finish(1000, "");
    }
}
