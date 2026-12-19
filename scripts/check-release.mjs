import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const group = read(".changeset/config.json").linked[0];
const tag = process.argv[2];
assert.match(tag ?? "", /^v\d+\.\d+\.\d+(-[\w.-]+)?$/);
for (const name of group) {
  const dir = "packages/" + name.split("/")[1];
  const pkg = read(dir + "/package.json");
  assert.equal(pkg.name, name);
  assert.notEqual(pkg.private, true, name + " must be publishable");
  assert.equal("v" + pkg.version, tag, name + " version must match " + tag);
  assert.equal(pkg.publishConfig.access, "public");
  assert.equal(pkg.license, "LGPL-2.1-only");
  assert.equal(pkg.repository.directory, dir);
}
console.log("Release metadata matches", tag);
