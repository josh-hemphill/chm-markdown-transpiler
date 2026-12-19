import { readFileSync } from "node:fs";
import { it, expect } from "vitest";
import { spawnSync } from "node:child_process";

// Exercise the actual ordered run steps with a shell function standing in
// for pnpm. No workflow command or publishing credential reaches npm.
it.each([true, false])("release dry run with failed tests = %s", (fail) => {
  const workflow = readFileSync(".github/workflows/release.yml", "utf8");
  const commands = [...workflow.matchAll(/^\s*(?:- )?run: (pnpm [a-z :\-]+)$/gm)].map((m) => m[1]);
  expect(commands).toContain("pnpm test");
  expect(commands.at(-1)).toBe("pnpm release");
  expect(workflow).not.toContain("continue-on-error: true");
  const result = spawnSync(
    "bash",
    [
      "-ec",
      `
 function pnpm() {
  if [[ "$1" == "test" && "${fail}" == "true" ]]; then return 42; fi
  if [[ "$1" == "release" ]]; then echo PUBLISH_SENTINEL; fi
  return 0
 }
 ${commands.join("\n")}
 `,
    ],
    { encoding: "utf8", env: {} },
  );
  expect(result.status).toBe(fail ? 42 : 0);
  expect(result.stdout.includes("PUBLISH_SENTINEL")).toBe(!fail);
});
