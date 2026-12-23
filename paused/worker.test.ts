import { describe, expect, it } from "bun:test";
import worker, { BACK_ON, TARGET } from "./worker.js";

const call = (path: string, method = "GET") =>
	worker.fetch(new Request(`https://helpdock.flisk.si${path}`, { method }));

describe("paused Helpdock", () => {
	it("shows a short plain page with a 503 and a link to flisk.sh", async () => {
		for (const path of ["/", "/flisk-sh/flisk/tree/main/docs/", "/docs"]) {
			const res = await call(path);
			expect(res.status).toBe(503);
			expect(res.headers.get("retry-after")).toContain("01 Jan 2027");
			expect(res.headers.get("content-type")).toContain("text/html");
			const html = await res.text();
			expect(html).toContain(`<h1>Helpdock is resting until ${BACK_ON}</h1>`);
			expect(html).toContain(`href="${TARGET}"`);
			expect(html).toContain("width=device-width");
		}
		expect(TARGET).toBe("https://flisk.sh/");
	});

	it("answers /mcp and /answer with a JSON 503 instead of a redirect", async () => {
		for (const path of ["/mcp", "/answer"]) {
			const res = await call(path, "POST");
			expect(res.status).toBe(503);
			expect(res.headers.get("retry-after")).toContain("01 Jan 2027");
			expect(res.headers.get("content-type")).toContain("application/json");
			expect((await res.json()).error).toBe(`Helpdock is paused until ${BACK_ON}.`);
		}
	});

	it("reports not ready for health checks", async () => {
		expect((await call("/ready")).status).toBe(503);
	});

	it("carries the baseline security headers on the page, 503s and probes", async () => {
		for (const [path, method] of [["/", "GET"], ["/mcp", "POST"], ["/ready", "GET"]]) {
			const res = await call(path, method);
			expect(res.headers.get("x-content-type-options")).toBe("nosniff");
			expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
			expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
			expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
			expect(res.headers.get("permissions-policy")).toBe("camera=(), microphone=(), geolocation=()");
			expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
		}
	});

	it("uses Flisk Sans from the shared stylesheet and tells visitors GitHub receives their IP address", async () => {
		const link = '<link rel="stylesheet" href="https://flisk.si/assets/fonts/flisk-sans.css?v=1">';
		for (const path of ["/", "/docs", "/flisk-sh/flisk/tree/main/docs/"]) {
			const res = await call(path);
			expect(res.status).toBe(503);
			expect(res.headers.get("retry-after")).toBe("Fri, 01 Jan 2027 00:00:00 GMT");
			const html = await res.text();
			expect(html).toContain(link);
			expect(html.indexOf(link)).toBeLessThan(html.indexOf("<style>"));
			expect(html).toContain('font:400 18px/1.5 "Flisk Sans",system-ui,sans-serif');
			expect(html).not.toContain("font:18px/1.5 system-ui");
			expect(html).toContain("h1{font-size:1.9rem;font-weight:450;letter-spacing:-.016em;");
			expect(html).toContain("loads from GitHub (raw.githubusercontent.com, stylesheet from flisk.si), so GitHub receives your IP address.");
			expect(html).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
			expect(html).not.toContain("@font-face");
			expect(html).not.toContain("FontFace(");
		}
	});

	it("keeps a CSP that cannot block the stylesheet or the font", async () => {
		const csp = (await call("/")).headers.get("content-security-policy") ?? "";
		const style = /(?:^|;\s*)style-src([^;]*)/.exec(csp)?.[1];
		const font = /(?:^|;\s*)font-src([^;]*)/.exec(csp)?.[1];
		const fallback = /(?:^|;\s*)default-src([^;]*)/.exec(csp)?.[1];
		// today the policy is only frame-ancestors; if style-src, font-src or default-src are ever added they must list the hosts
		for (const [src, host] of [[style, "https://flisk.si"], [font, "https://raw.githubusercontent.com"]] as const)
			if (src !== undefined || fallback !== undefined) expect(src ?? fallback).toContain(host);
	});
});
