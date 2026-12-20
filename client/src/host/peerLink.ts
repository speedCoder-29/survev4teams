// How the people in a hosted game reach each other: a socket to the server, which hands out join codes and passes
// messages along (server/src/api/hostRelay.ts), and a link from the host to each guest that goes straight between
// their browsers (WebRTC) when it can, or through the server when it can't.

import { api } from "../api.ts";

/** A message from the join code server (see hostRelay.ts for the kinds). */
export interface SignalMsg {
    t: string;
    [k: string]: unknown;
}

/** Public servers that tell a browser how it looks from the internet, so two browsers can find a way to each other. */
const ICE_SERVERS: RTCIceServer[] = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" },
];

/** how long a direct link gets to open before the game data goes through the server instead */
const DIRECT_TIMEOUT_MS = 9000;
/** biggest piece of a message sent at once over a direct link (some browsers can't take more in one go) */
const DIRECT_CHUNK = 16 * 1024;
/** ...and through the server (which takes up to 1 MB) */
const RELAY_CHUNK = 256 * 1024;

export function signalUrl(): string {
    const url = api.resolveUrl("/api/host_ws");
    if (url.startsWith("/")) {
        return `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}${url}`;
    }
    return url.replace(/^http/, "ws");
}

/** The connection to the join code server. */
export class SignalSocket {
    private ws: WebSocket;
    private pingTimer: ReturnType<typeof setInterval>;
    /** why the server sent us away, if it did */
    error = "";
    open = false;
    onOpen = () => {};
    onMsg: (msg: SignalMsg) => void = () => {};
    onBinary: (data: ArrayBuffer) => void = () => {};
    onClose: (reason: string) => void = () => {};

    constructor() {
        this.ws = new WebSocket(signalUrl());
        this.ws.binaryType = "arraybuffer";
        this.ws.onopen = () => {
            this.open = true;
            this.onOpen();
        };
        this.ws.onmessage = (e) => {
            if (typeof e.data !== "string") {
                this.onBinary(e.data as ArrayBuffer);
                return;
            }
            let msg: SignalMsg;
            try {
                msg = JSON.parse(e.data);
            } catch {
                return;
            }
            if (msg.t === "error") this.error = String(msg.reason ?? "error");
            this.onMsg(msg);
        };
        this.ws.onclose = () => {
            const was = this.open;
            this.open = false;
            clearInterval(this.pingTimer);
            this.onClose(this.error || (was ? "lost" : "unreachable"));
        };
        // (connections sitting quiet get cut off by the hosting company's proxy after a while)
        this.pingTimer = setInterval(() => this.send({ t: "ping" }), 25000);
    }

    send(msg: SignalMsg) {
        if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
    }

    sendBinary(data: Uint8Array<ArrayBuffer>) {
        if (this.ws.readyState === WebSocket.OPEN) this.ws.send(data);
    }

    get buffered() {
        return this.ws.bufferedAmount;
    }

    close() {
        clearInterval(this.pingTimer);
        this.ws.onclose = null;
        this.open = false;
        this.ws.close();
    }
}

export type LinkMode = "connecting" | "direct" | "relay" | "closed";

/**
 * The host's link to one guest (or a guest's to the host). Text messages are JSON objects, binary ones game data.
 * The host starts it: it offers a direct connection and, if that hasn't opened in a few seconds, tells the guest
 * they'll go through the server instead.
 */
export class PeerLink {
    mode: LinkMode = "connecting";
    private pc?: RTCPeerConnection;
    private dc?: RTCDataChannel;
    private timer?: ReturnType<typeof setTimeout>;
    private pendingIce: RTCIceCandidateInit[] = [];
    private parts: Uint8Array[] = [];
    onOpen = () => {};
    onText: (msg: Record<string, unknown>) => void = () => {};
    onBinary: (data: ArrayBuffer) => void = () => {};
    onClose = () => {};

    /** `id`: the guest's number, on the host's side; 0 on a guest's (everything goes to the host) */
    constructor(
        readonly id: number,
        private signal: SignalSocket,
        readonly isHost: boolean,
    ) {
        if (typeof RTCPeerConnection === "undefined") {
            // (a browser without it: through the server it is)
            if (isHost) this.useRelay();
            return;
        }
        if (isHost) {
            this.makePc();
            this.setChannel(this.pc!.createDataChannel("game", { ordered: true }));
            this.pc!.createOffer()
                .then((offer) => this.pc?.setLocalDescription(offer))
                .then(() => this.sendSignal({ k: "offer", sdp: this.pc?.localDescription?.sdp }))
                .catch(() => this.useRelay());
            this.timer = setTimeout(() => {
                if (this.mode === "connecting") this.useRelay();
            }, DIRECT_TIMEOUT_MS);
        }
    }

    private sendSignal(data: Record<string, unknown>) {
        this.signal.send(this.isHost ? { t: "to", id: this.id, data } : { t: "to", data });
    }

    private makePc() {
        const pc = (this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS }));
        pc.onicecandidate = (e) => {
            if (e.candidate) this.sendSignal({ k: "ice", c: e.candidate.toJSON() });
        };
        pc.onconnectionstatechange = () => {
            // (couldn't find a way through: the server it is)
            if (pc.connectionState === "failed" && this.mode === "connecting" && this.isHost) this.useRelay();
        };
        pc.ondatachannel = (e) => this.setChannel(e.channel);
    }

    private setChannel(dc: RTCDataChannel) {
        this.dc = dc;
        dc.binaryType = "arraybuffer";
        dc.onopen = () => {
            if (this.mode !== "connecting") return;
            this.mode = "direct";
            clearTimeout(this.timer);
            this.onOpen();
        };
        dc.onmessage = (e) => {
            if (this.mode !== "direct") return;
            if (typeof e.data === "string") this.receiveText(e.data);
            else this.receivePart(new Uint8Array(e.data as ArrayBuffer));
        };
        dc.onclose = () => {
            if (this.mode === "direct") this.close();
        };
    }

    /** A message from the other side through the join code server: setting up the link, or (relay) a text message. */
    handleSignal(data: Record<string, unknown>) {
        if (this.mode === "closed" || !data) return;
        switch (data.k) {
            case "offer":
                if (this.isHost || typeof RTCPeerConnection === "undefined") return;
                this.makePc();
                this.pc!.setRemoteDescription({ type: "offer", sdp: String(data.sdp) })
                    .then(() => this.flushIce())
                    .then(() => this.pc?.createAnswer())
                    .then((answer) => answer && this.pc?.setLocalDescription(answer))
                    .then(() => this.sendSignal({ k: "answer", sdp: this.pc?.localDescription?.sdp }))
                    .catch(() => {});
                break;
            case "answer":
                this.pc?.setRemoteDescription({ type: "answer", sdp: String(data.sdp) })
                    .then(() => this.flushIce())
                    .catch(() => {});
                break;
            case "ice": {
                const c = data.c as RTCIceCandidateInit;
                if (this.pc?.remoteDescription) this.pc.addIceCandidate(c).catch(() => {});
                else this.pendingIce.push(c);
                break;
            }
            case "relay":
                if (this.isHost) return;
                if (this.mode === "connecting") {
                    this.useRelay();
                } else if (this.mode === "direct") {
                    // (our end opened just as the host gave up on it: go the host's way)
                    this.mode = "relay";
                    this.pc?.close();
                    this.pc = undefined;
                    this.dc = undefined;
                }
                break;
            case "msg":
                if (this.mode === "relay") this.onText(data.m as Record<string, unknown>);
                break;
        }
    }

    private flushIce() {
        for (const c of this.pendingIce) this.pc?.addIceCandidate(c).catch(() => {});
        this.pendingIce = [];
    }

    /** Game data through the join code server (with the guest's number already taken off). */
    handleRelayBinary(data: ArrayBuffer) {
        if (this.mode === "relay") this.receivePart(new Uint8Array(data));
    }

    private useRelay() {
        if (this.mode !== "connecting") return;
        clearTimeout(this.timer);
        this.mode = "relay";
        if (this.isHost) this.sendSignal({ k: "relay" });
        this.pc?.close();
        this.pc = undefined;
        this.dc = undefined;
        this.onOpen();
    }

    private receiveText(text: string) {
        try {
            this.onText(JSON.parse(text));
        } catch {
            // (not ours)
        }
    }

    /** Pieces of game data: [0, ...] a whole message, [1, ...] the start or middle of one, [2, ...] its end. */
    private receivePart(bytes: Uint8Array) {
        if (!bytes.length) return;
        const flag = bytes[0];
        const body = bytes.subarray(1);
        if (flag === 0) {
            this.onBinary(body.slice().buffer);
            return;
        }
        this.parts.push(body.slice());
        if (flag !== 2) return;
        const total = this.parts.reduce((n, p) => n + p.length, 0);
        const out = new Uint8Array(total);
        let at = 0;
        for (const p of this.parts) {
            out.set(p, at);
            at += p.length;
        }
        this.parts = [];
        this.onBinary(out.buffer);
    }

    sendText(msg: Record<string, unknown>) {
        if (this.mode === "direct" && this.dc?.readyState === "open") this.dc.send(JSON.stringify(msg));
        else if (this.mode === "relay") this.sendSignal({ k: "msg", m: msg });
    }

    sendBinary(data: ArrayBuffer | Uint8Array) {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        const direct = this.mode === "direct" && this.dc?.readyState === "open";
        if (!direct && this.mode !== "relay") return;
        const chunk = direct ? DIRECT_CHUNK : RELAY_CHUNK;
        for (let at = 0; at < bytes.length || at === 0; at += chunk) {
            const end = Math.min(at + chunk, bytes.length);
            const flag = at === 0 && end === bytes.length ? 0 : end === bytes.length ? 2 : 1;
            // through the server, the host puts the guest's number in front (2 bytes)
            const head = !direct && this.isHost ? 3 : 1;
            const out = new Uint8Array(end - at + head);
            if (head === 3) new DataView(out.buffer).setUint16(0, this.id);
            out[head - 1] = flag;
            out.set(bytes.subarray(at, end), head);
            if (direct) this.dc!.send(out);
            else this.signal.sendBinary(out);
            if (end === bytes.length) break;
        }
    }

    /** How much is waiting to go out (a guest far behind on a slow connection). */
    get buffered(): number {
        return this.mode === "direct" ? (this.dc?.bufferedAmount ?? 0) : this.signal.buffered;
    }

    close() {
        if (this.mode === "closed") return;
        this.mode = "closed";
        clearTimeout(this.timer);
        this.dc?.close();
        this.pc?.close();
        this.onClose();
    }
}
