import { lstat, mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, posix, resolve, relative, sep } from "node:path";
import { loadProject } from "@chm-md/core";
import { buildCorpus, chunks, resolveAnchor, type Toc, type Topic, type Corpus } from "@chm-md/corpus";
import type {
  ResolvedWorkspace,
  EmitRunSummary,
  ConversionWarning,
  MarkdownProject,
} from "@chm-md/shared";

interface Options {
  outputDir: string;
  onWarning?: (warning: ConversionWarning) => void;
}
export async function emitLlms(options: Options & { projectDir: string }) {
  return emit(await loadProject(options.projectDir), options, options.projectDir);
}
export async function emitLlmsWorkspace(
  options: Options & { workspace: ResolvedWorkspace; workspaceManifestPath?: string },
) {
  return emit(options.workspace, options, options.workspaceManifestPath ?? "");
}
function label(text: string) {
  return text.replace(/[\r\n]+/g, " ").replace(/[\\[\]]/g, "\\$&");
}
function url(path: string) {
  return path
    .split("/")
    .map((s) => encodeURIComponent(s).replaceAll("(", "%28").replaceAll(")", "%29"))
    .join("/");
}
function render(topic: Topic, corpus: Corpus, full: boolean) {
  let body = topic.body;
  const edits = full ? [...(topic.references ?? [])] : [];
  for (const { start, end, url: href } of topic.links) {
    if (/^(?:[a-z]+:|\/\/)/i.test(href)) continue;
    // Use the parsed URL for delimiters. Re-escape query data when writing
    // Markdown so that numeric character references cannot become fragments.
    const hashAt = href.indexOf("#");
    const resource = hashAt < 0 ? href : href.slice(0, hashAt);
    const fragment = hashAt < 0 ? "" : href.slice(hashAt + 1);
    const q = resource.indexOf("?");
    const path = q < 0 ? resource : resource.slice(0, q);
    const query =
      q < 0
        ? ""
        : resource
            .slice(q)
            .replaceAll("&", "&amp;")
            .replace(/[\s()<>\\]/gu, (c) =>
              c === "(" ? "%28" : c === ")" ? "%29" : encodeURIComponent(c),
            );
    const local = topic.prefix ? topic.topicId.slice(topic.prefix.length + 1) : topic.topicId;
    let route = path.startsWith("/") ? path.slice(1) : posix.join(posix.dirname(local), path);
    try {
      route = decodeURIComponent(route);
    } catch {
      corpus.warnings.push("Invalid link: " + href);
      continue;
    }
    route = route.replace(/\.md$/i, "");
    const prefixed = topic.prefix ? posix.join(topic.prefix, route === "index" ? "" : route) : route;
    const target = !path ? topic : (corpus.topics.get(prefixed) ?? corpus.topics.get(route));
    if (!target) {
      corpus.warnings.push("Unbundled link: " + href);
      continue;
    }
    const dest = full
      ? "./topics/" + target.topicId + ".md"
      : posix.relative(posix.dirname(topic.topicId), target.topicId + ".md");
    const anchor = fragment && resolveAnchor(target, fragment);
    const hash = anchor ? "#" + url(anchor) : "";
    if (fragment && !hash) corpus.warnings.push("Missing anchor: " + href);
    edits.push({ start, end, text: url(dest) + query + hash });
  }
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    body = body.slice(0, start) + text + body.slice(end);
  }
  return body;
}
async function checkOutput(output: string, inputs: string[]) {
  for (let p = resolve(output); ; p = dirname(p)) {
    const stat = await lstat(p).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (stat?.isSymbolicLink()) throw Error("Symlink in output path");
    if (dirname(p) === p) break;
  }
  for (const input of inputs) {
    const rel = relative(await realpath(input), resolve(output));
    if (rel !== ".." && !rel.startsWith(".." + sep)) throw Error("Output overlaps input");
  }
  await mkdir(output, { recursive: true });
  if ((await readdir(output)).length) throw Error("Output must be empty");
}
async function emit(
  input: MarkdownProject | ResolvedWorkspace,
  options: Options,
  projectDir: string,
): Promise<EmitRunSummary> {
  const started = Date.now(),
    dir = options.outputDir;
  const corpus = buildCorpus(input);
  const workspace = "collections" in input ? input : null;
  await checkOutput(dir, workspace ? workspace.collections.map((c) => c.projectDir) : [projectDir]);
  const header = "# " + label(corpus.title) + "\n\n> " + label(corpus.description) + "\n\n";
  const index = [header + "## Topics\n"],
    full = [header],
    records: string[] = [];
  let navNodeCount = 0;
  function walk(nodes: Toc[], indent = "") {
    for (const n of nodes) {
      navNodeCount++;
      const text = label(n.title);
      index.push(
        indent +
          "- " +
          (n.topicId
            ? "[" +
              text +
              "](./topics/" +
              url(n.topicId) +
              ".md" +
              (n.anchor ? "#" + url(n.anchor) : "") +
              ")"
            : text),
      );
      walk(n.children, indent + "  ");
    }
  }
  walk(corpus.toc);
  for (const topic of corpus.topics.values()) {
    const file = join(dir, "topics", topic.topicId + ".md");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, render(topic, corpus, false), { flag: "wx" });
    full.push(
      "## " + label(topic.title) + " (" + topic.topicId + ")\n\n" + render(topic, corpus, true) + "\n",
    );
    for (const chunk of chunks(topic)) records.push(JSON.stringify(chunk));
  }
  for (const [name, data] of [
    ["llms.txt", index],
    ["llms-full.txt", full],
    ["chunks.jsonl", records],
  ] as const)
    await writeFile(join(dir, name), data.length ? data.join("\n") + "\n" : "", { flag: "wx" });
  for (const message of new Set(corpus.warnings)) options.onWarning?.({ code: "llms", message });
  return {
    emitter: "llms",
    projectDir,
    outputDir: dir,
    durationMs: Date.now() - started,
    pageCount: corpus.topics.size,
    navNodeCount,
    collectionCount: workspace?.collections.length,
  };
}
