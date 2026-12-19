import {
  lstatSync,
  existsSync,
  readdirSync,
  readFileSync,
  mkdirSync,
  renameSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { dirname, resolve, relative, sep, join, isAbsolute, basename } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { z } from "zod";
import type { Topic, Toc } from "./index.js";

export type ServerTopic = Pick<
  Topic,
  "topicId" | "source" | "title" | "body" | "keywords" | "tocPaths"
> & { sections: { text: string }[] };
export type ServerDocs = { toc: Toc[]; topics: ReadonlyMap<string, ServerTopic> };

const workspaceSchema = z.object({
  title: z.string().min(1),
  collections: z
    .array(
      z.object({
        id: z.string().min(1),
        title: z.string().min(1),
        source: z.string().min(1),
        kind: z.enum(["chm", "project", "markdown"]).optional(),
        routePrefix: z.string().optional(),
      }),
    )
    .min(1),
});

const version = "corpus-v1:sections-2:" + createRequire(import.meta.url)("../package.json").version;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function check(file: string) {
  const info = lstatSync(file);
  if (info.isFile() && /\.json$/i.test(file) && info.size > 32 * 1024 * 1024)
    throw Error("Project JSON exceeds 32 MiB");
  if (!info.isFile() && !info.isDirectory()) throw Error("Unsupported link or special file");
  return info;
}
// existsSync follows symlinks, so a dangling link would look like a cache miss.
function checkedExists(file: string) {
  try {
    check(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
function parents(path: string) {
  if (dirname(path) !== path) parents(dirname(path));
  check(path);
}

// Validate the same source boundary on both paths. Fingerprint names and contents,
// including optional sidecars, so restored timestamps cannot hide edits.
function inspect(target: string) {
  const path = resolve(target);
  const convert = "Convert CHM to a MarkdownProject first";
  if (/\.chm$/i.test(path)) throw Error(convert);
  parents(path);
  const nested = join(path, "docs-workspace.json");
  const manifest = /\.json$/i.test(path) ? path : existsSync(nested) ? nested : undefined;
  const root = manifest ? dirname(manifest) : path;
  const sources = new Set<string>();
  const hash = createHash("sha256").update(version);
  if (manifest) {
    if (check(manifest).size > 1024 * 1024) throw Error("Workspace manifest exceeds 1 MiB");
    const bytes = readFileSync(manifest);
    hash.update(digest(bytes));
    const workspace = workspaceSchema.parse(JSON.parse(bytes.toString()));
    for (const entry of workspace.collections) {
      if (entry.kind === "chm" || /\.chm$/i.test(entry.source)) throw Error(convert);
      const source = resolve(root, entry.source);
      const rel = relative(root, source);
      if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
        throw Error("Source outside workspace");
      parents(source);
      sources.add(source);
    }
  } else sources.add(path);
  function walk(file: string) {
    if (check(file).isDirectory()) {
      if (basename(file) === "pages") hash.update(JSON.stringify(["directory", relative(root, file)]));
      for (const entry of readdirSync(file).sort()) walk(join(file, entry));
    } else if (/\.(md|json)$/i.test(file)) {
      hash.update(JSON.stringify(relative(root, file))).update(digest(readFileSync(file)));
    }
  }
  for (const source of sources) walk(source);
  const cache = join(root, ".chm-md", (manifest ? basename(manifest) + "-" : "") + "corpus-v1.jsonl");
  return { path, manifest, cache, fingerprint: hash.digest("hex") };
}
type Input = ReturnType<typeof inspect>;
async function live({ path, manifest }: Input) {
  const { loadProject, resolveWorkspace } = await import("@chm-md/core");
  const { buildCorpus } = await import("./index.js");
  return buildCorpus(
    manifest
      ? await resolveWorkspace({ manifestPath: manifest, preservePageBody: true })
      : await loadProject(path),
  );
}
export async function loadDocs(target: string) {
  return live(inspect(target));
}

export async function prepareDocs(target: string) {
  const input = inspect(target);
  const docs = await live(input);
  const rows = [JSON.stringify(docs.toc)];
  for (const { topicId, title, source, keywords, tocPaths, body, sections } of docs.topics.values()) {
    rows.push(
      JSON.stringify({
        topicId,
        title,
        source,
        keywords,
        tocPaths,
        body,
        lengths: sections.map((s) => s.text.length),
      }),
    );
  }
  const payload = Buffer.from(rows.join("\n"));
  const { cache, fingerprint } = input;
  if (inspect(target).fingerprint !== fingerprint) throw Error("Source changed during preparation");
  const dir = dirname(cache);
  if (!checkedExists(dir)) mkdirSync(dir, { mode: 0o700 });
  checkedExists(cache);
  const temp = cache + "." + randomUUID();
  try {
    writeFileSync(
      temp,
      Buffer.concat([Buffer.from([version, fingerprint, digest(payload)].join(" ") + "\n"), payload]),
      { flag: "wx", mode: 0o600 },
    );
    renameSync(temp, cache);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
  return cache;
}

const nodeSchema: z.ZodType<Toc> = z.object({
  nodeId: z.string(),
  title: z.string(),
  topicId: z.string().optional(),
  anchor: z.string().optional(),
  children: z.lazy(() => z.array(nodeSchema)),
});
const rowSchema = z.object({
  topicId: z.string(),
  title: z.string(),
  source: z.string(),
  keywords: z.array(z.string()),
  tocPaths: z.array(z.array(z.string())),
  body: z.string(),
  lengths: z.array(z.number().int().nonnegative()).min(1),
});

function readSnapshot({ cache, fingerprint }: Input): ServerDocs | undefined {
  if (!checkedExists(dirname(cache)) || !checkedExists(cache)) return;
  try {
    const bytes = readFileSync(cache);
    const header = bytes.indexOf(10);
    if (header < 0 || header > 256) return;
    const payload = bytes.subarray(header + 1);
    if (bytes.toString("utf8", 0, header) !== [version, fingerprint, digest(payload)].join(" ")) return;
    // Decode one record at a time to avoid retaining a second UTF-16 corpus.
    let start = 0;
    function next() {
      const end = payload.indexOf(10, start);
      const raw = payload.toString("utf8", start, end < 0 ? payload.length : end);
      start = end < 0 ? payload.length : end + 1;
      return JSON.parse(raw);
    }
    const toc = z.array(nodeSchema).parse(next());
    // Aliases may point to the same topic. Each node must still be addressable
    // and every distinct topic must have exactly one row, including orphans.
    const pending = new Set<string>();
    const nodeIds = new Set<string>();
    function collect(nodes: Toc[]) {
      for (const node of nodes) {
        if (!node.nodeId || nodeIds.has(node.nodeId)) throw Error("Invalid snapshot node");
        nodeIds.add(node.nodeId);
        if (node.topicId !== undefined) pending.add(node.topicId);
        collect(node.children);
      }
    }
    collect(toc);
    const topics = new Map<string, ServerTopic>();
    while (start < payload.length) {
      const { lengths, ...topic } = rowSchema.parse(next());
      let offset = 0;
      const sections = lengths.map((length) => {
        const start = offset;
        offset += length;
        return { text: topic.body.slice(start, offset) };
      });
      if (offset !== topic.body.length || !pending.delete(topic.topicId)) return;
      topics.set(topic.topicId, { ...topic, sections });
    }
    if (pending.size) return;
    return { topics, toc };
  } catch {
    // Unreadable or malformed accelerators are disposable. Never repair from MCP.
    return;
  }
}
export async function loadServerDocs(target: string) {
  const input = inspect(target);
  const prepared = readSnapshot(input);
  return { docs: prepared ?? (await live(input)), prepared: !!prepared };
}
