import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX_TRACKED_FILE_BYTES = 1024 * 1024; // 1 MB
const OVERSIZED_ALLOWLIST = new Set([
  "services/agents/agent/src/video.generated.ts",
]);

function findOversizedEntries(entries, maxBytes, allowList = new Set()) {
  return entries.filter(
    ({ path, size }) => !allowList.has(path) && size > maxBytes,
  );
}

describe("repository smoke checks", () => {
  it("has a valid README.md that links to the demo without dead local media", () => {
    const readmePath = join(process.cwd(), "README.md");
    expect(existsSync(readmePath)).toBe(true);
    const content = readFileSync(readmePath, "utf8");
    expect(content.trim().length).toBeGreaterThan(0);
    expect(content).toContain("https://helpdock.flisk.si");
    expect(content).not.toContain("docs/demo.gif");
  });

  it("has valid package.json if present", () => {
    const pkgPath = join(process.cwd(), "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      expect(typeof pkg.name).toBe("string");
    }
  });

  it("flags oversized files outside the allowlist", () => {
    const oversized = findOversizedEntries(
      [
        { path: "docs/demo.gif", size: 4_596_329 },
        { path: "services/agents/agent/src/video.generated.ts", size: 2_192_828 },
        { path: "README.md", size: 8_000 },
      ],
      MAX_TRACKED_FILE_BYTES,
      OVERSIZED_ALLOWLIST,
    );
    expect(oversized).toEqual([{ path: "docs/demo.gif", size: 4_596_329 }]);
  });

  it("has no tracked files larger than 1 MB outside the allowlist", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], {
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean)
      .map((path) => ({
        path,
        size: statSync(join(process.cwd(), path)).size,
      }));

    const oversized = findOversizedEntries(
      tracked,
      MAX_TRACKED_FILE_BYTES,
      OVERSIZED_ALLOWLIST,
    );
    expect(oversized).toEqual([]);
  });
});