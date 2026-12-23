import { DurableObject } from "cloudflare:workers";

export const DRAWING_WIPE_DELAY_MS = 60_000;
export const PRIVATE_ROOM_DELETE_TOTAL_MS = 5 * 60_000;
export const PRIVATE_ROOM_DELETE_REMAINING_MS =
	PRIVATE_ROOM_DELETE_TOTAL_MS - DRAWING_WIPE_DELAY_MS;
export const IDLE_TIMEOUT_MS = 10 * 60_000;
export const IDLE_CLOSE_CODE = 4000;

const UNAUTH_TIMEOUT_MS = 60_000;

const MAX_OPS = 2000;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_POINTS_PER_CHUNK = 128;
const MAX_POINTS_PER_STROKE = 4000;
const CANVAS_SIZE = 1000;
const PBKDF2_ITERATIONS = 50_000;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export type Point = [number, number];

export type DrawOp =
	| {
			kind: "stroke";
			opId: string;
			clientId: string;
			tool: "pen" | "eraser";
			color: string;
			width: number;
			points: Point[];
	  }
	| {
			kind: "shape";
			opId: string;
			clientId: string;
			shape: "line" | "rect" | "circle";
			color: string;
			width: number;
			filled: boolean;
			x0: number;
			y0: number;
			x1: number;
			y1: number;
	  }
	| {
			kind: "fill";
			opId: string;
			clientId: string;
			color: string;
			x: number;
			y: number;
	  };

interface SocketAttachment {
	peerId: string;
	clientId: string;
	roomSlug: string;
	isPrivate: boolean;
	authenticated: boolean;
	isCreator: boolean;
	isAdmin: boolean;
	micOn: boolean;
	lastActivityAt: number;
}

interface PeerInfo {
	peerId: string;
	micOn: boolean;
}

type MetaRow = {
	value: string;
};

type OpPayloadRow = {
	payload: string;
};

type SeqRow = {
	seq: number;
};

type CountRow = {
	count: number;
};

function clamp(n: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, n));
}

function round1(n: number): number {
	return Math.round(n * 10) / 10;
}

function isFiniteNumber(v: unknown): v is number {
	return typeof v === "number" && Number.isFinite(v);
}

function sanitizeId(raw: unknown, fallback: string): string {
	if (typeof raw !== "string") return fallback;
	const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48);
	return cleaned.length > 0 ? cleaned : fallback;
}

function sanitizeColor(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return HEX_COLOR_RE.test(trimmed) ? trimmed : null;
}

function sanitizeWidth(raw: unknown): number | null {
	if (!isFiniteNumber(raw)) return null;
	return round1(clamp(raw, 1, 40));
}

function sanitizePoints(raw: unknown, maxLen: number): Point[] | null {
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > maxLen) {
		return null;
	}
	const out: Point[] = [];
	for (const pt of raw) {
		if (!Array.isArray(pt) || pt.length < 2) return null;
		const x = pt[0];
		const y = pt[1];
		if (!isFiniteNumber(x) || !isFiniteNumber(y)) return null;
		out.push([
			round1(clamp(x, 0, CANVAS_SIZE)),
			round1(clamp(y, 0, CANVAS_SIZE)),
		]);
	}
	return out;
}

function bytesToHex(bytes: Uint8Array): string {
	let hex = "";
	for (const b of bytes) {
		hex += b.toString(16).padStart(2, "0");
	}
	return hex;
}

function bytesToBase64Url(bytes: Uint8Array): string {
	let bin = "";
	for (const b of bytes) {
		bin += String.fromCharCode(b);
	}
	return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomHex(byteLength: number): string {
	const buf = new Uint8Array(byteLength);
	crypto.getRandomValues(buf);
	return bytesToHex(buf);
}

function randomToken(byteLength: number): string {
	const buf = new Uint8Array(byteLength);
	crypto.getRandomValues(buf);
	return bytesToBase64Url(buf);
}

async function hashPassword(password: string, saltHex: string): Promise<string> {
	const enc = new TextEncoder();
	const keyMaterial = await crypto.subtle.importKey(
		"raw",
		enc.encode(password),
		"PBKDF2",
		false,
		["deriveBits"],
	);
	const bits = await crypto.subtle.deriveBits(
		{
			name: "PBKDF2",
			hash: "SHA-256",
			salt: enc.encode(saltHex),
			iterations: PBKDF2_ITERATIONS,
		},
		keyMaterial,
		256,
	);
	return bytesToHex(new Uint8Array(bits));
}

async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
	const enc = new TextEncoder();
	const [digestA, digestB] = await Promise.all([
		crypto.subtle.digest("SHA-256", enc.encode(a)),
		crypto.subtle.digest("SHA-256", enc.encode(b)),
	]);
	return crypto.subtle.timingSafeEqual(digestA, digestB);
}

export class DrawRoom extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.ctx.setWebSocketAutoResponse(
			new WebSocketRequestResponsePair("ping", "pong"),
		);
		ctx.blockConcurrencyWhile(async () => {
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS room_meta (
					key TEXT PRIMARY KEY,
					value TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS ops (
					seq INTEGER PRIMARY KEY AUTOINCREMENT,
					op_id TEXT NOT NULL,
					client_id TEXT NOT NULL,
					payload TEXT NOT NULL
				);
			`);
		});
	}

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected WebSocket upgrade", { status: 426 });
		}

		const roomSlug = request.headers.get("X-DrawFast-Room") || "public";
		const isPrivate = request.headers.get("X-DrawFast-Private") === "1";

		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair);

		const attachment: SocketAttachment = {
			peerId: randomHex(6),
			clientId: "",
			roomSlug,
			isPrivate,
			authenticated: false,
			isCreator: false,
			isAdmin: false,
			micOn: false,
			lastActivityAt: Date.now(),
		};

		this.ctx.acceptWebSocket(server);
		server.serializeAttachment(attachment);

		return new Response(null, { status: 101, webSocket: client });
	}

	private getAttachment(ws: WebSocket): SocketAttachment | null {
		const raw = ws.deserializeAttachment();
		if (!raw || typeof raw !== "object") return null;
		return raw as SocketAttachment;
	}

	private setAttachment(ws: WebSocket, att: SocketAttachment): void {
		ws.serializeAttachment(att);
	}

	private getMeta(key: string): string | null {
		const rows = this.ctx.storage.sql
			.exec<MetaRow>("SELECT value FROM room_meta WHERE key = ?", key)
			.toArray();
		return rows.length > 0 ? rows[0].value : null;
	}

	private setMeta(key: string, value: string): void {
		this.ctx.storage.sql.exec(
			`INSERT INTO room_meta (key, value) VALUES (?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
			key,
			value,
		);
	}

	private loadAllOps(): DrawOp[] {
		const rows = this.ctx.storage.sql
			.exec<OpPayloadRow>("SELECT payload FROM ops ORDER BY seq ASC")
			.toArray();
		const ops: DrawOp[] = [];
		for (const row of rows) {
			try {
				ops.push(JSON.parse(row.payload) as DrawOp);
			} catch {
				// Skip malformed stored entries if any
			}
		}
		return ops;
	}

	private hasOps(): boolean {
		const row = this.ctx.storage.sql
			.exec<CountRow>("SELECT COUNT(*) AS count FROM ops")
			.one();
		return row.count > 0;
	}

	private getAuthenticatedSockets(exclude?: WebSocket): Array<{
		ws: WebSocket;
		att: SocketAttachment;
	}> {
		const list: Array<{ ws: WebSocket; att: SocketAttachment }> = [];
		for (const ws of this.ctx.getWebSockets()) {
			if (ws === exclude) continue;
			const att = this.getAttachment(ws);
			if (att?.authenticated) {
				list.push({ ws, att });
			}
		}
		return list;
	}

	private getPeers(exclude?: WebSocket): PeerInfo[] {
		return this.getAuthenticatedSockets(exclude).map(({ att }) => ({
			peerId: att.peerId,
			micOn: att.micOn,
		}));
	}

	private sendJson(ws: WebSocket, payload: unknown): void {
		try {
			ws.send(JSON.stringify(payload));
		} catch {
			// Socket already closing/closed
		}
	}

	private broadcast(payload: unknown, exclude?: WebSocket): void {
		const encoded = JSON.stringify(payload);
		for (const { ws } of this.getAuthenticatedSockets(exclude)) {
			try {
				ws.send(encoded);
			} catch {
				// Ignore broken sockets; close handler cleans up
			}
		}
	}

	private getConfiguredAdminPassword(): string | null {
		const envRecord = this.env as unknown as Record<string, unknown>;
		const secret = envRecord.ADMIN_PASSWORD;
		return typeof secret === "string" && secret.length > 0 ? secret : null;
	}

	private async isValidAdminPassword(candidate: unknown): Promise<boolean> {
		if (typeof candidate !== "string" || candidate.length === 0) return false;
		const secret = this.getConfiguredAdminPassword();
		if (!secret) return false;
		return timingSafeStringEqual(candidate, secret);
	}

	private async scheduleIdleAlarmFor(
		sockets: Array<{ ws: WebSocket; att: SocketAttachment }>,
		force = false,
	): Promise<void> {
		let earliestDue: number | null = null;
		for (const { att } of sockets) {
			if (att.micOn) continue;
			const due = att.lastActivityAt + IDLE_TIMEOUT_MS;
			if (earliestDue === null || due < earliestDue) {
				earliestDue = due;
			}
		}

		if (earliestDue === null) {
			await this.ctx.storage.deleteAlarm();
			return;
		}

		const now = Date.now();
		const target = Math.max(now + 1_000, earliestDue);
		if (!force) {
			const existing = await this.ctx.storage.getAlarm();
			if (existing !== null && existing > now && existing <= target + 5_000) {
				return;
			}
		}
		await this.ctx.storage.setAlarm(target);
	}

	private async scheduleEmptyRoomCleanup(): Promise<void> {
		const isPrivateCreated =
			this.getMeta("kind") === "private" && this.getMeta("created_at") !== null;
		if (!this.hasOps() && !isPrivateCreated) {
			this.setMeta("cleanup_stage", "none");
			await this.ctx.storage.deleteAlarm();
			return;
		}

		this.setMeta("cleanup_stage", "wipe_drawings");
		await this.ctx.storage.setAlarm(Date.now() + DRAWING_WIPE_DELAY_MS);
	}

	private async syncRoomAlarm(exclude?: WebSocket, forceIdle = false): Promise<void> {
		const active = this.getAuthenticatedSockets(exclude);
		if (active.length > 0) {
			this.setMeta("cleanup_stage", "none");
			await this.scheduleIdleAlarmFor(active, forceIdle);
		} else {
			await this.scheduleEmptyRoomCleanup();
		}
	}

	private parseCommitOp(raw: unknown, clientId: string): DrawOp | null {
		if (!raw || typeof raw !== "object") return null;
		const obj = raw as Record<string, unknown>;
		const opId = sanitizeId(obj.opId, "");
		if (!opId) return null;

		if (obj.kind === "stroke") {
			const tool = obj.tool === "eraser" ? "eraser" : obj.tool === "pen" ? "pen" : null;
			const color = sanitizeColor(obj.color);
			const width = sanitizeWidth(obj.width);
			const points = sanitizePoints(obj.points, MAX_POINTS_PER_STROKE);
			if (!tool || !color || width === null || !points) return null;
			return { kind: "stroke", opId, clientId, tool, color, width, points };
		}

		if (obj.kind === "shape") {
			const shape =
				obj.shape === "line" || obj.shape === "rect" || obj.shape === "circle"
					? obj.shape
					: null;
			const color = sanitizeColor(obj.color);
			const width = sanitizeWidth(obj.width);
			if (
				!shape ||
				!color ||
				width === null ||
				!isFiniteNumber(obj.x0) ||
				!isFiniteNumber(obj.y0) ||
				!isFiniteNumber(obj.x1) ||
				!isFiniteNumber(obj.y1)
			) {
				return null;
			}
			return {
				kind: "shape",
				opId,
				clientId,
				shape,
				color,
				width,
				filled: Boolean(obj.filled),
				x0: round1(clamp(obj.x0, 0, CANVAS_SIZE)),
				y0: round1(clamp(obj.y0, 0, CANVAS_SIZE)),
				x1: round1(clamp(obj.x1, 0, CANVAS_SIZE)),
				y1: round1(clamp(obj.y1, 0, CANVAS_SIZE)),
			};
		}

		if (obj.kind === "fill") {
			const color = sanitizeColor(obj.color);
			if (!color || !isFiniteNumber(obj.x) || !isFiniteNumber(obj.y)) {
				return null;
			}
			return {
				kind: "fill",
				opId,
				clientId,
				color,
				x: Math.floor(clamp(obj.x, 0, CANVAS_SIZE - 1)),
				y: Math.floor(clamp(obj.y, 0, CANVAS_SIZE - 1)),
			};
		}

		return null;
	}

	private async handleJoin(
		ws: WebSocket,
		att: SocketAttachment,
		data: Record<string, unknown>,
	): Promise<void> {
		const clientId = sanitizeId(data.clientId, att.peerId);

		if (!att.isPrivate) {
			const wasAuthenticated = att.authenticated;
			att.authenticated = true;
			att.clientId = clientId;
			att.lastActivityAt = Date.now();
			this.setAttachment(ws, att);
			this.setMeta("kind", "public");
			await this.syncRoomAlarm(undefined, true);

			const otherPeers = this.getPeers(ws);
			this.sendJson(ws, {
				type: "joined",
				room: "public",
				isPrivate: false,
				peerId: att.peerId,
				clientId: att.clientId,
				isCreator: false,
				isAdmin: att.isAdmin,
				onlineCount: otherPeers.length + 1,
				peers: otherPeers,
			});
			this.sendJson(ws, { type: "sync", ops: this.loadAllOps() });

			if (!wasAuthenticated) {
				this.broadcast(
					{
						type: "peer_joined",
						peer: { peerId: att.peerId, micOn: att.micOn },
						onlineCount: otherPeers.length + 1,
					},
					ws,
				);
			}
			return;
		}

		// Private room authentication & lifecycle
		const action = data.action === "create" ? "create" : "join";
		const createdAt = this.getMeta("created_at");

		if (action === "create") {
			if (createdAt !== null) {
				this.sendJson(ws, {
					type: "auth_error",
					code: "ROOM_EXISTS",
					message: "Room already exists. Switch to Join or choose another name.",
				});
				return;
			}

			const password = typeof data.password === "string" ? data.password : "";
			if (password.length < 1 || password.length > 64) {
				this.sendJson(ws, {
					type: "auth_error",
					code: "INVALID_PASSWORD",
					message: "Please set a room password (1–64 characters).",
				});
				return;
			}

			const salt = randomHex(16);
			const passwordHash = await hashPassword(password, salt);
			const inviteToken = randomToken(16);

			this.setMeta("kind", "private");
			this.setMeta("room_slug", att.roomSlug);
			this.setMeta("password_salt", salt);
			this.setMeta("password_hash", passwordHash);
			this.setMeta("invite_token", inviteToken);
			this.setMeta("creator_id", clientId);
			this.setMeta("created_at", String(Date.now()));

			const wasAuthenticated = att.authenticated;
			att.authenticated = true;
			att.clientId = clientId;
			att.isCreator = true;
			att.lastActivityAt = Date.now();
			this.setAttachment(ws, att);
			await this.syncRoomAlarm(undefined, true);

			const otherPeers = this.getPeers(ws);
			this.sendJson(ws, {
				type: "joined",
				room: att.roomSlug,
				isPrivate: true,
				inviteToken,
				peerId: att.peerId,
				clientId: att.clientId,
				isCreator: true,
				isAdmin: att.isAdmin,
				onlineCount: otherPeers.length + 1,
				peers: otherPeers,
			});
			this.sendJson(ws, { type: "sync", ops: this.loadAllOps() });

			if (!wasAuthenticated) {
				this.broadcast(
					{
						type: "peer_joined",
						peer: { peerId: att.peerId, micOn: att.micOn },
						onlineCount: otherPeers.length + 1,
					},
					ws,
				);
			}
			return;
		}

		// action === "join"
		if (createdAt === null) {
			this.sendJson(ws, {
				type: "auth_error",
				code: "ROOM_NOT_FOUND",
				message: "Room not found or expired. Create a new room instead.",
			});
			return;
		}

		const storedSalt = this.getMeta("password_salt") ?? "";
		const storedHash = this.getMeta("password_hash") ?? "";
		const storedInvite = this.getMeta("invite_token") ?? "";

		let authorized = false;
		if (typeof data.invite === "string" && data.invite.length > 0 && storedInvite.length > 0) {
			authorized = await timingSafeStringEqual(data.invite, storedInvite);
		} else if (typeof data.password === "string" && data.password.length > 0 && storedSalt.length > 0) {
			const candidateHash = await hashPassword(data.password, storedSalt);
			authorized = await timingSafeStringEqual(candidateHash, storedHash);
		}

		if (!authorized) {
			this.sendJson(ws, {
				type: "auth_error",
				code: "INVALID_PASSWORD",
				message: "Incorrect password or invalid invite link.",
			});
			return;
		}

		const wasAuthenticated = att.authenticated;
		att.authenticated = true;
		att.clientId = clientId;
		att.isCreator = this.getMeta("creator_id") === clientId;
		att.lastActivityAt = Date.now();
		this.setAttachment(ws, att);
		await this.syncRoomAlarm(undefined, true);

		const otherPeers = this.getPeers(ws);
		this.sendJson(ws, {
			type: "joined",
			room: att.roomSlug,
			isPrivate: true,
			inviteToken: storedInvite,
			peerId: att.peerId,
			clientId: att.clientId,
			isCreator: att.isCreator,
			isAdmin: att.isAdmin,
			onlineCount: otherPeers.length + 1,
			peers: otherPeers,
		});
		this.sendJson(ws, { type: "sync", ops: this.loadAllOps() });

		if (!wasAuthenticated) {
			this.broadcast(
				{
					type: "peer_joined",
					peer: { peerId: att.peerId, micOn: att.micOn },
					onlineCount: otherPeers.length + 1,
				},
				ws,
			);
		}
	}

	override async webSocketMessage(
		ws: WebSocket,
		message: string | ArrayBuffer,
	): Promise<void> {
		if (typeof message !== "string" || message.length > MAX_MESSAGE_BYTES) {
			return;
		}

		let data: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(message);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return;
			}
			data = parsed as Record<string, unknown>;
		} catch {
			return;
		}

		const att = this.getAttachment(ws);
		if (!att) return;

		if (data.type === "join") {
			await this.handleJoin(ws, att, data);
			return;
		}

		if (!att.authenticated) {
			this.sendJson(ws, {
				type: "auth_error",
				code: "UNAUTHORIZED",
				message: "Join the room before sending messages.",
			});
			return;
		}

		if (data.type !== "voice_signal") {
			att.lastActivityAt = Date.now();
			this.setAttachment(ws, att);
		}

		switch (data.type) {
			case "stroke_chunk": {
				const opId = sanitizeId(data.opId, "");
				const tool =
					data.tool === "eraser" ? "eraser" : data.tool === "pen" ? "pen" : null;
				const color = sanitizeColor(data.color);
				const width = sanitizeWidth(data.width);
				const points = sanitizePoints(data.points, MAX_POINTS_PER_CHUNK);
				if (!opId || !tool || !color || width === null || !points) return;

				this.broadcast(
					{
						type: "stroke_chunk",
						peerId: att.peerId,
						opId,
						tool,
						color,
						width,
						points,
					},
					ws,
				);
				return;
			}

			case "op_commit": {
				const op = this.parseCommitOp(data.op, att.clientId);
				if (!op) return;

				this.ctx.storage.sql.exec(
					"INSERT INTO ops (op_id, client_id, payload) VALUES (?, ?, ?)",
					op.opId,
					op.clientId,
					JSON.stringify(op),
				);

				const count = this.ctx.storage.sql
					.exec<CountRow>("SELECT COUNT(*) AS count FROM ops")
					.one().count;
				if (count > MAX_OPS) {
					const excess = count - MAX_OPS;
					this.ctx.storage.sql.exec(
						"DELETE FROM ops WHERE seq IN (SELECT seq FROM ops ORDER BY seq ASC LIMIT ?)",
						excess,
					);
				}

				this.broadcast(
					{
						type: "op_commit",
						peerId: att.peerId,
						op,
					},
					ws,
				);
				return;
			}

			case "undo": {
				const latest = this.ctx.storage.sql
					.exec<SeqRow>(
						"SELECT seq FROM ops WHERE client_id = ? ORDER BY seq DESC LIMIT 1",
						att.clientId,
					)
					.toArray();
				if (latest.length === 0) return;

				this.ctx.storage.sql.exec("DELETE FROM ops WHERE seq = ?", latest[0].seq);
				this.broadcast({ type: "sync", ops: this.loadAllOps() });
				return;
			}

			case "undo_any": {
				const allowed =
					(att.isPrivate && att.isCreator) ||
					att.isAdmin ||
					(await this.isValidAdminPassword(data.password));
				if (!allowed) return;

				const latest = this.ctx.storage.sql
					.exec<SeqRow>("SELECT seq FROM ops ORDER BY seq DESC LIMIT 1")
					.toArray();
				if (latest.length === 0) return;

				this.ctx.storage.sql.exec("DELETE FROM ops WHERE seq = ?", latest[0].seq);
				this.broadcast({ type: "sync", ops: this.loadAllOps() });
				return;
			}

			case "clear_mine": {
				this.ctx.storage.sql.exec(
					"DELETE FROM ops WHERE client_id = ?",
					att.clientId,
				);
				this.broadcast({ type: "sync", ops: this.loadAllOps() });
				return;
			}

			case "admin_auth": {
				if (await this.isValidAdminPassword(data.password)) {
					att.isAdmin = true;
					this.setAttachment(ws, att);
					this.sendJson(ws, { type: "admin_granted" });
				} else {
					this.sendJson(ws, { type: "admin_denied" });
				}
				return;
			}

			case "clear_all": {
				const allowed =
					(att.isPrivate && att.isCreator) ||
					att.isAdmin ||
					(await this.isValidAdminPassword(data.password));
				if (!allowed) return;

				this.ctx.storage.sql.exec("DELETE FROM ops");
				this.broadcast({ type: "sync", ops: [] });
				return;
			}

			case "clear_except_me": {
				const allowed =
					(att.isPrivate && att.isCreator) ||
					att.isAdmin ||
					(await this.isValidAdminPassword(data.password));
				if (!allowed) return;

				this.ctx.storage.sql.exec(
					"DELETE FROM ops WHERE client_id != ?",
					att.clientId,
				);
				this.broadcast({ type: "sync", ops: this.loadAllOps() });
				return;
			}

			case "voice_state": {
				att.micOn = Boolean(data.micOn);
				this.setAttachment(ws, att);
				await this.syncRoomAlarm(undefined, true);
				this.broadcast(
					{
						type: "voice_state",
						peerId: att.peerId,
						micOn: att.micOn,
					},
					ws,
				);
				return;
			}

			case "voice_signal": {
				const targetPeerId =
					typeof data.targetPeerId === "string" ? data.targetPeerId : "";
				if (!targetPeerId || !data.signal || typeof data.signal !== "object") {
					return;
				}
				for (const target of this.getAuthenticatedSockets(ws)) {
					if (target.att.peerId === targetPeerId) {
						this.sendJson(target.ws, {
							type: "voice_signal",
							senderPeerId: att.peerId,
							signal: data.signal,
						});
						break;
					}
				}
				return;
			}

			default:
				return;
		}
	}

	private async handleDisconnect(ws: WebSocket): Promise<void> {
		const att = this.getAttachment(ws);
		if (att?.authenticated) {
			att.authenticated = false;
			this.setAttachment(ws, att);
			const remaining = this.getAuthenticatedSockets(ws);
			this.broadcast(
				{
					type: "peer_left",
					peerId: att.peerId,
					onlineCount: remaining.length,
				},
				ws,
			);
			await this.syncRoomAlarm(ws, true);
		}
	}

	override async webSocketClose(
		ws: WebSocket,
		code: number,
		reason: string,
	): Promise<void> {
		try {
			ws.close(code, reason);
		} catch {
			// Already closed
		}
		await this.handleDisconnect(ws);
	}

	override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
		console.error(
			JSON.stringify({
				event: "websocket_error",
				error: error instanceof Error ? error.message : String(error),
			}),
		);
		try {
			ws.close(1011, "WebSocket error");
		} catch {
			// Already closed
		}
		await this.handleDisconnect(ws);
	}

	override async alarm(): Promise<void> {
		const now = Date.now();

		// Clean up any stale unauthenticated sockets
		for (const ws of this.ctx.getWebSockets()) {
			const att = this.getAttachment(ws);
			if (att && !att.authenticated && now - att.lastActivityAt >= UNAUTH_TIMEOUT_MS) {
				try {
					ws.close(4001, "auth_timeout");
				} catch {
					// Already closed
				}
			}
		}

		const authSockets = this.getAuthenticatedSockets();
		if (authSockets.length > 0) {
			const kicked: Array<{ ws: WebSocket; att: SocketAttachment }> = [];
			const remaining: Array<{ ws: WebSocket; att: SocketAttachment }> = [];

			for (const entry of authSockets) {
				if (
					!entry.att.micOn &&
					now - entry.att.lastActivityAt >= IDLE_TIMEOUT_MS
				) {
					kicked.push(entry);
				} else {
					remaining.push(entry);
				}
			}

			for (const { ws, att } of kicked) {
				att.authenticated = false;
				this.setAttachment(ws, att);
				try {
					ws.close(IDLE_CLOSE_CODE, "idle_timeout");
				} catch {
					// Already closed
				}
			}

			for (const { att } of kicked) {
				for (const { ws: targetWs } of remaining) {
					this.sendJson(targetWs, {
						type: "peer_left",
						peerId: att.peerId,
						onlineCount: remaining.length,
					});
				}
			}

			if (remaining.length > 0) {
				this.setMeta("cleanup_stage", "none");
				await this.scheduleIdleAlarmFor(remaining, true);
			} else {
				await this.scheduleEmptyRoomCleanup();
			}
			return;
		}

		const stage = this.getMeta("cleanup_stage");
		if (stage === "wipe_drawings") {
			this.ctx.storage.sql.exec("DELETE FROM ops");
			const isPrivateCreated =
				this.getMeta("kind") === "private" &&
				this.getMeta("created_at") !== null;
			if (isPrivateCreated) {
				this.setMeta("cleanup_stage", "delete_room");
				await this.ctx.storage.setAlarm(
					now + PRIVATE_ROOM_DELETE_REMAINING_MS,
				);
			} else {
				this.setMeta("cleanup_stage", "none");
			}
			return;
		}

		if (stage === "delete_room") {
			this.ctx.storage.sql.exec("DELETE FROM ops");
			this.ctx.storage.sql.exec("DELETE FROM room_meta");
		}
	}
}
