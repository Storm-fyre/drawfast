import indexHtml from "../../index.html?raw";
import { DrawRoom } from "./room.ts";

export { DrawRoom };

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#5ac8fa"/><stop offset="50%" stop-color="#4c8dff"/><stop offset="100%" stop-color="#a855f7"/></linearGradient></defs><rect x="2" y="2" width="60" height="60" rx="15" fill="#1c1f2e" stroke="#353b57" stroke-width="2.5"/><path d="M11 49 C16 49 18 45 22 44 C31 42 37 51 53 47" stroke="url(#g)" stroke-width="6.5" stroke-linecap="round" fill="none"/><path d="M13 24 L25 24" stroke="#5ac8fa" stroke-width="3.5" stroke-linecap="round"/><path d="M16 17 L24 17" stroke="#a855f7" stroke-width="3" stroke-linecap="round" opacity="0.85"/><path d="M44 12 L52 20 L31 41 L21 43 L23 33 Z" fill="#ffffff"/><path d="M40 16 L48 24" stroke="#4c8dff" stroke-width="3.5" stroke-linecap="round"/><path d="M21 43 L26 42 L22 38 Z" fill="#5ac8fa"/></svg>`;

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
			(url.pathname === "/favicon.svg" || url.pathname === "/favicon.ico")
		) {
			return new Response(FAVICON_SVG, {
				headers: {
					"Content-Type": "image/svg+xml; charset=utf-8",
					"Cache-Control": "public, max-age=86400",
				},
			});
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
