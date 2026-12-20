// Join codes for games people host in their own browser (see client/src/host/).
//
// The match itself runs on the host's computer: this only introduces the players to each other. A host gets a
// short code, anyone with the code joins the host's room, and the messages that set up a direct connection
// between their browsers (WebRTC) are passed along here. When a direct connection can't be made (some home and
// school networks block it), the game data itself goes through here instead.
//
// Text messages are JSON, { t: kind, ... }:
//   host -> server   { t: "host", name }                     open a room; answer { t: "room", code }
//   guest -> server  { t: "join", code, name }               join one; answer { t: "joined", id } (or "error")
//   server -> host   { t: "peer", id, name }, { t: "gone", id }   a guest arrived / left
//   either -> server { t: "to", id?, data }                  pass `data` on (a guest's always goes to the host)
//   server -> either { t: "from", id?, data }                ...arriving (at the host, with the guest's id)
//   server -> guest  { t: "closed" }                         the host left: the room is gone
//   either -> server { t: "ping" }                           keeps the connection from timing out
// Binary messages are relayed game data: from the host, the first 2 bytes are the guest's id (stripped before it's
// passed on); a guest's go to the host with those 2 bytes added.

import type { Context, Hono } from "hono";
import type { UpgradeWebSocket, WSContext } from "hono/ws";
import { isIP } from "node:net";
import { Config } from "../config.ts";
import { ServerLogger } from "../utils/logger.ts";

/** letters and digits that can't be mixed up (no O/0, I/1) */
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 5;
const MAX_ROOMS = 300;
const MAX_GUESTS = 120;
/** sockets one address may have open (a whole school or household can share one) */
const MAX_PER_IP = 40;
/** a socket sending more than this many messages a second gets the rest dropped */
const MAX_MSGS_PER_SEC = 400;
const MAX_MSG_BYTES = 1 << 20;

interface Peer {
    ws: WSContext;
    ip: string;
    name: string;
    room?: Room;
    /** guests: their number in the room (hosts: 0) */
    id: number;
    isHost: boolean;
    msgs: number;
    msgsAt: number;
}

interface Room {
    code: string;
    host: Peer;
    guests: Map<number, Peer>;
    nextId: number;
}

/** The player's address (like apiHelpers' getHonoIp, which can't be imported here: it brings in the database) */
function ipOf(c: Context): string | undefined {
    const header = Config.apiServer.proxyIPHeader;
    const ip = header ? c.req.header(header) : c.env?.incoming?.socket?.remoteAddress;
    if (!ip || isIP(ip) === 0) return undefined;
    return ip.includes("::ffff:") ? ip.split("::ffff:")[1] : ip;
}

function cleanName(v: unknown): string {
    return String(v ?? "").replace(/[^\p{L}\p{N} _.\-!?]/gu, "").trim().slice(0, 16) || "Player";
}

export class HostRelay {
    readonly logger = new ServerLogger("HostRelay");
    rooms = new Map<string, Room>();
    perIp = new Map<string, number>();

    newCode(): string | undefined {
        for (let tries = 0; tries < 50; tries++) {
            let code = "";
            for (let i = 0; i < CODE_LENGTH; i++) code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
            if (!this.rooms.has(code)) return code;
        }
        return undefined;
    }

    send(peer: Peer, msg: object) {
        try {
            peer.ws.send(JSON.stringify(msg));
        } catch {
            // (closing anyway)
        }
    }

    /** False if this peer has gone over its message allowance for the current second. */
    allow(peer: Peer): boolean {
        const now = Date.now();
        if (now - peer.msgsAt >= 1000) {
            peer.msgsAt = now;
            peer.msgs = 0;
        }
        return ++peer.msgs <= MAX_MSGS_PER_SEC;
    }

    onText(peer: Peer, text: string) {
        let msg: { t?: string; [k: string]: unknown };
        try {
            msg = JSON.parse(text);
        } catch {
            return;
        }
        if (!msg || typeof msg !== "object") return;
        switch (msg.t) {
            case "host": {
                if (peer.room) return;
                const code = this.rooms.size < MAX_ROOMS ? this.newCode() : undefined;
                if (!code) {
                    this.send(peer, { t: "error", reason: "full" });
                    peer.ws.close();
                    return;
                }
                peer.isHost = true;
                peer.name = cleanName(msg.name);
                const room: Room = { code, host: peer, guests: new Map(), nextId: 1 };
                peer.room = room;
                this.rooms.set(code, room);
                this.send(peer, { t: "room", code });
                break;
            }
            case "join": {
                if (peer.room) return;
                const room = this.rooms.get(String(msg.code ?? "").toUpperCase().trim());
                if (!room) {
                    this.send(peer, { t: "error", reason: "not_found" });
                    peer.ws.close();
                    return;
                }
                if (room.guests.size >= MAX_GUESTS) {
                    this.send(peer, { t: "error", reason: "full" });
                    peer.ws.close();
                    return;
                }
                peer.name = cleanName(msg.name);
                peer.id = room.nextId++;
                // (ids go over the relay in 2 bytes)
                if (room.nextId > 0xffff) room.nextId = 1;
                peer.room = room;
                room.guests.set(peer.id, peer);
                this.send(peer, { t: "joined", id: peer.id });
                this.send(room.host, { t: "peer", id: peer.id, name: peer.name });
                break;
            }
            case "to": {
                const room = peer.room;
                if (!room) return;
                if (peer.isHost) {
                    const guest = room.guests.get(Number(msg.id));
                    if (guest) this.send(guest, { t: "from", data: msg.data });
                } else {
                    this.send(room.host, { t: "from", id: peer.id, data: msg.data });
                }
                break;
            }
            case "kick": {
                // the host sends someone away
                const room = peer.room;
                if (!room || !peer.isHost) return;
                const guest = room.guests.get(Number(msg.id));
                if (!guest) return;
                this.send(guest, { t: "error", reason: "kicked" });
                guest.ws.close();
                break;
            }
        }
    }

    onBinary(peer: Peer, data: ArrayBuffer) {
        const room = peer.room;
        if (!room) return;
        if (peer.isHost) {
            if (data.byteLength < 2) return;
            const id = new DataView(data).getUint16(0);
            const guest = room.guests.get(id);
            if (guest) guest.ws.send(new Uint8Array(data, 2));
        } else {
            const out = new Uint8Array(data.byteLength + 2);
            new DataView(out.buffer).setUint16(0, peer.id);
            out.set(new Uint8Array(data), 2);
            room.host.ws.send(out);
        }
    }

    onClose(peer: Peer) {
        const left = (this.perIp.get(peer.ip) ?? 1) - 1;
        if (left > 0) this.perIp.set(peer.ip, left);
        else this.perIp.delete(peer.ip);
        const room = peer.room;
        if (!room) return;
        peer.room = undefined;
        if (peer.isHost) {
            this.rooms.delete(room.code);
            for (const guest of room.guests.values()) {
                guest.room = undefined;
                this.send(guest, { t: "closed" });
                guest.ws.close();
            }
            room.guests.clear();
        } else if (room.guests.get(peer.id) === peer) {
            room.guests.delete(peer.id);
            this.send(room.host, { t: "gone", id: peer.id });
        }
    }

    init(app: Hono, upgradeWebSocket: UpgradeWebSocket) {
        const relay = this;
        app.get(
            "/api/host_ws",
            upgradeWebSocket((c) => {
                const ip = ipOf(c) ?? "";
                let peer: Peer | undefined;
                return {
                    onOpen(_event, ws) {
                        const count = relay.perIp.get(ip) ?? 0;
                        relay.perIp.set(ip, count + 1);
                        peer = { ws, ip, name: "", id: 0, isHost: false, msgs: 0, msgsAt: 0 };
                        if (!ip || count >= MAX_PER_IP) {
                            relay.send(peer, { t: "error", reason: "rate_limited" });
                            ws.close();
                        }
                    },
                    onMessage(event) {
                        if (!peer || !relay.allow(peer)) return;
                        const data = event.data;
                        if (typeof data === "string") {
                            if (data.length <= 64 * 1024) relay.onText(peer, data);
                        } else if (data instanceof ArrayBuffer) {
                            if (data.byteLength <= MAX_MSG_BYTES) relay.onBinary(peer, data);
                        }
                    },
                    onClose() {
                        if (peer) relay.onClose(peer);
                        peer = undefined;
                    },
                };
            }),
        );
    }
}
