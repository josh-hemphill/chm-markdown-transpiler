import { prepareDocs, loadServerDocs } from "@chm-md/corpus/prepared";
import { rename, utimes, stat } from "node:fs/promises";
import { it, expect, afterEach } from "vitest";
import { mkdtemp, readFile, writeFile, mkdir, rm, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { loadProject, resolveWorkspace } from "@chm-md/core";
import { canonicalBody, buildCorpus, chunks } from "@chm-md/corpus";
import { emitLlms, emitLlmsWorkspace } from "@chm-md/emit-llms";
import { loadDocs } from "@chm-md/mcp";

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});
const cli = resolve("packages/cli/dist/main.js");
const server = resolve("packages/mcp/dist/main.js");
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "chm-docs-"));
  roots.push(root);
  const projectDir = join(root, "a"),
    pages = join(projectDir, "pages"),
    plain = join(root, "b");
  await mkdir(pages, { recursive: true });
  await mkdir(plain);
  const nav = [
    { text: "One", link: "/intro" },
    { text: "Alias", link: "/intro#lost" },
  ];
  for (const [name, data] of Object.entries({
    manifest: { siteMeta: { title: "Test", converterVersion: "0.3.0" } },
    nav,
    index: [],
    warnings: [],
  }))
    await writeFile(join(projectDir, name + ".json"), JSON.stringify(data));
  await writeFile(join(pages, "intro.md"), "---\ntitle: Intro\nsourcePath: intro.md\n---\nAPI API twin");
  await writeFile(join(plain, "intro.md"), "API other twin");
  const collections = [
    { id: "a", title: "SDK", routePrefix: "sdk", source: "a", kind: "project" },
    { id: "b", title: "Meter", routePrefix: "meter", source: "b", kind: "markdown" },
  ];
  const manifestPath = join(root, "docs-workspace.json");
  await writeFile(manifestPath, JSON.stringify({ title: "Docs", collections }));
  return { root, projectDir, plain, pages, manifestPath, collections };
}

it("exports aliases once, folds index and rewrites only document links in each collection", async () => {
  const { root, manifestPath, pages, plain } = await setup();
  await writeFile(join(plain, "index.md"), "[Intro](intro.md)");
  await writeFile(join(pages, "index.md"), "[Intro](/intro)\n\n`[Intro](/intro)`");
  const outputDir = join(root, "export"),
    report = join(root, "run.json");
  execFileSync(process.execPath, [
    cli,
    "emit",
    "llms",
    "--workspace",
    manifestPath,
    "-o",
    outputDir,
    "--report",
    report,
  ]);
  expect(JSON.parse(await readFile(report, "utf8"))).toMatchObject({
    emitter: "llms",
    pageCount: 4,
    collectionCount: 2,
  });
  const read = (name: string) => readFile(join(outputDir, name), "utf8");
  expect(await read("topics/sdk.md")).toBe("[Intro](sdk/intro.md)\n\n`[Intro](/intro)`");
  expect(await read("topics/meter.md")).toBe("[Intro](meter/intro.md)");
  const index = await read("llms.txt");
  expect(index.match(/\.\/topics\/sdk\/intro\.md/g)).toHaveLength(2);
  expect(index).not.toContain("#lost");
  expect((await read("llms-full.txt")).match(/API API/g)).toHaveLength(1);
  const record = JSON.parse((await read("chunks.jsonl")).split("\n")[0]!);
  expect(record).toMatchObject({
    topicId: "sdk/intro",
    schemaVersion: 1,
    tocPaths: [
      ["SDK", "One"],
      ["SDK", "Alias"],
    ],
    chunkId: createHash("sha256")
      .update(JSON.stringify([1, "sdk/intro", 0, "API API twin"]))
      .digest("hex"),
  });
  const workspace = await resolveWorkspace({ manifestPath });
  workspace.collections[1]!.project.pages[0]!.route = "sdk/intro";
  await expect(emitLlmsWorkspace({ workspace, outputDir: join(root, "bad") })).rejects.toThrow(
    /Duplicate/,
  );
  expect(spawnSync(process.execPath, [cli, "emit", "invalid", root, "-o", outputDir]).status).toBe(1);
});
it("preserves atomic Markdown, HTML and stable IDs including empty and unlisted topics", async () => {
  const { pages, projectDir } = await setup();
  const big = "λ".repeat(3000);
  const blocks = [
    "~~~ts\n" + big + "\n~~~",
    "````\n```\n" + big + "\n````",
    "| a | b |\n|---|---|\n| x\\|y | " + big + " |",
    "<table>\n\n<tr><td>" + big + "</td></tr>\n\n</table>",
    "    " + big,
    "```\n" + big,
  ];
  const body = ["# Top", "## Next", "~~~\nsmall\n~~~", "a | b\n---|---\nx | y", ...blocks].join("\n\n");
  await writeFile(join(pages, "intro.md"), body);
  const get = async () => buildCorpus(await loadProject(projectDir));
  const records = [...chunks((await get()).topics.get("intro")!)];
  expect(records.map((r) => r.text).join("")).toBe(body);
  for (const block of blocks)
    expect(records.some((r) => r.oversize && r.text.includes(block))).toBe(true);
  expect(records.at(-1)?.headingPath).toEqual(["Top", "Next"]);
  for (const r of records)
    expect(Buffer.from(body).subarray(r.startByte, r.endByte).toString()).toBe(r.text);
  for (const id of ["z", "a"]) await writeFile(join(pages, id + ".md"), "");
  const corpus = await get();
  expect([...corpus.topics.keys()]).toEqual(["intro", "a", "z"]);
  expect([...chunks(corpus.topics.get("intro")!)]).toEqual(records);
  expect(canonicalBody("---\nordinary prose\n---\n")).toBe("---\nordinary prose\n---\n");
  expect(corpus.warnings.join()).toContain("Empty topic");
  await rm(join(projectDir, "nav.json"));
  await expect(get()).rejects.toThrow("nav.json");
});
it("uses actual stdio, ranks unequal scores before lexical ties, paginates and rejects invalid calls", async () => {
  const { root, pages } = await setup();
  const text = 'x😀"\n'.repeat(16000);
  await writeFile(join(pages, "large.md"), text);
  const before = await readdir(root, { recursive: true });
  const client = new Client({ name: "test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      "--permission",
      "--allow-fs-read=*",
      "--require",
      resolve("fixtures/stdio-guard.cjs"),
      server,
      root,
    ],
  });
  await client.connect(transport);
  try {
    const call = async (name: string, args: Record<string, unknown> = {}, fail = false) => {
      const response = await client.callTool({ name, arguments: args });
      expect(!!response.isError).toBe(fail);
      if (!fail) return JSON.parse((response.content as { text: string }[])[0]!.text);
    };
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
      "get_topic",
      "search",
      "toc",
    ]);
    const ids = async (query: string) =>
      (await call("search", { query })).items.map((x: any) => x.topicId);
    expect(await ids("API")).toEqual(["sdk/intro", "meter/intro"]);
    expect(await ids("twin")).toEqual(["meter/intro", "sdk/intro"]);
    expect(await ids("other")).toEqual(["meter/intro"]);
    expect(await ids("absent")).toEqual([]);
    const hit = await call("search", { query: "API", limit: 1 });
    expect(hit.items[0].topicId).toBe("sdk/intro");
    expect((await call("search", { query: "API", cursor: hit.nextCursor })).items[0].topicId).toBe(
      "meter/intro",
    );
    await call("search", { query: "twin", cursor: hit.nextCursor }, true);
    await call("search", { query: "API", cursor: hit.nextCursor + "x" }, true);
    await call("search", { query: "  " }, true);
    await call("toc", { limit: 51 }, true);
    const first = await call("toc", { limit: 1 });
    expect((await call("toc", { cursor: first.nextCursor })).items[0].title).toBe("Meter");
    const nodes = (await call("toc", { parentId: first.items[0].nodeId })).items;
    expect(nodes[0].topicId).toBe(nodes[1].topicId);
    expect(nodes[0].nodeId).not.toBe(nodes[1].nodeId);
    expect((await call("get_topic", { topicId: nodes[0].topicId })).text).toBe("API API twin");
    let cursor,
      whole = "";
    do {
      const page = await call("get_topic", { topicId: "sdk/large", cursor });
      whole += page.text;
      cursor = page.nextCursor;
    } while (cursor);
    expect(whole).toBe(text);
    const slice = await call("get_topic", { topicId: "sdk/large" });
    await call("get_topic", { topicId: "meter/intro", cursor: slice.nextCursor }, true);
    await call("toc", { parentId: first.items[0].nodeId, cursor: first.nextCursor }, true);
    for (const topicId of ["../", "missing"]) await call("get_topic", { topicId }, true);
    await call("search", { query: "x".repeat(257) }, true);
    await call("search", { query: "API", cursor: first.nextCursor }, true);
    await call("toc", { cursor: "bad" }, true);
    await call("toc", { parentId: "missing" }, true);
  } finally {
    await client.close();
  }
  expect(await readdir(root, { recursive: true })).toEqual(before);
});
it("rejects raw CHMs, escaping sources, symlinks and unsafe output before writes", async () => {
  const { root, manifestPath, projectDir, collections } = await setup();
  await expect(emitLlms({ projectDir, outputDir: join(projectDir, "nested") })).rejects.toThrow(
    "overlaps",
  );
  await symlink(projectDir, join(root, "link"));
  await expect(emitLlms({ projectDir, outputDir: join(root, "link", "out") })).rejects.toThrow(
    "Symlink",
  );
  await symlink(manifestPath, join(projectDir, "assets.json"));
  await expect(loadDocs(projectDir)).rejects.toThrow("link");
  for (const source of ["manual.chm", "../outside"]) {
    await writeFile(
      manifestPath,
      JSON.stringify({ title: "X", collections: [{ ...collections[0], kind: undefined, source }] }),
    );
    await expect(loadDocs(root)).rejects.toThrow(/Convert|outside/);
  }
  expect(await readdir(root)).not.toContain(".chm-md-staging");
});

it("budgets complete HTML tables before grouping, rejects stale anchors and retains query strings", async () => {
  const { root, projectDir, pages, plain, manifestPath } = await setup();
  const paragraph = "a".repeat(3000) + "\n\n";
  const table = "<table>\n\n<tr><td>" + "x".repeat(2000) + "</td></tr>\n\n</table>";
  await writeFile(
    join(projectDir, "nav.json"),
    JSON.stringify([
      { text: "Current", link: "/intro#present" },
      { text: "Stale", link: "/intro#lost" },
    ]),
  );
  await writeFile(
    join(pages, "intro.md"),
    '---\noriginalIds: ["lost"]\nheadingIds: [{"id":"lost"}]\n---\n' +
      paragraph +
      table +
      "\n\n# Present",
  );
  const corpus = buildCorpus(await loadProject(projectDir));
  expect([...chunks(corpus.topics.get("intro")!)].map((c) => c.text)).toEqual([
    paragraph,
    table + "\n\n",
    "# Present",
  ]);
  expect(corpus.toc[0]?.anchor).toBe("present");
  expect(corpus.toc[1]?.anchor).toBeUndefined();
  expect(corpus.warnings.join()).toContain("Missing anchor");
  await writeFile(join(plain, "intro.md"), "# Intro");
  await writeFile(join(plain, "index.md"), "[Details](intro.md?view=all#intro)");
  const outputDir = join(root, "dest");
  await emitLlmsWorkspace({ workspace: await resolveWorkspace({ manifestPath }), outputDir });
  expect(await readFile(join(outputDir, "topics/meter.md"), "utf8")).toContain(
    "(meter/intro.md?view=all#intro)",
  );
  expect(await readFile(join(outputDir, "llms-full.txt"), "utf8")).toContain(
    "(./topics/meter/intro.md?view=all#intro)",
  );
  const tocText = await readFile(join(outputDir, "llms.txt"), "utf8");
  expect(tocText).not.toContain("#lost");
  expect(tocText).toContain("sdk/intro.md#present");
  expect(await readFile(join(outputDir, "topics/sdk/intro.md"), "utf8")).toContain("# Present");
});
it("keeps malformed protocol input and oversized response envelopes bounded", async () => {
  const { root, pages } = await setup();
  await writeFile(join(pages, "intro.md"), "x".repeat(24000));
  const id = "a".repeat(50000);
  const request = {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "get_topic", arguments: { topicId: "sdk/intro" } },
  };
  const run = spawnSync(process.execPath, [server, root], {
    input: "{bad json\n" + JSON.stringify(request) + "\n",
    encoding: "utf8",
    timeout: 10000,
  });
  expect(run.status).toBe(0);
  expect(run.stderr).toContain("Invalid MCP message");
  expect(run.stderr.length).toBeLessThan(512);
  expect(Buffer.byteLength(run.stdout)).toBeLessThanOrEqual(65536);
  expect(JSON.parse(run.stdout)).toMatchObject({ id, error: { code: -32600 } });
});

it("validates workspace JSON before resolving collections or staging", async () => {
  const { root, manifestPath, collections } = await setup();
  for (const bad of [
    "{",
    "null",
    '{"collections":{}}',
    '{"title":"Docs","collections":[{"source":123}]}',
  ]) {
    await writeFile(manifestPath, bad);
    await expect(loadDocs(root)).rejects.toThrow();
  }
  await writeFile(manifestPath, " ".repeat(1024 * 1024 + 1));
  await expect(loadDocs(root)).rejects.toThrow("1 MiB");
  collections[1]!.routePrefix = "sdk";
  await writeFile(manifestPath, JSON.stringify({ title: "Mixed", collections }));
  await expect(loadDocs(root)).rejects.toThrow("Duplicate route");
  expect(await readdir(root)).not.toContain(".chm-md-staging");
});

it("rewrites nested destinations in source order and preserves malformed frontmatter as prose", async () => {
  const { root, projectDir, pages, plain, manifestPath } = await setup();
  const raw = "---\n[not: valid YAML\n---\nHello";
  await writeFile(join(pages, "intro.md"), raw);
  expect((await loadDocs(projectDir)).topics.get("intro")!.body).toBe(raw);
  await writeFile(join(plain, "index.md"), "[![Img](intro.md)](intro.md?more)");
  const outputDir = join(root, "out");
  await emitLlmsWorkspace({ workspace: await resolveWorkspace({ manifestPath }), outputDir });
  expect(await readFile(join(outputDir, "topics/meter.md"), "utf8")).toBe(
    "[![Img](meter/intro.md)](meter/intro.md?more)",
  );
});
it("keeps a complete block at the exact 4096-byte boundary", async () => {
  const { projectDir, pages } = await setup();
  const block = "~~~\n" + "x".repeat(4087) + "\n~~~\n";
  expect(Buffer.byteLength(block)).toBe(4096);
  await writeFile(join(pages, "intro.md"), block + "after");
  const records = [...chunks((await loadDocs(projectDir)).topics.get("intro")!)];
  expect(records.map((r) => [r.text, r.oversize])).toEqual([
    [block, false],
    ["after", false],
  ]);
});

it("retains invalid converter-like YAML and rewrites encoded query destinations without shifting spans", async () => {
  const { root, plain, pages, manifestPath, projectDir } = await setup();
  const raw = '---\ntitle: "unterminated\nchmTopic: "anything"\n---\nHello';
  await writeFile(join(pages, "intro.md"), raw);
  const topic = (await loadDocs(projectDir)).topics.get("intro")!;
  expect([...chunks(topic)].map((c) => c.text).join("")).toBe(raw);
  const link = '[query](intro.md?first=1&amp;two=2 "title")';
  await writeFile(join(plain, "index.md"), link);
  const outputDir = join(root, "rendered");
  await emitLlmsWorkspace({ workspace: await resolveWorkspace({ manifestPath }), outputDir });
  expect(await readFile(join(outputDir, "topics/meter.md"), "utf8")).toBe(
    link.replace("intro.md", "meter/intro.md"),
  );
  expect(await readFile(join(outputDir, "llms-full.txt"), "utf8")).toContain(
    link.replace("intro.md", "./topics/meter/intro.md"),
  );
});

it("ends a split HTML table at its inline closing tag and distinguishes repeated headings", async () => {
  const { pages, projectDir } = await setup();
  const table = "<table>\n\ncell</table>\n\n";
  await writeFile(join(pages, "intro.md"), table + "# Heading\n\na\n\n# Heading\n\nb");
  const topic = (await loadDocs(projectDir)).topics.get("intro")!;
  expect(topic.sections.map((s) => s.anchor)).toEqual([null, "heading", "heading-1"]);
  expect(topic.sections[0]?.text).toBe(table);
});

it("preserves numeric query entities and ignores anchor lookalikes in code and attributes", async () => {
  const { root, plain, pages, manifestPath, projectDir } = await setup();
  const raw =
    '# Example `{#lost}`\n\n<span data-id="lost" title=\'id="lost"\'></span>\n\n<a id="visible"></a>';
  await writeFile(join(pages, "intro.md"), raw);
  const topic = (await loadDocs(projectDir)).topics.get("intro")!;
  expect(topic.anchors.has("lost")).toBe(false);
  expect(topic.anchors.has("visible")).toBe(true);
  await writeFile(join(plain, "intro.md"), "# Introduction");
  await writeFile(join(plain, "index.md"), "[Details](intro.md?first=1&#38;two=2#introduction)");
  const outputDir = join(root, "rendered");
  await emitLlmsWorkspace({ workspace: await resolveWorkspace({ manifestPath }), outputDir });
  expect(await readFile(join(outputDir, "llms.txt"), "utf8")).not.toContain("#lost");
  for (const [file, prefix] of [
    ["topics/meter.md", ""],
    ["llms-full.txt", "./topics/"],
  ] as const) {
    expect(await readFile(join(outputDir, file), "utf8")).toContain(
      "(" + prefix + "meter/intro.md?first=1&amp;two=2#introduction)",
    );
  }
});

it.each([
  ["manifest.json", { siteMeta: null }],
  ["nav.json", [{ text: "A", children: [{ link: 42 }] }]],
  ["index.json", [{ keyword: "valid", pageRoute: 12 }]],
  ["warnings.json", {}],
  ["assets.json", [{ sourcePath: "missing target" }]],
  ["downloads.json", null],
])("diagnoses malformed legacy sidecar %s at load time", async (file, invalid) => {
  const { projectDir } = await setup();
  await writeFile(join(projectDir, file), JSON.stringify(invalid));
  await expect(loadProject(projectDir)).rejects.toThrow(file);
});
it("synthesizes missing sidecars for nested legacy assets and downloads", async () => {
  const { projectDir } = await setup();
  for (const dir of ["assets", "downloads"]) {
    await mkdir(join(projectDir, dir, "doc"), { recursive: true });
    await writeFile(join(projectDir, dir, "doc", "X.PNG"), "data");
  }
  const project = await loadProject(projectDir);
  expect(project.assets).toMatchObject([{ projectPath: "/assets/doc/X.PNG", kind: "image" }]);
  expect(project.downloads).toMatchObject([{ projectPath: "/downloads/doc/X.PNG", fileName: "X.PNG" }]);
});
it.each(["../escape", "a//b", "a/./b", "a\\b"])(
  "rejects unsafe workspace prefix %s before staging",
  async (routePrefix) => {
    const { manifestPath, collections, root } = await setup();
    await writeFile(
      manifestPath,
      JSON.stringify({ title: "Bad", collections: [{ ...collections[0], routePrefix }] }),
    );
    await expect(resolveWorkspace({ manifestPath })).rejects.toThrow("Invalid collection");
    expect(await readdir(root)).not.toContain(".chm-md-staging");
  },
);
it("bounds project JSON on both direct and workspace MCP startup", async () => {
  const { root, projectDir } = await setup();
  const { truncate } = await import("node:fs/promises");
  await truncate(join(projectDir, "nav.json"), 32 * 1024 * 1024 + 1);
  for (const target of [root, projectDir]) await expect(loadDocs(target)).rejects.toThrow("32 MiB");
});
it("resolves encoded Unicode anchors once and warns on malformed escapes", async () => {
  const { root, projectDir, pages } = await setup();
  await writeFile(join(pages, "intro.md"), "# Café\n\n[Go](#caf%C3%A9)\n\n[Bad](#%xx)");
  await writeFile(
    join(projectDir, "nav.json"),
    JSON.stringify([{ text: "Coffee", link: "/intro#caf%C3%A9" }]),
  );
  const outputDir = join(root, "coffee"),
    messages: string[] = [];
  await emitLlms({ projectDir, outputDir, onWarning: (w) => messages.push(w.message) });
  for (const file of ["llms.txt", "llms-full.txt", "topics/intro.md"]) {
    expect(await readFile(join(outputDir, file), "utf8")).toContain("intro.md#caf%C3%A9");
  }
  expect(messages.join()).toContain("Missing anchor: #%xx");
});

it("preserves search scores, TOC, aliases and topic bytes over prepared stdio without parser imports", async () => {
  const { root, pages } = await setup();
  await writeFile(join(pages, "multi.md"), "# Example\n\nAPI uniqueBodyMarker😀\n\n## Second\n\ntwin");
  async function run(prepared: boolean) {
    const client = new Client({ name: "parity", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        "--permission",
        "--allow-fs-read=*",
        "--require",
        resolve("fixtures/stdio-guard.cjs"),
        server,
        root,
      ],
      env: prepared ? { CHM_TEST_PREPARED: "1" } : {},
    });
    await client.connect(transport);
    try {
      async function call(name: string, args: Record<string, string> = {}) {
        const response = await client.callTool({ name, arguments: args });
        expect(response.isError).toBeFalsy();
        return JSON.parse((response.content as { text: string }[])[0]!.text);
      }
      const toc = await call("toc");
      return [
        toc,
        await call("toc", { parentId: toc.items[0].nodeId }),
        await call("search", { query: "API twin" }),
        await call("get_topic", { topicId: "sdk/multi" }),
      ];
    } finally {
      await client.close();
    }
  }
  const baseline = await run(false);
  expect(baseline[2].items).toHaveLength(3);
  const cache = execFileSync(process.execPath, [cli, "prepare-mcp", root], { encoding: "utf8" }).trim();
  expect((await readFile(cache, "utf8")).split("uniqueBodyMarker")).toHaveLength(2);
  expect(await run(true)).toEqual(baseline);
});

it.each([
  "restored timestamp",
  "rename",
  "addition",
  "deletion",
  "index",
  "nav",
  "manifest",
  "plain markdown",
])("invalidates prepared workspace on %s", async (change) => {
  const { root, pages, projectDir, plain, manifestPath, collections } = await setup();
  const page = join(pages, "intro.md");
  const cache = await prepareDocs(root);
  const original = await readFile(cache);
  expect((await loadServerDocs(root)).prepared).toBe(true);
  switch (change) {
    case "restored timestamp": {
      const info = await stat(page);
      await writeFile(page, (await readFile(page, "utf8")).replace("twin", "tuna"));
      await utimes(page, info.atime, info.mtime);
      break;
    }
    case "rename":
      await rename(page, join(pages, "other.md"));
      break;
    case "addition":
      await writeFile(join(pages, "added.md"), "New");
      break;
    case "deletion":
      await rm(page);
      break;
    case "index":
      await writeFile(join(projectDir, "index.json"), '[{"keyword":"New","pageRoute":"intro"}]');
      break;
    case "nav":
      await writeFile(join(projectDir, "nav.json"), "[]");
      break;
    case "manifest":
      collections[0]!.routePrefix = "new";
      await writeFile(manifestPath, JSON.stringify({ title: "Docs", collections }));
      break;
    case "plain markdown":
      await writeFile(join(plain, "intro.md"), "Edit");
      break;
  }
  const result = await loadServerDocs(root);
  expect(result.prepared).toBe(false);
  expect(result.docs).toEqual(await loadDocs(root));
  expect(await readFile(cache)).toEqual(original);
});

it("preserves a previous snapshot on failed refresh and rejects invalid live metadata", async () => {
  const { projectDir } = await setup();
  const cache = await prepareDocs(projectDir);
  const original = await readFile(cache);
  await writeFile(join(projectDir, "nav.json"), "null");
  await expect(prepareDocs(projectDir)).rejects.toThrow(/nav/);
  await expect(loadServerDocs(projectDir)).rejects.toThrow(/nav/);
  expect(await readFile(cache)).toEqual(original);
});

it("loads duplicate source paths under both prefixes and isolates named manifests", async () => {
  const { root, collections, manifestPath } = await setup();
  const second = join(root, "other.json");
  await writeFile(
    second,
    JSON.stringify({
      title: "Two",
      collections: [collections[0], { ...collections[0], id: "second", routePrefix: "two" }],
    }),
  );
  expect(await prepareDocs(second)).not.toBe(await prepareDocs(manifestPath));
  const result = await loadServerDocs(second);
  expect(result.prepared).toBe(true);
  expect([...result.docs.topics.keys()]).toEqual(["sdk/intro", "two/intro"]);
  expect((await loadServerDocs(root)).prepared).toBe(true);
});

it.each(["version", "checksum", "truncation", "missing"])(
  "falls back without repair on snapshot %s",
  async (change) => {
    const { projectDir } = await setup();
    const cache = await prepareDocs(projectDir);
    expect((await loadServerDocs(projectDir)).prepared).toBe(true);
    const original = await readFile(cache, "utf8");
    if (change === "missing") await rm(cache);
    else
      await writeFile(
        cache,
        change === "version"
          ? original.replace("v1", "v9")
          : change === "checksum"
            ? original.replace("twin", "tuna")
            : "broken",
      );
    const { docs, prepared } = await loadServerDocs(projectDir);
    expect(prepared).toBe(false);
    expect(docs.topics.get("intro")?.body).toContain("twin");
    expect(await readFile(cache, "utf8").catch(() => null)).not.toBe(original);
  },
);

it("rejects new source links even after preparation", async () => {
  const { projectDir, pages } = await setup();
  await prepareDocs(projectDir);
  await symlink(join(pages, "intro.md"), join(pages, "alias.md"));
  await expect(loadServerDocs(projectDir)).rejects.toThrow(/link/);
});
it("rejects a linked workspace cache directory for read and preparation", async () => {
  const { root, plain } = await setup();
  await symlink(plain, join(root, ".chm-md"));
  await expect(loadServerDocs(root)).rejects.toThrow(/link/);
  await expect(prepareDocs(root)).rejects.toThrow(/link/);
});

it("ignores closing tags in comments and attributes inside oversized HTML tables", async () => {
  const { projectDir, pages } = await setup();
  const table =
    '<table>\n<tr><td title="</table>"><!-- </table> --></td></tr>\n\n<tr><td>' +
    "x".repeat(5100) +
    "</td></tr>\n</table>\n\n";
  await writeFile(join(pages, "intro.md"), table + "# After");
  const records = [...chunks((await loadDocs(projectDir)).topics.get("intro")!)];
  expect(records.map((r) => r.text)).toEqual([table, "# After"]);
  expect(records[0]?.oversize).toBe(true);
});

it("keeps headings and byte budgets after a commented opening table tag", async () => {
  const { projectDir, pages } = await setup();
  const parts = ["<!-- <table> -->\n\n", "# Heading\n\n" + "y".repeat(2600) + "\n\n", "z".repeat(2600)];
  await writeFile(join(pages, "intro.md"), parts.join(""));
  const records = [...chunks((await loadDocs(projectDir)).topics.get("intro")!)];
  expect(records.map((r) => r.text)).toEqual(parts);
  expect(records.some((r) => r.oversize)).toBe(false);
});

it("isolates full, collapsed, image and shortcut reference labels in the combined manual", async () => {
  const { root, pages, plain, manifestPath } = await setup();
  const raw = "[Intro][DOC] [doc][] ![pic][doc] [doc]\n\n[doc]: intro.md";
  for (const dir of [pages, plain]) await writeFile(join(dir, "index.md"), raw);
  const workspace = await resolveWorkspace({ manifestPath, preservePageBody: true });
  const outputDir = join(root, "export");
  await emitLlmsWorkspace({ workspace, outputDir });
  const full = await readFile(join(outputDir, "llms-full.txt"), "utf8");
  const records = (await readFile(join(outputDir, "chunks.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const labels = new Set<string>();
  for (const prefix of ["sdk", "meter"]) {
    const definition = full
      .split("\n")
      .find((line) => line.endsWith("]: ./topics/" + prefix + "/intro.md"))!;
    const id = definition.split(":")[0]!;
    labels.add(id);
    expect(full).toContain("[Intro]" + id + " [doc]" + id + " ![pic]" + id + " [doc]" + id);
    expect(await readFile(join(outputDir, "topics", prefix + ".md"), "utf8")).toBe(
      raw.replace("intro.md", prefix + "/intro.md"),
    );
    expect(
      records
        .filter((r) => r.topicId === prefix)
        .map((r) => r.text)
        .join(""),
    ).toBe(raw);
  }
  expect(labels.size).toBe(2);
});

it.each(["directory", "file"])(
  "rejects dangling workspace cache %s links on read and refresh",
  async (kind) => {
    const { root } = await setup();
    const dir = join(root, ".chm-md");
    const path = kind === "directory" ? dir : await prepareDocs(root);
    if (kind === "file") await rm(path);
    await symlink(join(root, "missing"), path);
    await expect(loadServerDocs(root)).rejects.toThrow(/link/);
    await expect(prepareDocs(root)).rejects.toThrow(/link/);
  },
);

it("prepares a snapshot silently when the global quiet flag is set", async () => {
  const { projectDir } = await setup();
  expect(
    execFileSync(process.execPath, [cli, "--quiet", "prepare-mcp", projectDir], { encoding: "utf8" }),
  ).toBe("");
  expect((await loadServerDocs(projectDir)).prepared).toBe(true);
});

it.each(["invalid lengths", "invalid schema", "duplicate topic", "missing topic", "missing TOC", "duplicate node"])(
  "falls back on a checksummed snapshot with %s",
  async (change) => {
    const { projectDir } = await setup();
    const cache = await prepareDocs(projectDir);
    const [header, toc, row] = (await readFile(cache, "utf8")).split("\n");
    const [version, fingerprint] = header!.split(" ");
    const topic = JSON.parse(row!);
    if (change === "invalid lengths") topic.lengths = [topic.body.length + 1];
    if (change === "invalid schema") topic.keywords = false;
    const tree = JSON.parse(toc!);
    if (change === "duplicate node") tree[1].nodeId = tree[0].nodeId;
    const rows = [change === "missing TOC" ? "[]" : JSON.stringify(tree)];
    if (change !== "missing topic") rows.push(JSON.stringify(topic));
    if (change === "duplicate topic") rows.push(row!);
    const payload = rows.join("\n");
    const checksum = createHash("sha256").update(payload).digest("hex");
    const bytes = [version, fingerprint, checksum].join(" ") + "\n" + payload;
    await writeFile(cache, bytes);
    const result = await loadServerDocs(projectDir);
    expect(result.prepared).toBe(false);
    expect(result.docs).toEqual(await loadDocs(projectDir));
    expect(await readFile(cache, "utf8")).toBe(bytes);
  },
);

it("skips escaped definition delimiters when rewriting duplicate workspace references", async () => {
  const { root, pages, plain, manifestPath } = await setup();
  const raw = String.raw`[DOC][x\]:z]

[x\]:z]: intro.md`;
  for (const dir of [pages, plain]) await writeFile(join(dir, "index.md"), raw);
  const workspace = await resolveWorkspace({ manifestPath, preservePageBody: true });
  const outputDir = join(root, "export");
  await emitLlmsWorkspace({ workspace, outputDir });
  const full = await readFile(join(outputDir, "llms-full.txt"), "utf8");
  const ids = new Set<string>();
  for (const prefix of ["sdk", "meter"]) {
    const line = full.split("\n").find((s) => s.endsWith("]: ./topics/" + prefix + "/intro.md"));
    expect(line).toMatch(/^\[ref-[a-f0-9]+\]: /);
    const id = line!.split(":")[0]!;
    expect(full).toContain("[DOC]" + id);
    ids.add(id);
    expect(await readFile(join(outputDir, "topics", prefix + ".md"), "utf8")).toBe(
      raw.replace("intro.md", prefix + "/intro.md"),
    );
  }
  expect(ids.size).toBe(2);
});

it("uses parsed destinations in quote continuations and escaped image labels", async () => {
  const { root, pages, plain, manifestPath } = await setup();
  const raw = String.raw`> [intro](
>   intro.md)

> [intro][i]
>
> [i]:
>   intro.md

![a\](b)](intro.md)`;
  for (const dir of [pages, plain]) await writeFile(join(dir, "index.md"), raw);
  const workspace = await resolveWorkspace({ manifestPath, preservePageBody: true });
  const outputDir = join(root, "export");
  await emitLlmsWorkspace({ workspace, outputDir });
  const full = await readFile(join(outputDir, "llms-full.txt"), "utf8");
  const rows = (await readFile(join(outputDir, "chunks.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  for (const prefix of ["sdk", "meter"]) {
    expect(await readFile(join(outputDir, "topics", prefix + ".md"), "utf8")).toBe(
      raw.replaceAll("intro.md", prefix + "/intro.md"),
    );
    const target = "./topics/" + prefix + "/intro.md";
    expect(full.split(">   " + target)).toHaveLength(3);
    expect(full).toContain("![a\\](b)](" + target + ")");
    expect(
      rows
        .filter((r) => r.topicId === prefix)
        .map((r) => r.text)
        .join(""),
    ).toBe(raw);
  }
});
