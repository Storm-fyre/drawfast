import indexHtml from "../../index.html?raw";
import { DrawRoom } from "./room.ts";

export { DrawRoom };

function normalizeRoomParam(raw: string | null): {
	slug: string;
	doName: string;
	isPrivate: boolean;
} | null {
	if (!raw) {
		return { slug: "public", doName: "public", isPrivate: false };
	}
	const trimmed = raw.trim().toLowerCase();
	if (trimmed === "" || trimmed === "public" || trimmed === "global-room") {
		return { slug: "public", doName: "public", isPrivate: false };
	}
	const slug = trimmed
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	if (!slug || slug === "public" || slug === "global-room") {
		return null;
	}
	return { slug, doName: `priv:${slug}`, isPrivate: true };
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/health") {
			return Response.json(
				{ ok: true, service: "drawfast" },
				{
					headers: {
						"Access-Control-Allow-Origin": "*",
						"Cache-Control": "no-store",
					},
				},
			);
		}

		if (
			request.headers.get("Upgrade")?.toLowerCase() === "websocket" &&
			(url.pathname === "/" || url.pathname === "/ws")
		) {
			const room = normalizeRoomParam(url.searchParams.get("room"));
			if (!room) {
				return new Response("Invalid room name", { status: 400 });
			}

			const stub = env.DRAW_ROOM.getByName(room.doName);
			const headers = new Headers(request.headers);
			headers.set("X-DrawFast-Room", room.slug);
			headers.set("X-DrawFast-Private", room.isPrivate ? "1" : "0");

			return stub.fetch(
				new Request(request.url, {
					method: request.method,
					headers,
				}),
			);
		}

		if (
			request.method === "GET" &&
			(url.pathname === "/" || url.pathname === "/index.html")
		) {
			return new Response(indexHtml, {
				headers: {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "no-cache",
				},
			});
		}

		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
