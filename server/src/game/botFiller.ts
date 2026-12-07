import { balancedBotLevel, OfflineBotManager } from "../../../client/src/offline/offlineBots.ts";
import type { Game } from "./game.ts";
import { NoOpSocket } from "./socket.ts";

/**
 * Fills a multiplayer lobby with bots (for maps with `gameMode.botFill`).
 * Once real players are in, it waits until `delay` seconds pass with nobody new joining, then
 * tops the match up to `fillTo` players (the map's player limit if unset) with bots. `level` is
 * either one level for every bot or "balanced" (a spread of levels centred on 5). The bots are the
 * same ones the offline mode uses. If every real player leaves, the match is ended instead of
 * running on for bots alone.
 */
export class BotFiller {
    bots?: OfflineBotManager;
    filled = false;

    private humans = 0;
    private quietFor = 0;
    private noHumansFor = 0;

    constructor(
        readonly game: Game,
        readonly delay: number,
        readonly level: number | "balanced",
        readonly fillTo?: number,
    ) {}

    /** Returns true if it ended the game. */
    update(dt: number): boolean {
        const game = this.game;
        if (!this.filled) {
            const humans = game.playerBarn.players.length;
            if (humans === 0) return false;
            // the clock restarts every time someone new joins
            if (humans !== this.humans) {
                this.humans = humans;
                this.quietFor = 0;
            }
            this.quietFor += dt;
            if (this.quietFor < this.delay || !game.canJoin) return false;

            const target = Math.min(this.fillTo ?? Infinity, game.map.mapDef.gameMode.maxPlayers);
            const free = target - game.aliveCount;
            this.filled = true;
            if (free <= 0) return false;
            const balanced = this.level === "balanced";
            this.bots = new OfflineBotManager(game, balanced ? 5 : (this.level as number));
            this.bots.addBots(free, balanced ? balancedBotLevel : undefined);
            // the bot logic tells bots and people apart with this flag (normally only set in debug builds)
            for (const bot of this.bots.bots) bot.player.bot = true;
            game.logger.info(`Filled the lobby with ${this.bots.bots.length} bots (${humans} players)`);
            return false;
        }

        this.bots?.update(dt);

        const humanConnected = game.clientBarn.clients.some(
            (c) => !(c.socket instanceof NoOpSocket) && !c.socket.closed(),
        );
        this.noHumansFor = humanConnected ? 0 : this.noHumansFor + dt;
        if (this.noHumansFor > 30 && !game.over) {
            game.logger.info("No players left, only bots: ending the game");
            game.over = true;
            game.stop();
            return true;
        }
        return false;
    }
}
