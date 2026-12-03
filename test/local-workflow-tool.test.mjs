import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Canonical temp root: `tmpdir()` can be an 8.3 short path on Windows while
// the helpers below compare against canonical paths.
const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "feishu-local-workflow-tool-"));
const { validateTestFiles, relativeTestPaths, TestFileError } = await import("../dist/development/web/testFiles.js");
const { buildWorkflowLaunchSpec, buildWorkflowSteps } = await import("../dist/development/web/commands.js");
test.after(() => rm(root, { recursive: true, force: true }));

async function workspace() {
  const dir = await mkdtemp(path.join(root, "workspace-"));
  await mkdir(path.join(dir, "tests"));
  await writeFile(path.join(dir, "tests", "auth.test.ts"), "export {}\n");
  return dir;
}

const recipeSteps = [
  { id: "typecheck", kind: "typecheck", enabled: true },
  { id: "lint", kind: "lint", enabled: true },
  { id: "test_selected", kind: "test_selected", enabled: true },
  { id: "build", kind: "build", enabled: true },
];

test("validates selected test files as regular, contained relative paths", async () => {
  const dir = await workspace();
  const absolute = validateTestFiles(["tests/auth.test.ts"], dir);
  assert.deepEqual(relativeTestPaths(absolute, dir), ["tests/auth.test.ts"]);
  for (const candidate of ["../escape.test.ts", "tests\\auth.test.ts", "C:/escape.test.ts", "tests/missing.test.ts", "tests/auth.txt", "-option.test.ts", "tests/a&b.test.ts", "tests/has space.test.ts"]) {
    assert.throws(() => validateTestFiles([candidate], dir), TestFileError);
  }
  assert.throws(() => validateTestFiles(["tests/auth.test.ts", "tests/auth.test.ts"], dir), /duplicate/i);
});

test("containment compares canonical paths so a non-canonical root still matches", async () => {
  // Windows CI hands out workspace roots that are not byte-identical to their
  // canonical form (an 8.3 short path such as C:\Users\RUNNER~1\...). The
  // canonical form is what the containment check compares against, so a valid
  // file must not be reported as escaping just because the root spelling
  // differs.
  const dir = await workspace();
  const variants = [
    dir + path.sep,
    path.join(dir, ".", "tests", ".."),
  ];
  for (const root of variants) {
    assert.notEqual(path.resolve(root), undefined);
    const absolute = validateTestFiles(["tests/auth.test.ts"], root);
    assert.deepEqual(relativeTestPaths(absolute, root), ["tests/auth.test.ts"]);
  }
  // Escapes stay rejected regardless of how the root is spelled.
  for (const root of variants) {
    assert.throws(() => validateTestFiles(["../escape.test.ts"], root), TestFileError);
  }
});

test("builds only fixed PNPM actions and skips selected tests without inputs", () => {
  const withTest = buildWorkflowSteps(recipeSteps, root, ["tests/auth.test.ts"]);
  const selected = withTest.find((step) => step.id === "test_selected");
  assert.equal(selected?.enabled, true);
  assert.match(selected?.args.at(-1) ?? "", /tests\/auth\.test\.ts/);
  const withoutTest = buildWorkflowSteps(recipeSteps, root, []);
  assert.equal(withoutTest.find((step) => step.id === "test_selected")?.enabled, false);
  const launch = buildWorkflowLaunchSpec("exampleapp-web", "verify_web", "a".repeat(64), root, recipeSteps, [], 60_000, [path.join(root, "dist")]);
  assert.equal(launch.steps.length, 4);
  assert.equal(launch.steps.find((step) => step.id === "test_selected")?.enabled, false);
  for (const step of launch.steps) {
    assert.equal(step.timeoutMs, 300_000);
    assert.equal(step.executable.length > 0, true);
  }
});
