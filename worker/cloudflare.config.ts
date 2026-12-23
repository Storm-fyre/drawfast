import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "drawfast",
		compatibilityDate: "2026-12-23",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint,
		workersDev: true,
		observability: {
			enabled: true,
			logs: {
				enabled: true,
				headSamplingRate: 1,
			},
			traces: {
				enabled: true,
				headSamplingRate: 0.1,
			},
		},
		exports: {
			DrawRoom: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			DRAW_ROOM: bindings.durableObject({
				worker: "drawfast",
				exportName: "DrawRoom",
			}),
		},
	},
});
