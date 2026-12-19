import { createHash } from "node:crypto";
import { isAbsolute, win32 } from "node:path";
import type { MarkdownProject, ResolvedWorkspace, MarkdownPage, NavNode } from "@chm-md/shared";
import { unified } from "unified";
import remarkParse from "remark-parse";
import gfm from "remark-gfm";

import { toString } from "mdast-util-to-string";
import { visit } from "unist-util-visit";
import { parse } from "yaml";
import { Parser } from "htmlparser2";

const parser = unified().use(remarkParse).use(gfm);

export const budget = 4096;
export function safeRoute(route: string) {
  if (
    !route ||
    /[\\?#:\x00-\x1f]/.test(route) ||
    route.split("/").some((s) => !s || s === "." || s === "..")
  )
    throw Error("Invalid route: " + route);
  return route;
}
export function canonicalBody(raw: string) {
  if (!/^---[ \t]*\r?\n/.test(raw)) return raw;
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (block) {
    try {
      const data = parse(block[1]!);
      if (data && typeof data === "object" && !Array.isArray(data)) return raw.slice(block[0].length);
    } catch {
      /* A thematic break followed by ordinary prose. */
    }
  }
  return raw;
}
export type Toc = { nodeId: string; title: string; topicId?: string; anchor?: string; children: Toc[] };
export type Section = { text: string; headingPath: string[]; anchor: string | null };
export type Topic = {
  topicId: string;
  title: string;
  source: string;
  keywords: string[];
  tocPaths: string[][];
  prefix: string;
  body: string;
  sections: Section[];
  anchors: Set<string>;
  references?: { start: number; end: number; text: string }[];
  links: { start: number; end: number; url: string }[];
};
export type Corpus = {
  topics: Map<string, Topic>;
  toc: Toc[];
  title: string;
  description: string;
  warnings: string[];
};

function analyze(page: MarkdownPage, prefix: string, terms: string[]): Topic {
  const body = canonicalBody(page.body);
  const meta = page.frontmatter;
  const tree = parser.parse(body);
  const sections: Section[] = [];
  const anchors = new Set<string>();
  const references: NonNullable<Topic["references"]> = [];
  const links: Topic["links"] = [];
  visit(tree, (node) => {
    // An escaped closing bracket inside a definition label may precede a colon.
    const definitionEnd =
      node.type === "definition"
        ? /^\[(?:\\[\s\S]|[^\]\\])*\]:/.exec(
            body.slice(node.position!.start.offset!, node.position!.end.offset!),
          )?.[0].length
        : undefined;
    if (node.type === "html") {
      new Parser({
        onopentag(name, attrs) {
          if (attrs.id) anchors.add(attrs.id);
          if (name === "a" && attrs.name) anchors.add(attrs.name);
        },
      }).end(node.value);
    }
    // Reference definitions are local to each input page. In a combined
    // Markdown document, give each normalized identifier its own label.
    if (node.type === "definition" || node.type === "linkReference" || node.type === "imageReference") {
      const start = node.position!.start.offset!;
      const end = node.position!.end.offset!;
      const text =
        "[ref-" +
        createHash("sha256")
          .update(JSON.stringify([page.route, node.identifier]))
          .digest("hex")
          .slice(0, 24) +
        "]";
      if (node.type === "definition") {
        if (definitionEnd) references.push({ start, end: start + definitionEnd - 1, text });
      } else {
        const from =
          node.referenceType === "shortcut"
            ? end
            : node.referenceType === "collapsed"
              ? end - 2
              : body.lastIndexOf("][", end - 1) + 1;
        references.push({ start: from, end, text });
      }
    }
    if (node.type === "link" || node.type === "image" || node.type === "definition") {
      const start = node.position!.start.offset!,
        end = node.position!.end.offset!;
      const raw = body.slice(start, end);
      // The parser decodes escapes and character references in node.url.
      // Derive the replacement range from the original destination instead.
      const afterLabel =
        node.type === "link" ? (node.children.at(-1)?.position?.end.offset ?? start) - start : 0;
      const marker = node.type === "definition" ? (definitionEnd ?? 0) - 2 : raw.indexOf("](", afterLabel);
      if (marker < 0 || !node.url) return;
      const destination = raw.slice(marker + 2).trimStart();
      const offset = raw.length - destination.length;
      const angled = destination.startsWith("<");
      let length = angled ? 1 : 0,
        nesting = 0;
      for (; length < destination.length; length++) {
        const c = destination[length]!;
        if (c === "\\") {
          length++;
          continue;
        }
        if (angled) {
          if (c === ">") break;
          continue;
        }
        if (/\s/.test(c)) break;
        if (c === "(") nesting++;
        if (c === ")" && nesting-- === 0) break;
      }
      const from = start + offset + Number(angled);
      const to = start + offset + length;
      if (to > from) links.push({ start: from, end: to, url: node.url });
    }
  });
  const slugs = new Set<string>();
  const stack: { depth: number; label: string }[] = [];
  let anchor: string | null = null,
    bytes = 0,
    buffer = "",
    firstHeading = "";
  function flush() {
    if (buffer) sections.push({ text: buffer, headingPath: stack.map((h) => h.label), anchor });
    buffer = "";
    bytes = 0;
  }
  // Top-level source spans retain whitespace and nested blocks. HTML tables may
  // span several Markdown nodes when a blank line terminates an HTML block.
  for (let i = 0; i < tree.children.length; i++) {
    const node = tree.children[i]!;
    const start = i === 0 ? 0 : node.position!.start.offset!;
    // Budget an entire HTML table before combining it with earlier blocks.
    let depth = 0;
    if (node.type === "html") {
      // Keep HTML parser state across Markdown blocks. Tag-like text in
      // comments, quoted attributes and raw script content is not markup.
      const tables = new Parser({
        onopentag(name) {
          if (name === "table") depth++;
        },
        onclosetag(name) {
          if (name === "table") depth--;
        },
      });
      do {
        const block = tree.children[i]!;
        visit(block, "html", (html) => {
          tables.write(html.value);
        });
        if (!depth || i + 1 === tree.children.length) break;
        i++;
      } while (depth);
    }
    const part = body.slice(start, tree.children[i + 1]?.position?.start.offset ?? body.length);
    const size = Buffer.byteLength(part);
    if (node.type === "heading" || bytes + size > budget) flush();
    if (node.type === "heading") {
      const last = node.children.at(-1);
      const explicit =
        last?.type === "text"
          ? body
              .slice(last.position!.start.offset, last.position!.end.offset)
              .match(/(?:^|\s)\{#([^}\s]+)\}\s*$/)?.[1]
          : undefined;
      const label = explicit ? toString(node).replace(/\s*\{#[^}]+\}\s*$/, "") : toString(node);
      firstHeading ||= label;
      while (stack.length && stack.at(-1)!.depth >= node.depth) stack.pop();
      stack.push({ depth: node.depth, label });
      anchor =
        explicit ??
        label
          .toLowerCase()
          .replace(/[^\p{L}\p{N} _-]/gu, "")
          .replace(/ +/g, "-");
      const base = anchor;
      for (let n = 1; slugs.has(anchor); n++) anchor = base + "-" + n;
      slugs.add(anchor);
      anchors.add(anchor);
    }
    buffer += part;
    bytes += size;
  }
  flush();
  if (!sections.length) sections.push({ text: body, headingPath: [], anchor: null });
  const path = meta.sourcePath || page.markdownPath;
  const source = (isAbsolute(path) || win32.isAbsolute(path) ? win32.basename(path) : path).replaceAll(
    "\\",
    "/",
  );
  return {
    topicId: safeRoute(page.route),
    title: meta.title || firstHeading || page.route.split("/").at(-1)!,
    source,
    keywords: [...new Set([...(meta.keywords ?? []), ...terms])],
    tocPaths: [],
    prefix,
    body,
    sections,
    anchors,
    references,
    links,
  };
}
export function* chunks(topic: Topic) {
  const { topicId, title, source, keywords, tocPaths } = topic;
  let endByte = 0;
  for (const [ordinal, section] of topic.sections.entries()) {
    const startByte = endByte;
    endByte += Buffer.byteLength(section.text);
    const chunkId = createHash("sha256")
      .update(JSON.stringify([1, topicId, ordinal, section.text]))
      .digest("hex");
    yield {
      schemaVersion: 1,
      topicId,
      chunkId,
      ordinal,
      title,
      source,
      keywords,
      tocPaths,
      ...section,
      startByte,
      endByte,
      oversize: endByte - startByte > budget,
    };
  }
}
/** Match a literal ID first, then try a percent-encoded fragment exactly once. */
export function resolveAnchor(topic: Topic, fragment: string) {
  if (topic.anchors.has(fragment)) return fragment;
  try {
    const decoded = decodeURIComponent(fragment);
    return topic.anchors.has(decoded) ? decoded : undefined;
  } catch {
    return undefined;
  }
}

export function buildCorpus(input: MarkdownProject | ResolvedWorkspace): Corpus {
  const topics = new Map<string, Topic>(),
    all = new Map<string, Topic>();
  const warnings: string[] = [],
    toc: Toc[] = [];
  let seq = 0;
  const collections =
    "collections" in input ? input.collections : [{ project: input, prefix: "", title: "" }];
  const routes = new Set<string>();
  for (const { project, prefix } of collections) {
    const terms = new Map<string, string[]>();
    for (const entry of project.index) {
      const key = entry.pageRoute?.replace(/^\//, "");
      if (key) {
        const list = terms.get(key) ?? [];
        list.push(entry.keyword);
        terms.set(key, list);
      }
    }
    for (const page of project.pages) {
      const key = page.route.normalize().toLowerCase();
      if (routes.has(key)) throw Error("Duplicate route: " + page.route);
      routes.add(key);
      const topic = analyze(page, prefix, terms.get(page.route) ?? []);
      if (!topic.body.trim()) warnings.push("Empty topic: " + page.route);
      all.set(page.route, topic);
    }
  }
  function walk(nodes: NavNode[], path: string[]): Toc[] {
    return nodes.map(({ text, link, children }) => {
      const node: Toc = { title: text, nodeId: String(++seq), children: [] };
      const breadcrumb = [...path, text];
      if (link && !/^(?:https?:|mailto:)/i.test(link)) {
        const [route, fragment] = link.replace(/^\//, "").split("#");
        const topic = all.get(route!) ?? all.get(route!.replace(/\/index$/, ""));
        if (topic) {
          node.topicId = topic.topicId;
          topics.set(topic.topicId, topic);
          topic.tocPaths.push(breadcrumb);
          if (fragment) {
            node.anchor = resolveAnchor(topic, fragment);
            if (!node.anchor) warnings.push("Missing anchor: " + link);
          }
        } else warnings.push("Missing topic: " + link);
      }
      node.children = walk(children ?? [], breadcrumb);
      return node;
    });
  }
  for (const { project, prefix, title } of collections) {
    const target = prefix ? { title, nodeId: String(++seq), children: [] as Toc[] } : null;
    const children = walk(project.nav, prefix ? [title] : []);
    const unlisted = project.pages
      .map((p) => p.route)
      .filter((id) => !topics.has(id))
      .sort();
    for (const id of unlisted) {
      const topic = all.get(id)!;
      children.push(...walk([{ text: topic.title, link: "/" + id }], prefix ? [title] : []));
    }
    if (target) {
      target.children = children;
      toc.push(target);
    } else toc.push(...children);
  }
  return {
    topics,
    toc,
    title: input.siteMeta.title || "Documentation",
    description: ("collections" in input ? input.siteMeta.description : null) || topics.size + " topics",
    warnings,
  };
}
