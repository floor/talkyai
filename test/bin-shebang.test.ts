import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

describe("CLI bin shebang and git index mode", () => {
  const repoRoot = path.resolve(import.meta.dir, "..");

  test("package.json bin target starts with #!/bin/sh and is 100755 in git index", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      bin?: { talky?: string };
    };
    const relTarget = pkg.bin?.talky;
    expect(relTarget).toBe("hooks/talky");
    const absTarget = path.join(repoRoot, relTarget!);
    const firstLine = fs.readFileSync(absTarget, "utf8").split("\n")[0];
    expect(firstLine).toBe("#!/bin/sh");

    const proc = Bun.spawnSync(["git", "ls-files", "--stage", "--", relTarget!], {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const out = new TextDecoder().decode(proc.stdout).trim();
    expect(out.startsWith("100755 ")).toBe(true);
  });
});
