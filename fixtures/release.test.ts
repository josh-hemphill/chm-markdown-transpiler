import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { it, expect } from "vitest";
import { spawnSync } from "node:child_process";

const workflow = readFileSync(".github/workflows/release.yml", "utf8");
const version = JSON.parse(readFileSync("packages/cli/package.json", "utf8")).version;
const tag = "v" + version;
const guard = workflow
  .match(/Require matching release tag\n\s+run: \|\n((?:          [^\n]+\n)+)/)?.[1]
  ?.trim()
  .replaceAll("\n          ", "\n");
const steps = [...workflow.matchAll(/^\s*(?:- )?run: (pnpm [a-z :\-]+)$/gm)].map((m) => m[1]!);

it("release runs each verification before a tag-only publish", () => {
  expect(steps).toEqual([
    "pnpm install --frozen-lockfile",
    "pnpm build",
    "pnpm typecheck",
    "pnpm test",
    "pnpm run smoke:packed",
    "pnpm release",
  ]);
  expect(workflow.indexOf("Require matching release tag")).toBeGreaterThan(
    workflow.indexOf("pnpm run smoke:packed"),
  );
  expect(workflow.indexOf("Require matching release tag")).toBeLessThan(
    workflow.indexOf("pnpm release"),
  );
  expect(workflow).not.toContain("continue-on-error: true");
  expect(workflow).toContain('NPM_CONFIG_PROVENANCE: "true"');
});

// Allow only the two expected guard lines. Substitute a sentinel for the
// package manager and run the real local version check without credentials.
it.each([
  ["passing tag", "", "tag", tag, true],
  ["branch dispatch", "", "branch", tag, false],
  ["wrong tag", "", "tag", "v999.0.0", false],
  ["missing tag", "", "tag", "", false],
  ...steps.slice(0, -1).map((step) => [step, step, "tag", tag, false] as const),
] as const)("release rehearsal: %s", (_, failure, refType, refName, pass) => {
  expect(guard).toBe('test "$GITHUB_REF_TYPE" = tag\nnode scripts/check-release.mjs "$GITHUB_REF_NAME"');
  const script = steps
    .map((step) => (step === "pnpm release" ? guard + "\npnpm release" : step))
    .join("\n");
  const run = spawnSync(
    "bash",
    [
      "-ec",
      `
 function pnpm() {
   if [[ "pnpm $*" == "$FAIL_STEP" ]]; then return 42; fi
   if [[ "$1" == "release" ]]; then echo PUBLISH_SENTINEL; fi
   return 0
 }
 ${script}`,
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        FAIL_STEP: failure,
        GITHUB_REF_TYPE: refType,
        GITHUB_REF_NAME: refName,
      },
    },
  );
  expect(run.status).toBe(pass ? 0 : failure ? 42 : 1);
  expect(run.stdout.includes("PUBLISH_SENTINEL")).toBe(pass);
});

it.each([
  ["name", "@chm-md/other"],
  ["license", "MIT"],
  ["private", true],
  ["publishConfig", { access: "restricted" }],
  ["repository", { directory: "packages/other" }],
  ["version", "0.0.0"],
])("release preflight rejects incorrect %s in a linked package", (field, value) => {
  const cwd = mkdtempSync(join(tmpdir(), "chm-release-"));
  try {
    const pkg = JSON.parse(readFileSync("packages/cli/package.json", "utf8"));
    mkdirSync(join(cwd, "packages/cli"), { recursive: true });
    mkdirSync(join(cwd, ".changeset"));
    writeFileSync(join(cwd, ".changeset/config.json"), JSON.stringify({ linked: [[pkg.name]] }));
    const check = () =>
      spawnSync(process.execPath, [resolve("scripts/check-release.mjs"), tag], {
        cwd,
        encoding: "utf8",
      });
    const file = join(cwd, "packages/cli/package.json");
    writeFileSync(file, JSON.stringify(pkg));
    expect(check().status).toBe(0);
    writeFileSync(file, JSON.stringify({ ...pkg, [field as string]: value }));
    expect(check().status).toBe(1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
