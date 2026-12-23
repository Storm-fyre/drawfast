import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import {
	DRAWING_WIPE_DELAY_MS,
	IDLE_CLOSE_CODE,
	IDLE_TIMEOUT_MS,
	PRIVATE_ROOM_DELETE_TOTAL_MS,
} from "../src/room.ts";

type JsonMsg = Record<string, unknown>;

function createMessageQueue(ws: WebSocket) {
	const queue: JsonMsg[] = [];
	const waiters: Array<(msg: JsonMsg) => void> = [];

	ws.addEventListener("message", (event) => {
		if (typeof event.data !== "string") return;
		if (event.data === "pong") return;
		const parsed = JSON.parse(event.data) as JsonMsg;
		const waiter = waiters.shift();
		if (waiter) {
			waiter(parsed);
		} else {
			queue.push(parsed);
		}
	});

	function next(timeoutMs = 2000): Promise<JsonMsg> {
		const queued = queue.shift();
		if (queued) return Promise.resolve(queued);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = waiters.indexOf(onMsg);
				if (idx >= 0) waiters.splice(idx, 1);
				reject(new Error("Timed out waiting for WebSocket message"));
			}, timeoutMs);
			const onMsg = (msg: JsonMsg) => {
				clearTimeout(timer);
				resolve(msg);
			};
			waiters.push(onMsg);
		});
	}

	async function nextOfType(type: string, timeoutMs = 2000): Promise<JsonMsg> {
		const deadline = Date.now() + timeoutMs;
		while (true) {
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				throw new Error(`Timed out waiting for message type "${type}"`);
			}
			const msg = await next(remaining);
			if (msg.type === type) return msg;
		}
	}

	return { next, nextOfType };
}

async function openRoomSocket(room?: string) {
	const query = room ? `?room=${encodeURIComponent(room)}` : "";
	const res = await SELF.fetch(`https://drawfast.test/ws${query}`, {
		headers: { Upgrade: "websocket" },
	});
	expect(res.status).toBe(101);
	const ws = res.webSocket;
	if (!ws) throw new Error("Missing webSocket in 101 response");
	ws.accept();
	const q = createMessageQueue(ws);
	return { ws, q };
}

describe("DrawFast Worker & DrawRoom Durable Object", () => {
	it("serves /health and root HTML", async () => {
		const health = await SELF.fetch("https://drawfast.test/health");
		expect(health.status).toBe(200);
		expect(await health.json()).toEqual({ ok: true, service: "drawfast" });

		const page = await SELF.fetch("https://drawfast.test/");
		expect(page.status).toBe(200);
		expect(page.headers.get("content-type")).toContain("text/html");
	});

	it("relays live chunks, persists strokes/shapes/fills, supports undo & clear_mine", async () => {
		const a = await openRoomSocket("public");
		const b = await openRoomSocket("public");

		a.ws.send(JSON.stringify({ type: "join", clientId: "alice" }));
		const aJoined = await a.q.nextOfType("joined");
		expect(aJoined.room).toBe("public");
		expect(aJoined.isPrivate).toBe(false);
		await a.q.nextOfType("sync");

		b.ws.send(JSON.stringify({ type: "join", clientId: "bob" }));
		const bJoined = await b.q.nextOfType("joined");
		expect(bJoined.onlineCount).toBe(2);
		await b.q.nextOfType("sync");
		const aSawBob = await a.q.nextOfType("peer_joined");
		expect((aSawBob.peer as JsonMsg).peerId).toBe(bJoined.peerId);

		// Live chunk relay (no SQLite write)
		a.ws.send(
			JSON.stringify({
				type: "stroke_chunk",
				opId: "s1",
				tool: "pen",
				color: "#FF3B30",
				width: 4,
				points: [
					[10, 20],
					[30, 40],
				],
			}),
		);
		const chunk = await b.q.nextOfType("stroke_chunk");
		expect(chunk.opId).toBe("s1");
		expect(chunk.color).toBe("#FF3B30");

		// Commit stroke + circle + fill bucket
		a.ws.send(
			JSON.stringify({
				type: "op_commit",
				op: {
					kind: "stroke",
					opId: "s1",
					tool: "pen",
					color: "#FF3B30",
					width: 4,
					points: [
						[10, 20],
						[30, 40],
					],
				},
			}),
		);
		expect((await b.q.nextOfType("op_commit")).op).toMatchObject({
			kind: "stroke",
			opId: "s1",
			clientId: "alice",
		});

		b.ws.send(
			JSON.stringify({
				type: "op_commit",
				op: {
					kind: "shape",
					opId: "sh1",
					shape: "circle",
					color: "#007AFF",
					width: 4,
					filled: true,
					x0: 100,
					y0: 100,
					x1: 250,
					y1: 250,
				},
			}),
		);
		expect((await a.q.nextOfType("op_commit")).op).toMatchObject({
			kind: "shape",
			shape: "circle",
			filled: true,
			clientId: "bob",
		});

		a.ws.send(
			JSON.stringify({
				type: "op_commit",
				op: {
					kind: "fill",
					opId: "f1",
					color: "#34C759",
					x: 500,
					y: 500,
				},
			}),
		);
		expect((await b.q.nextOfType("op_commit")).op).toMatchObject({
			kind: "fill",
			opId: "f1",
			clientId: "alice",
		});

		// Alice undo removes only f1
		a.ws.send(JSON.stringify({ type: "undo" }));
		const syncAfterUndo = await a.q.nextOfType("sync");
		expect((syncAfterUndo.ops as JsonMsg[]).map((o) => o.opId)).toEqual([
			"s1",
			"sh1",
		]);
		await b.q.nextOfType("sync");

		// Alice clear_mine keeps Bob's circle
		a.ws.send(JSON.stringify({ type: "clear_mine" }));
		const syncAfterClear = await b.q.nextOfType("sync");
		expect((syncAfterClear.ops as JsonMsg[]).map((o) => o.opId)).toEqual([
			"sh1",
		]);

		a.ws.close(1000, "done");
		b.ws.close(1000, "done");
	});

	it("enforces private room password, passwordless invite links, voice signaling, and 30s/5m cleanup alarms", async () => {
		const roomName = "secret-squad";
		const creator = await openRoomSocket(roomName);

		// Joining nonexistent private room fails
		creator.ws.send(
			JSON.stringify({
				type: "join",
				action: "join",
				password: "nope",
				clientId: "host1",
			}),
		);
		expect((await creator.q.nextOfType("auth_error")).code).toBe(
			"ROOM_NOT_FOUND",
		);

		// Creating private room succeeds and issues inviteToken
		creator.ws.send(
			JSON.stringify({
				type: "join",
				action: "create",
				password: "mypassword",
				clientId: "host1",
			}),
		);
		const createdMsg = await creator.q.nextOfType("joined");
		expect(createdMsg.isPrivate).toBe(true);
		expect(createdMsg.isCreator).toBe(true);
		const inviteToken = createdMsg.inviteToken as string;
		expect(inviteToken.length).toBeGreaterThan(10);
		await creator.q.nextOfType("sync");

		// Duplicate create is rejected
		const intruder = await openRoomSocket(roomName);
		intruder.ws.send(
			JSON.stringify({
				type: "join",
				action: "create",
				password: "other",
				clientId: "eve",
			}),
		);
		expect((await intruder.q.nextOfType("auth_error")).code).toBe("ROOM_EXISTS");

		// Wrong password is rejected
		intruder.ws.send(
			JSON.stringify({
				type: "join",
				action: "join",
				password: "wrong",
				clientId: "eve",
			}),
		);
		expect((await intruder.q.nextOfType("auth_error")).code).toBe(
			"INVALID_PASSWORD",
		);
		intruder.ws.close(1000, "bye");

		// Friend joins via passwordless invite token
		const friend = await openRoomSocket(roomName);
		friend.ws.send(
			JSON.stringify({
				type: "join",
				action: "join",
				invite: inviteToken,
				clientId: "guest1",
			}),
		);
		const friendJoined = await friend.q.nextOfType("joined");
		expect(friendJoined.isPrivate).toBe(true);
		expect(friendJoined.isCreator).toBe(false);
		expect(friendJoined.inviteToken).toBe(inviteToken);
		await friend.q.nextOfType("sync");
		await creator.q.nextOfType("peer_joined");

		// WebRTC voice signaling relays directly to targetPeerId
		creator.ws.send(
			JSON.stringify({
				type: "voice_signal",
				targetPeerId: friendJoined.peerId,
				signal: { type: "offer", sdp: "v=0-fake-sdp" },
			}),
		);
		const forwarded = await friend.q.nextOfType("voice_signal");
		expect(forwarded.senderPeerId).toBe(createdMsg.peerId);
		expect((forwarded.signal as JsonMsg).type).toBe("offer");

		// Commit a drawing in the private room
		creator.ws.send(
			JSON.stringify({
				type: "op_commit",
				op: {
					kind: "shape",
					opId: "rect1",
					shape: "rect",
					color: "#000000",
					width: 4,
					filled: false,
					x0: 20,
					y0: 20,
					x1: 200,
					y1: 200,
				},
			}),
		);
		await friend.q.nextOfType("op_commit");

		// Both disconnect -> schedules 30s drawing wipe alarm
		creator.ws.close(1000, "leave");
		friend.ws.close(1000, "leave");
		await new Promise((r) => setTimeout(r, 30));

		const stub = env.DRAW_ROOM.getByName(`priv:${roomName}`);

		// Trigger Alarm 1 (30s): drawings wiped, room still exists with password
		const ranWipe = await runDurableObjectAlarm(stub);
		expect(ranWipe).toBe(true);

		const checkAfterWipe = await openRoomSocket(roomName);
		checkAfterWipe.ws.send(
			JSON.stringify({
				type: "join",
				action: "join",
				password: "mypassword",
				clientId: "host1",
			}),
		);
		await checkAfterWipe.q.nextOfType("joined");
		const wipedSync = await checkAfterWipe.q.nextOfType("sync");
		expect(wipedSync.ops).toEqual([]);

		// Leave again -> run Alarm 1 (30s wipe) then Alarm 2 (5m delete room)
		checkAfterWipe.ws.close(1000, "leave");
		await new Promise((r) => setTimeout(r, 30));

		expect(await runDurableObjectAlarm(stub)).toBe(true); // 30s wipe
		expect(await runDurableObjectAlarm(stub)).toBe(true); // 5m delete room

		// Room is now deleted -> join returns ROOM_NOT_FOUND
		const afterDelete = await openRoomSocket(roomName);
		afterDelete.ws.send(
			JSON.stringify({
				type: "join",
				action: "join",
				password: "mypassword",
				clientId: "host1",
			}),
		);
		expect((await afterDelete.q.nextOfType("auth_error")).code).toBe(
			"ROOM_NOT_FOUND",
		);
		afterDelete.ws.close(1000, "done");
	});

	it("supports host/admin undo_any sequentially and disconnects 10m-idle tabs then wipes after 1m", async () => {
		expect(DRAWING_WIPE_DELAY_MS).toBe(60_000);
		expect(PRIVATE_ROOM_DELETE_TOTAL_MS).toBe(300_000);
		expect(IDLE_TIMEOUT_MS).toBe(600_000);

		const roomName = "idle-undo-room";
		const host = await openRoomSocket(roomName);
		host.ws.send(
			JSON.stringify({
				type: "join",
				action: "create",
				password: "pw",
				clientId: "host_u",
			}),
		);
		const hostJoined = await host.q.nextOfType("joined");
		const invite = hostJoined.inviteToken as string;
		await host.q.nextOfType("sync");

		const guest = await openRoomSocket(roomName);
		guest.ws.send(
			JSON.stringify({
				type: "join",
				action: "join",
				invite,
				clientId: "guest_u",
			}),
		);
		await guest.q.nextOfType("joined");
		await guest.q.nextOfType("sync");
		await host.q.nextOfType("peer_joined");

		// Host draws op1, guest draws op2
		host.ws.send(
			JSON.stringify({
				type: "op_commit",
				op: {
					kind: "fill",
					opId: "op1",
					color: "#FFCC00",
					x: 10,
					y: 10,
				},
			}),
		);
		await guest.q.nextOfType("op_commit");

		guest.ws.send(
			JSON.stringify({
				type: "op_commit",
				op: {
					kind: "fill",
					opId: "op2",
					color: "#007AFF",
					x: 20,
					y: 20,
				},
			}),
		);
		await host.q.nextOfType("op_commit");

		// Guest cannot run undo_any (ignored)
		guest.ws.send(JSON.stringify({ type: "undo_any" }));

		// Host runs undo_any -> removes guest's op2 first!
		host.ws.send(JSON.stringify({ type: "undo_any" }));
		const sync1 = await host.q.nextOfType("sync");
		expect((sync1.ops as JsonMsg[]).map((o) => o.opId)).toEqual(["op1"]);
		await guest.q.nextOfType("sync");

		// Track close event on idle sockets
		const hostClosed = new Promise<number>((resolve) => {
			host.ws.addEventListener("close", (e) => resolve(e.code));
		});
		const guestClosed = new Promise<number>((resolve) => {
			guest.ws.addEventListener("close", (e) => resolve(e.code));
		});

		// Backdate both sockets beyond 10 min idle inside the Durable Object
		const stub = env.DRAW_ROOM.getByName(`priv:${roomName}`);
		await runInDurableObject(stub, async (_instance, state) => {
			const past = Date.now() - IDLE_TIMEOUT_MS - 5_000;
			for (const sock of state.getWebSockets()) {
				const att = sock.deserializeAttachment() as Record<string, unknown>;
				sock.serializeAttachment({ ...att, lastActivityAt: past });
			}
		});

		// Alarm 1: idle sweep disconnects both inactive users with code 4000
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await hostClosed).toBe(IDLE_CLOSE_CODE);
		expect(await guestClosed).toBe(IDLE_CLOSE_CODE);

		// Alarm 2: 1-minute empty-room drawing wipe removes op1
		expect(await runDurableObjectAlarm(stub)).toBe(true);

		// Rejoin to confirm drawing is wiped while private room still exists (< 5m)
		const check = await openRoomSocket(roomName);
		check.ws.send(
			JSON.stringify({
				type: "join",
				action: "join",
				password: "pw",
				clientId: "host_u",
			}),
		);
		await check.q.nextOfType("joined");
		const checkSync = await check.q.nextOfType("sync");
		expect(checkSync.ops).toEqual([]);
		check.ws.close(1000, "done");
	});
});
