import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import type {
  ConversionWarning,
  DocCollectionEntry,
  DocCollectionKind,
  DocsWorkspace,
  IndexEntry,
  MarkdownProject,
  NavNode,
  ResolvedCollection,
  ResolvedWorkspace,
} from "@chm-md/shared";
import { CONVERTER_VERSION } from "@chm-md/shared";
import { convertChm } from "./convert-chm.js";
import type { ConvertChmOptions } from "./convert-chm.js";
import { loadMarkdownCollection, isMarkdownDocsDir } from "./load-markdown-collection.js";
import { loadProject } from "./load-project.js";

const WORKSPACE_MANIFEST_NAME = "docs-workspace.json";

export interface ResolveWorkspaceOptions extends Omit<ConvertChmOptions, "sourcePath" | "outputDir"> {
  manifestPath: string;
  stagingDir?: string;
  /** Keep examples and source spans intact for non-site consumers. */
  preservePageBody?: boolean;
}

/** Resolve workspace manifest path from a file or directory target. */
export function resolveWorkspaceManifestPath(target: string): string | null {
  const resolved = resolve(target);
  if (resolved.toLowerCase().endsWith(".json")) {
    return existsSync(resolved) ? resolved : null;
  }
  const nested = join(resolved, WORKSPACE_MANIFEST_NAME);
  if (existsSync(nested)) {
    return nested;
  }
  return null;
}

/** True when target is a MarkdownProject directory. */
export function isMarkdownProjectDir(target: string): boolean {
  return existsSync(join(resolve(target), "manifest.json"));
}

/** Load and validate a docs workspace manifest. */
export async function loadWorkspaceManifest(manifestPath: string): Promise<DocsWorkspace> {
  const raw = await readFile(manifestPath, "utf8");
  const manifest = JSON.parse(raw) as DocsWorkspace;
  if (!manifest.title || !Array.isArray(manifest.collections) || manifest.collections.length === 0) {
    throw new Error("Workspace manifest must include title and at least one collection");
  }
  const ids = new Set<string>();
  for (const entry of manifest.collections) {
    if (!entry.id || !entry.title || !entry.source) {
      throw new Error("Each collection requires id, title, and source");
    }
    if (/[\\/:\0]/.test(entry.id) || /^\.{1,2}$/.test(entry.id) || ids.has(entry.id) ||
        (entry.routePrefix ?? entry.id).split("/").some(part => !part || /^\.{1,2}$/.test(part) || /[\\:#?\0]/.test(part))) {
      throw new Error("Invalid collection ID or prefix: " + entry.id);
    }
    ids.add(entry.id);
    await validateCollectionSource(entry, manifestPath);
  }
  return manifest;
}

function inferCollectionKind(entry: DocCollectionEntry, manifestPath: string): DocCollectionKind {
  if (entry.kind) {
    return entry.kind;
  }
  if (entry.source.toLowerCase().endsWith(".chm")) {
    return "chm";
  }
  const sourcePath = resolveSourcePath(manifestPath, entry.source);
  if (isMarkdownProjectDir(sourcePath)) {
    return "project";
  }
  return "markdown";
}

async function validateCollectionSource(
  entry: DocCollectionEntry,
  manifestPath: string,
): Promise<void> {
  const sourcePath = resolveSourcePath(manifestPath, entry.source);
  const kind = inferCollectionKind(entry, manifestPath);

  if (kind === "chm") {
    if (!existsSync(sourcePath)) {
      throw new Error(`Collection ${entry.id}: CHM not found at ${sourcePath}`);
    }
    return;
  }

  if (!existsSync(sourcePath)) {
    throw new Error(`Collection ${entry.id}: source not found at ${sourcePath}`);
  }

  if (kind === "project" && !isMarkdownProjectDir(sourcePath)) {
    throw new Error(`Collection ${entry.id}: MarkdownProject not found at ${sourcePath}`);
  }

  if (kind === "markdown" && !(await isMarkdownDocsDir(sourcePath))) {
    throw new Error(`Collection ${entry.id}: markdown folder has no .md files at ${sourcePath}`);
  }
}

function resolveSourcePath(manifestPath: string, source: string): string {
  const base = dirname(manifestPath);
  return isAbsolute(source) ? source : resolve(base, source);
}

function prefixRoute(route: string, prefix: string): string {
  const normalized = route.replace(/^\/+/, "").replace(/\\/g, "/");
  if (!normalized || normalized === "index") {
    return prefix;
  }
  return `${prefix}/${normalized}`;
}

function prefixLink(link: string | undefined, prefix: string): string | undefined {
  if (!link) {
    return undefined;
  }
  if (link.startsWith("http://") || link.startsWith("https://") || link.startsWith("mailto:")) {
    return link;
  }
  const trimmed = link.replace(/^\/+/, "");
  return `/${prefixRoute(trimmed, prefix)}`;
}

function prefixNav(nodes: NavNode[], prefix: string): NavNode[] {
  return nodes.map((node) => ({
    text: node.text,
    link: prefixLink(node.link, prefix),
    children: node.children ? prefixNav(node.children, prefix) : undefined,
  }));
}

function prefixIndex(entries: IndexEntry[], prefix: string): IndexEntry[] {
  return entries.map((entry) => ({
    ...entry,
    pageRoute: entry.pageRoute ? prefixRoute(entry.pageRoute, prefix) : undefined,
  }));
}

function rewriteAssetPathInBody(body: string, prefix: string): string {
  return body
    .replace(/(\]\(\/assets\/)/g, `](/assets/${prefix}/`)
    .replace(/(\]\(\/downloads\/)/g, `](/downloads/${prefix}/`);
}

/** Apply route prefix to a loaded MarkdownProject. */
export function prefixProject(project: MarkdownProject, prefix: string, preservePageBody = false): MarkdownProject {
  const defaultTopic = project.siteMeta.defaultTopic
    ? `/${prefixRoute(
        project.siteMeta.defaultTopic.replace(/^\//, "").replace(/\.(html?|xhtml)$/i, ""),
        prefix,
      )}`
    : undefined;

  return {
    ...project,
    siteMeta: {
      ...project.siteMeta,
      defaultTopic,
    },
    pages: project.pages.map((page) => ({
      ...page,
      route: prefixRoute(page.route, prefix),
      markdownPath: `pages/${prefixRoute(page.markdownPath.replace(/^pages\//, ""), prefix)}`,
      body: preservePageBody ? page.body : rewriteAssetPathInBody(page.body, prefix),
      assetRefs: page.assetRefs.map((ref) =>
        ref.startsWith("/assets/") ? `/assets/${prefix}${ref.slice("/assets".length)}` : ref,
      ),
    })),
    nav: prefixNav(project.nav, prefix),
    index: prefixIndex(project.index, prefix),
  };
}

/** Convert CHM entries in a workspace to MarkdownProjects under stagingDir. */
export async function convertWorkspace(
  manifestPath: string,
  stagingDir: string,
  options: Omit<ConvertChmOptions, "sourcePath" | "outputDir"> = {},
): Promise<DocsWorkspace> {
  const manifest = await loadWorkspaceManifest(manifestPath);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(stagingDir, { recursive: true });

  const updatedCollections: DocCollectionEntry[] = [];
  for (const entry of manifest.collections) {
    const kind = inferCollectionKind(entry, manifestPath);
    if (kind === "chm") {
      const sourcePath = resolveSourcePath(manifestPath, entry.source);
      const outputDir = join(stagingDir, entry.id);
      await convertChm({ ...options, sourcePath, outputDir });
      updatedCollections.push({
        ...entry,
        kind: "project",
        source: outputDir,
      });
      continue;
    }
    updatedCollections.push({ ...entry, kind });
  }

  return {
    ...manifest,
    collections: updatedCollections,
  };
}

/** Resolve all collections in a workspace to prefixed MarkdownProjects. */
export async function resolveWorkspace(options: ResolveWorkspaceOptions): Promise<ResolvedWorkspace> {
  const manifest = await loadWorkspaceManifest(options.manifestPath);
  const warnings: ConversionWarning[] = [];
  const collections: ResolvedCollection[] = [];
  const stagingDir =
    options.stagingDir ?? join(dirname(options.manifestPath), ".chm-md-staging");

  for (const entry of manifest.collections) {
    const kind = inferCollectionKind(entry, options.manifestPath);
    const prefix = entry.routePrefix ?? entry.id;
    let projectDir: string;
    let loaded: MarkdownProject;

    if (kind === "chm") {
      const sourcePath = resolveSourcePath(options.manifestPath, entry.source);
      projectDir = join(stagingDir, entry.id);
      const { mkdir } = await import("node:fs/promises");
      await mkdir(projectDir, { recursive: true });
      const summary = await convertChm({
        ...options,
        sourcePath,
        outputDir: projectDir,
      });
      if (summary.errorCount > 0) {
        warnings.push({
          code: "workspace-convert-errors",
          message: `Collection ${entry.id} converted with ${summary.errorCount} errors`,
          sourcePath,
        });
      }
      loaded = await loadProject(projectDir);
    } else if (kind === "markdown") {
      projectDir = resolveSourcePath(options.manifestPath, entry.source);
      loaded = await loadMarkdownCollection({
        sourceDir: projectDir,
        title: entry.title,
      });
    } else {
      projectDir = resolveSourcePath(options.manifestPath, entry.source);
      loaded = await loadProject(projectDir);
    }

    const prefixed = prefixProject(loaded, prefix, options.preservePageBody);
    warnings.push(...loaded.warnings);

    collections.push({
      id: entry.id,
      title: entry.title,
      prefix,
      projectDir,
      project: prefixed,
    });
  }

  return {
    manifest,
    siteMeta: {
      title: manifest.title,
      description: manifest.description,
      convertedAt: new Date().toISOString(),
      converterVersion: CONVERTER_VERSION,
    },
    collections,
    warnings,
  };
}

export { WORKSPACE_MANIFEST_NAME };
