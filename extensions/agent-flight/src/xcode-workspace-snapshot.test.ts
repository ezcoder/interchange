import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createEnrolledWorkspaceSnapshot,
  verifyEnrolledWorkspaceSnapshot,
} from "./xcode-workspace-snapshot";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(async (dir) => {
      await makeWritable(dir);
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

async function createGitFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "intx-xcode-snapshot-"));
  temporaryDirectories.push(root);
  const source = path.join(root, "source");
  const snapshotsDir = path.join(root, "snapshots");
  await mkdir(path.join(source, "RipCat.xcworkspace"), { recursive: true });
  await writeFile(
    path.join(source, "RipCat.xcworkspace", "contents.xcworkspacedata"),
    "<Workspace/>\n",
  );
  await writeFile(path.join(source, "Package.resolved"), "{}\n");
  await runGit(source, ["init"]);
  await runGit(source, ["config", "user.name", "Interchange Test"]);
  await runGit(source, ["config", "user.email", "test@interchange.invalid"]);
  await runGit(source, ["add", "."]);
  await runGit(source, ["commit", "-m", "fixture"]);
  return { root, source, snapshotsDir };
}

async function enrollFixture() {
  const fixture = await createGitFixture();
  const result = await createEnrolledWorkspaceSnapshot({
    sourcePath: fixture.source,
    snapshotsDir: fixture.snapshotsDir,
    workspaceId: "workspace_ripcat_01",
    rootId: "root_ripcat_01",
    repositoryId: "repo_ripcat",
    allowedPlatforms: ["ios"],
    allowedSimulatorIds: ["SIMULATOR-UDID-01"],
  });
  return { ...fixture, ...result };
}

describe("Xcode workspace snapshot enrollment", () => {
  test("copies only a clean tracked Git tree into a verified read-only snapshot", async () => {
    const result = await enrollFixture();
    expect(result.enrollment.allowedPlatforms).toEqual(["ios"]);
    expect(result.enrollment.allowedSimulatorIds).toEqual([
      "SIMULATOR-UDID-01",
    ]);
    expect(result.enrollment.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(result.enrollment.snapshotDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(result.enrollment.treeDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    await expect(
      verifyEnrolledWorkspaceSnapshot(result.enrollment),
    ).resolves.toBeUndefined();
  });

  test("rejects a dirty source before creating an enrolled snapshot", async () => {
    const fixture = await createGitFixture();
    await writeFile(
      path.join(fixture.source, "untracked.txt"),
      "not enrolled\n",
    );
    await expect(
      createEnrolledWorkspaceSnapshot({
        sourcePath: fixture.source,
        snapshotsDir: fixture.snapshotsDir,
        workspaceId: "workspace_ripcat_01",
        rootId: "root_ripcat_01",
        repositoryId: "repo_ripcat",
        allowedPlatforms: ["ios"],
        allowedSimulatorIds: ["SIMULATOR-UDID-01"],
      }),
    ).rejects.toThrow("must be clean");
  });

  test("detects content, permission, and file-set drift after enrollment", async () => {
    const result = await enrollFixture();
    const packageResolved = path.join(
      result.enrollment.rootPath,
      "Package.resolved",
    );
    await chmod(result.enrollment.rootPath, 0o700);
    await chmod(packageResolved, 0o600);
    await writeFile(packageResolved, '{"drift":true}\n');

    await expect(
      verifyEnrolledWorkspaceSnapshot(result.enrollment),
    ).rejects.toThrow(/writable|drifted/);
  });

  test("rejects tracked symlinks that escape the source root", async () => {
    const fixture = await createGitFixture();
    const outside = path.join(fixture.root, "outside.txt");
    await writeFile(outside, "outside\n");
    await symlink(outside, path.join(fixture.source, "escape"));
    await runGit(fixture.source, ["add", "escape"]);
    await runGit(fixture.source, ["commit", "-m", "add escaping symlink"]);

    await expect(
      createEnrolledWorkspaceSnapshot({
        sourcePath: fixture.source,
        snapshotsDir: fixture.snapshotsDir,
        workspaceId: "workspace_ripcat_01",
        rootId: "root_ripcat_01",
        repositoryId: "repo_ripcat",
        allowedPlatforms: ["ios"],
        allowedSimulatorIds: ["SIMULATOR-UDID-01"],
      }),
    ).rejects.toThrow("symlink that escapes");
  });
});

async function runGit(root: string, args: readonly string[]): Promise<void> {
  const child = Bun.spawn(["/usr/bin/git", "-C", root, ...args], {
    stdout: "ignore",
    stderr: "pipe",
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: "/var/empty",
      LANG: "C",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  const [exitCode, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(stderr);
}

async function makeWritable(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  await chmod(root, 0o700).catch(() => undefined);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    await makeWritable(path.join(root, entry.name));
  }
}
