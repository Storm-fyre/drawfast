import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [cloudflare()],
	server: {
		fs: {
			allow: [".."],
		},
	},
	lint: {
		options: { typeAware: true, typeCheck: true },
	},
});
