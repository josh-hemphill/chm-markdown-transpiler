import { execFileSync } from "node:child_process";
import { loadServerDocs } from "@chm-md/corpus/prepared";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { canonicalBody } from "@chm-md/corpus";
import { emitLlmsWorkspace } from "@chm-md/emit-llms";
import { loadDocs } from "@chm-md/mcp";
import { convertChm, resolveWorkspace } from "@chm-md/core";
import { emitVitePress } from "@chm-md/emit-vitepress";
import { runDoctor } from "@chm-md/cli";
import { ensurePowerCollectionsFixture } from "./ensure-fixture.js";

const rootDir = fileURLToPath(new URL("..", import.meta.url));

describe("end-to-end chm pipeline", () => {
  it("converts a real CHM, emits vitepress, and produces doctor report", async () => {
    const chmPath = await ensurePowerCollectionsFixture();
    const root = await mkdtemp(join(tmpdir(), "chm-md-e2e-project-"));
    const projectDir = join(root, ".chm-md-staging", "pc");
    await mkdir(projectDir, { recursive: true });
    const siteDir = await mkdtemp(join(tmpdir(), "chm-md-e2e-site-"));

    const first = await convertChm({ sourcePath: chmPath, outputDir: projectDir, lint: false });
    expect(first.cacheHit).toBe(false);
    expect(first.convertHash).toBeTruthy();
    expect(existsSync(join(projectDir, "convert-cache.json"))).toBe(true);

    const cached = await convertChm({ sourcePath: chmPath, outputDir: projectDir, lint: false });
    expect(cached.cacheHit).toBe(true);
    expect(cached.convertHash).toBe(first.convertHash);

    const forced = await convertChm({
      sourcePath: chmPath,
      outputDir: projectDir,
      lint: false,
      force: true,
    });
    expect(forced.cacheHit).toBe(false);
    expect(forced.convertHash).toBe(first.convertHash);

    // Preparation also runs on a conversion cache hit.
    execFileSync(process.execPath, [
      join(rootDir, "packages/cli/dist/main.js"), "convert", chmPath,
      "-o", projectDir, "--no-lint", "--prepare-mcp",
    ]);
    const snapshot = await loadServerDocs(projectDir);
    expect(snapshot.prepared).toBe(true);
    expect(snapshot.docs.topics.size).toBe(first.pageCount);

    // Reuse the real conversion cache via the normal mixed-workspace path.
    const manifestPath = join(root, "docs-workspace.json");
    await mkdir(join(root, "plain"));
    await writeFile(join(root, "plain", "intro.md"), "# Intro");
    await writeFile(join(root, "plain", "index.md"), "[Intro](intro.md)");
    const plain = { id: "plain", title: "Manual", source: "plain", routePrefix: "meter" };
    const sdk = { id: "api", title: "API", kind: "project", source: "project", routePrefix: "sdk" };
    await mkdir(join(root, "project/pages"), { recursive: true });
    for (const [file, value] of Object.entries({
      "manifest.json": '{"siteMeta":{"title":"API"}}',
      "nav.json": "[]",
      "index.json": "[]",
      "warnings.json": "[]",
      "pages/intro.md": "SDK",
    }))
      await writeFile(join(root, "project", file), value);
    const pc = { id: "pc", title: "PowerCollections", source: chmPath };
    await writeFile(manifestPath, JSON.stringify({ title: "Docs", collections: [pc, plain, sdk] }));
    const workspace = await resolveWorkspace({ manifestPath, lint: false, preservePageBody: true });
    const expected = new Map(
      workspace.collections.flatMap((c) =>
        c.project.pages.map((p) => [p.route, canonicalBody(p.body)] as const),
      ),
    );
    expect(expected.size).toBe(first.pageCount + 3);
    expect(expected.get("sdk/intro")).toBe("SDK");
    expect(expected.get("meter/intro")).toBe("# Intro");
    expect([...expected.keys()].filter((id) => id.startsWith("pc/"))).toHaveLength(first.pageCount);
    const a = join(root, "export-a"),
      b = join(root, "export-b");
    for (const outputDir of [a, b]) await emitLlmsWorkspace({ workspace, outputDir });
    for (const file of await readdir(a, { recursive: true, withFileTypes: true })) {
      if (file.isFile()) {
        const original = join(file.parentPath, file.name);
        expect((await readFile(original)).equals(await readFile(original.replace(a, b)))).toBe(true);
      }
    }
    const index = await readFile(join(a, "llms.txt"), "utf8");
    const full = await readFile(join(a, "llms-full.txt"), "utf8");
    const labels = [...full.matchAll(/^## .* \(((?:pc|meter|sdk)(?:\/[^\n]*)?)\)$/gm)].map((m) => m[1]);
    expect(labels).toHaveLength(expected.size);
    expect(new Set(labels)).toEqual(new Set(expected.keys()));
    expect(full).toContain("[Intro](./topics/meter/intro.md)");
    expect(await readFile(join(a, "topics/meter.md"), "utf8")).toBe("[Intro](meter/intro.md)");
    const linked = new Set<string>();
    for (const match of index.matchAll(/\]\(\.\/topics\/([^#)]+)\.md(?:#[^)]+)?\)/g)) {
      const id = decodeURIComponent(match[1]!);
      expect(existsSync(join(a, "topics", id + ".md"))).toBe(true);
      linked.add(id);
    }
    expect(linked).toEqual(new Set(expected.keys()));
    const reconstructed = new Map<string, string>();
    for (const line of (await readFile(join(a, "chunks.jsonl"), "utf8")).trim().split("\n")) {
      const { topicId, text } = JSON.parse(line);
      reconstructed.set(topicId, (reconstructed.get(topicId) ?? "") + text);
    }
    expect(reconstructed).toEqual(expected);
    await writeFile(
      manifestPath,
      JSON.stringify({
        title: "Docs",
        collections: [{ ...pc, kind: "project", source: ".chm-md-staging/pc" }, plain, sdk],
      }),
    );
    const served = await loadDocs(manifestPath);
    expect(new Map([...served.topics].map(([id, t]) => [id, t.body]))).toEqual(expected);

    await emitVitePress({ projectDir, outputDir: siteDir });

    const report = await runDoctor(projectDir);
    expect(report.summary.pageCount).toBeGreaterThan(0);
    expect(report.summary.tocSource).toBe("hhc");
    expect(report.summary.tableWarnings?.["layout-table-stripped"]).toBeGreaterThan(0);

    const indexMd = await import("node:fs/promises").then((fs) =>
      fs.readFile(join(siteDir, "docs", "index.md"), "utf8"),
    );
    expect(indexMd).not.toContain("layout: home");

    const configTs = await import("node:fs/promises").then((fs) =>
      fs.readFile(join(siteDir, "docs", ".vitepress", "config.ts"), "utf8"),
    );
    expect(configTs).toContain("nav:");
    expect(configTs).toContain('"Home"');
    expect(configTs).toContain('"Default topic"');
    expect(configTs).toContain('provider: "local"');
    const navBlock = configTs.slice(configTs.indexOf("nav:"), configTs.indexOf("sidebar:"));
    expect(navBlock).not.toContain('"items"');
  }, 240_000);
});
