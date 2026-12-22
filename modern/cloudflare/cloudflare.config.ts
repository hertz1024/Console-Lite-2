import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "console-lite-cloud",
		compatibilityDate: "2026-01-01",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "src/worker.ts",
		assets: {
			htmlHandling: "none",
			runWorkerFirst: [
				"/api",
				"/api/*",
				"/",
				"/index",
				"/index.html",
			],
		},
		env: {
			INACTIVE_RETENTION_DAYS: bindings.text("30"),
			ARCHIVED_RETENTION_DAYS: bindings.text("14"),
			FILES: bindings.r2({
				name: "console-lite-files",
			}),
			MEETINGS: bindings.durableObject({
				/**
				 * cf migrate: `MEETINGS` binds to `MeetingDurableObject`, which this Worker exports. Use `exports.MeetingDurableObject` from `cloudflare:workers` (or `ctx.exports.MeetingDurableObject`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `MEETINGS` from `worker.env`.
				 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
				 */
				worker: "console-lite-cloud",
				exportName: "MeetingDurableObject",
			}),
			ASSETS: bindings.assets(),
		},
		exports: {
			MeetingDurableObject: exports.durableObject({
				storage: "sqlite",
			}),
		},
	},
});
