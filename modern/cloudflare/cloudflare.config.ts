import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig(({ mode }) => {
	const isLocalMode = mode === "local";

	return {
		worker: {
			name: "console-lite-cloud",
			compatibilityDate: "2026-01-01",
			compatibilityFlags: [
				"nodejs_compat",
			],
			entrypoint: "src/worker.ts",
			...(isLocalMode ? {} : {
				domains: [
					"console.hertzmun.xyz",
				],
			}),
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
			observability: {
				enabled: true,
				logs: {
					enabled: true,
				},
				traces: {
					enabled: true,
					headSamplingRate: 0.05,
				},
				issues: {
					enabled: true,
				},
			},
			env: {
				INACTIVE_RETENTION_DAYS: bindings.text("30"),
				ARCHIVED_RETENTION_DAYS: bindings.text("14"),
				...(isLocalMode ? {} : {
					WEB_ORIGIN: bindings.text("https://console.hertzmun.xyz"),
				}),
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
	};
});
