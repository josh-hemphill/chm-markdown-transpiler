import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const dir = mkdtempSync(join(tmpdir(), "chm-consumer-"));
const run = (command, ...args) =>
  execFileSync(command, args, { cwd: dir, encoding: "utf8", timeout: 120000 });
const node = (...args) => run(process.execPath, ...args);
const packDir = process.argv.slice(2).find((a) => a !== "--");
try {
  const tgz = packDir ? resolve(packDir) : join(dir, "packs");
  if (!packDir) {
    mkdirSync(tgz);
    execFileSync("pnpm", ["-r", "pack", "--pack-destination", tgz]);
  }
  const deps = {};
  for (const f of readdirSync(tgz).filter((f) => f.endsWith(".tgz"))) {
    const path = join(tgz, f);
    const raw = run("tar", "-xOf", path, "package/package.json");
    assert(!raw.includes("workspace:"));
    const pkg = JSON.parse(raw);
    deps[pkg.name] = "file:" + path;
  }
  const group = JSON.parse(readFileSync(".changeset/config.json", "utf8")).linked[0];
  assert.deepEqual(Object.keys(deps).sort(), group.slice().sort());
  const install = () => {
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ private: true, type: "module", dependencies: deps, overrides: deps }),
    );
    writeFileSync(join(dir, ".npmrc"), "@chm-md:registry=http://127.0.0.1:1/\nfetch-retries=0\n");
    run("npm", "install", "--ignore-scripts", "--no-audit", "--no-fund");
  };
  const mcp = deps["@chm-md/mcp"];
  delete deps["@chm-md/mcp"];
  install();
  assert(!existsSync(join(dir, "node_modules/@modelcontextprotocol/sdk")));
  const cli = join(dir, "node_modules/.bin/chm-md");
  const version = JSON.parse(readFileSync("packages/cli/package.json")).version;
  assert.equal(run(cli, "--version").trim(), version);
  mkdirSync(join(dir, "project/pages"), { recursive: true });
  for (const [file, data] of Object.entries({
    "manifest.json": '{"siteMeta":{"title":"Smoke"}}',
    "index.json": "[]",
    "nav.json": "[]",
    "warnings.json": "[]",
    "pages/test.md": "# Smoke\n\nNeedle",
  }))
    writeFileSync(join(dir, "project", file), data);
  for (const emitter of ["vitepress", "llms"]) run(cli, "emit", emitter, "project", "-o", emitter);
  assert(readFileSync(join(dir, "llms/llms-full.txt"), "utf8").includes("Needle"));
  assert(existsSync(join(dir, "vitepress/docs/test.md")));
  run(cli, "prepare-mcp", "project");
  assert(existsSync(join(dir, "project/.chm-md/corpus-v1.jsonl")));
  deps["@chm-md/mcp"] = mcp;
  install();
  for (const name of group) {
    node("--input-type=module", "-e", "await import(" + JSON.stringify(name) + ")");
    assert(existsSync(join(dir, "node_modules", name, "dist/index.d.ts")));
  }
  const client = new Client({ name: "packed", version });
  try {
    await client.connect(
      new StdioClientTransport({
        command: join(dir, "node_modules/.bin/chm-md-mcp"),
        args: [join(dir, "project")],
      }),
    );
    const response = await client.callTool({ name: "search", arguments: { query: "Needle" } });
    assert.equal(JSON.parse(response.content[0].text).items[0].topicId, "test");
  } finally {
    await client.close();
  }
  console.log("Packed consumer passed", version, group.length, "packages");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
