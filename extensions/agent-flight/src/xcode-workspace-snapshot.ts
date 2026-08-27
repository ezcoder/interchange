import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { type } from "arktype";

import { digestXcodeExecutionPayload } from "./xcode-execution-auth";

import type { XcodeWorkspaceEnrollment } from "./xcode-extension-enrollment";

export const XCODE_SNAPSHOT_MANIFEST_NAME =
  ".interchange-xcode-snapshot.json" as const;

const Identifier = type(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const Digest = type(/^sha256:[0-9a-f]{64}$/);
const GitRevision = type(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
const SnapshotPath = type("string > 0").narrow((value, ctx) => {
  if (
    value.length > 1024 ||
    path.isAbsolute(value) ||
    value.split("/").includes("..") ||
    value.includes("\\") ||
    [...value].some((character) => character.charCodeAt(0) < 32)
  ) {
    return ctx.mustBe("a bounded safe relative snapshot path");
  }
  return true;
});
const SnapshotFile = type({
  "+": "reject",
  path: SnapshotPath,
  kind: "'file' | 'symlink'",
  executable: "boolean",
  sha256: Digest,
  linkTarget: "string",
});
export const XcodeWorkspaceSnapshotManifest = type({
  "+": "reject",
  kind: "'xcode.workspace-snapshot'",
  version: "1",
  workspaceId: Identifier,
  rootId: Identifier,
  repositoryId: Identifier,
  revision: GitRevision,
  treeDigest: Digest,
  snapshotDigest: Digest,
  files: SnapshotFile.array(),
});
export type XcodeWorkspaceSnapshotManifest =
  typeof XcodeWorkspaceSnapshotManifest.infer;

type GitIndexEntry = {
  mode: "100644" | "100755" | "120000";
  path: string;
};

export async function createEnrolledWorkspaceSnapshot(opts: {
  sourcePath: string;
  snapshotsDir: string;
  workspaceId: string;
  rootId: string;
  repositoryId: string;
  allowedPlatforms: readonly ("ios" | "visionos" | "watchos")[];
  allowedSimulatorIds: readonly string[];
}): Promise<{
  enrollment: XcodeWorkspaceEnrollment;
  manifest: XcodeWorkspaceSnapshotManifest;
}> {
  requireAbsolute("sourcePath", opts.sourcePath);
  requireAbsolute("snapshotsDir", opts.snapshotsDir);
  const sourceRoot = await realpath(opts.sourcePath);
  const sourceStat = await stat(sourceRoot);
  if (!sourceStat.isDirectory())
    throw new Error("snapshot source is not a directory");
  await requireCleanGitTree(sourceRoot);
  const revision = await runGit(sourceRoot, ["rev-parse", "HEAD"]);
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(revision)) {
    throw new Error("snapshot source HEAD is not a full Git revision");
  }
  const entries = parseGitIndex(
    await runGitBytes(sourceRoot, ["ls-files", "-s", "-z"]),
  );
  if (entries.length === 0)
    throw new Error("snapshot source has no tracked files");

  const destinationRoot = path.join(
    opts.snapshotsDir,
    opts.repositoryId,
    revision,
  );
  await mkdir(path.dirname(destinationRoot), { recursive: true, mode: 0o700 });
  await mkdir(destinationRoot, { mode: 0o700 });
  try {
    const files = [];
    for (const entry of entries) {
      const source = path.join(sourceRoot, entry.path);
      const destination = path.join(destinationRoot, entry.path);
      if (
        !isInside(sourceRoot, source) ||
        !isInside(destinationRoot, destination)
      ) {
        throw new Error("tracked snapshot path escapes its root");
      }
      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      if (entry.mode === "120000") {
        const linkTarget = await readlink(source);
        validateSnapshotSymlink(sourceRoot, source, linkTarget);
        await symlink(linkTarget, destination);
        files.push({
          path: entry.path,
          kind: "symlink" as const,
          executable: false,
          sha256: digestBytes(new TextEncoder().encode(linkTarget)),
          linkTarget,
        });
      } else {
        await copyFile(source, destination);
        const bytes = await readFile(destination);
        const executable = entry.mode === "100755";
        await chmod(destination, executable ? 0o500 : 0o400);
        files.push({
          path: entry.path,
          kind: "file" as const,
          executable,
          sha256: digestBytes(bytes),
          linkTarget: "",
        });
      }
    }
    files.sort((left, right) => left.path.localeCompare(right.path, "en"));
    const treeDigest = digestXcodeExecutionPayload({
      kind: "xcode.source-tree",
      version: 1,
      repositoryId: opts.repositoryId,
      revision,
      files,
    });
    const snapshotDigest = digestXcodeExecutionPayload({
      kind: "xcode.workspace-snapshot-binding",
      version: 1,
      workspaceId: opts.workspaceId,
      rootId: opts.rootId,
      repositoryId: opts.repositoryId,
      revision,
      treeDigest,
      files,
    });
    const manifest = XcodeWorkspaceSnapshotManifest.assert({
      kind: "xcode.workspace-snapshot",
      version: 1,
      workspaceId: opts.workspaceId,
      rootId: opts.rootId,
      repositoryId: opts.repositoryId,
      revision,
      treeDigest,
      snapshotDigest,
      files,
    });
    const manifestPath = path.join(
      destinationRoot,
      XCODE_SNAPSHOT_MANIFEST_NAME,
    );
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o400,
      flag: "wx",
    });
    await makeDirectoriesReadOnly(destinationRoot);
    await requireCleanGitTree(sourceRoot);
    if ((await runGit(sourceRoot, ["rev-parse", "HEAD"])) !== revision) {
      throw new Error("snapshot source revision changed while enrolling");
    }

    const enrollment: XcodeWorkspaceEnrollment = {
      workspaceId: opts.workspaceId,
      rootId: opts.rootId,
      rootPath: destinationRoot,
      manifestPath,
      snapshotDigest,
      repositoryId: opts.repositoryId,
      revision,
      treeDigest,
      readOnly: true,
      allowedPlatforms: [...opts.allowedPlatforms],
      allowedSimulatorIds: [...opts.allowedSimulatorIds],
    };
    await verifyEnrolledWorkspaceSnapshot(enrollment);
    return { enrollment, manifest };
  } catch (cause) {
    await chmod(destinationRoot, 0o700).catch(() => undefined);
    await rm(destinationRoot, { recursive: true, force: true });
    throw cause;
  }
}

export async function verifyEnrolledWorkspaceSnapshot(
  enrollment: XcodeWorkspaceEnrollment,
): Promise<void> {
  const root = await realpath(enrollment.rootPath);
  const expectedManifestPath = path.join(root, XCODE_SNAPSHOT_MANIFEST_NAME);
  const manifestPath = await realpath(enrollment.manifestPath);
  if (manifestPath !== expectedManifestPath) {
    throw new Error(
      "Xcode snapshot manifest is not at the fixed root location",
    );
  }
  const raw: unknown = await Bun.file(manifestPath).json();
  const manifest = XcodeWorkspaceSnapshotManifest.assert(raw);
  if (
    manifest.workspaceId !== enrollment.workspaceId ||
    manifest.rootId !== enrollment.rootId ||
    manifest.repositoryId !== enrollment.repositoryId ||
    manifest.revision !== enrollment.revision ||
    manifest.treeDigest !== enrollment.treeDigest ||
    manifest.snapshotDigest !== enrollment.snapshotDigest
  ) {
    throw new Error("Xcode snapshot manifest does not match enrollment");
  }
  const expectedTreeDigest = digestXcodeExecutionPayload({
    kind: "xcode.source-tree",
    version: 1,
    repositoryId: manifest.repositoryId,
    revision: manifest.revision,
    files: manifest.files,
  });
  const expectedSnapshotDigest = digestXcodeExecutionPayload({
    kind: "xcode.workspace-snapshot-binding",
    version: 1,
    workspaceId: manifest.workspaceId,
    rootId: manifest.rootId,
    repositoryId: manifest.repositoryId,
    revision: manifest.revision,
    treeDigest: expectedTreeDigest,
    files: manifest.files,
  });
  if (
    manifest.treeDigest !== expectedTreeDigest ||
    manifest.snapshotDigest !== expectedSnapshotDigest
  ) {
    throw new Error("Xcode snapshot manifest digest is invalid");
  }

  const actualPaths = await listSnapshotPaths(root, "");
  const expectedPaths = manifest.files.map((file) => file.path);
  if (
    actualPaths.length !== expectedPaths.length ||
    actualPaths.some((value, index) => value !== expectedPaths[index])
  ) {
    throw new Error("Xcode snapshot file set drifted from its manifest");
  }
  for (const file of manifest.files) {
    const absolute = path.join(root, file.path);
    const fileStat = await lstat(absolute);
    if (!fileStat.isSymbolicLink() && (fileStat.mode & 0o222) !== 0) {
      throw new Error(`Xcode snapshot path is writable: ${file.path}`);
    }
    if (file.kind === "file") {
      if (!fileStat.isFile())
        throw new Error(`Xcode snapshot file type drifted: ${file.path}`);
      const executable = (fileStat.mode & 0o111) !== 0;
      if (
        executable !== file.executable ||
        digestBytes(await readFile(absolute)) !== file.sha256
      ) {
        throw new Error(`Xcode snapshot file content drifted: ${file.path}`);
      }
    } else {
      if (!fileStat.isSymbolicLink())
        throw new Error(`Xcode snapshot link type drifted: ${file.path}`);
      const linkTarget = await readlink(absolute);
      validateSnapshotSymlink(root, absolute, linkTarget);
      if (
        file.executable ||
        linkTarget !== file.linkTarget ||
        digestBytes(new TextEncoder().encode(linkTarget)) !== file.sha256
      ) {
        throw new Error(`Xcode snapshot link content drifted: ${file.path}`);
      }
    }
  }
}

async function listSnapshotPaths(
  root: string,
  relative: string,
): Promise<string[]> {
  const directory = relative === "" ? root : path.join(root, relative);
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
  const paths: string[] = [];
  for (const entry of entries) {
    const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (child === XCODE_SNAPSHOT_MANIFEST_NAME) continue;
    if (entry.isDirectory()) {
      paths.push(...(await listSnapshotPaths(root, child)));
    } else {
      paths.push(child);
    }
  }
  return paths.sort((left, right) => left.localeCompare(right, "en"));
}

async function makeDirectoriesReadOnly(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const child = path.join(root, entry.name);
    await makeDirectoriesReadOnly(child);
    await chmod(child, 0o500);
  }
  await chmod(root, 0o500);
}

async function requireCleanGitTree(root: string): Promise<void> {
  const status = await runGit(root, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
  ]);
  if (status !== "") throw new Error("snapshot source Git tree must be clean");
}

async function runGit(root: string, args: readonly string[]): Promise<string> {
  return new TextDecoder().decode(await runGitBytes(root, args)).trim();
}

async function runGitBytes(
  root: string,
  args: readonly string[],
): Promise<Uint8Array> {
  const child = Bun.spawn(["/usr/bin/git", "-C", root, ...args], {
    stdin: "ignore",
    stdout: "pipe",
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
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git snapshot inspection failed: ${stderr.trim()}`);
  }
  return stdout;
}

function parseGitIndex(bytes: Uint8Array): GitIndexEntry[] {
  const entries: GitIndexEntry[] = [];
  const decoded = new TextDecoder().decode(bytes);
  for (const record of decoded.split("\0")) {
    if (record === "") continue;
    const match = /^(100644|100755|120000) [0-9a-f]+ 0\t(.+)$/.exec(record);
    if (match === null) {
      throw new Error(
        "snapshot source contains an unsupported Git index entry",
      );
    }
    const mode = match[1];
    const trackedPath = match[2];
    if (
      (mode !== "100644" && mode !== "100755" && mode !== "120000") ||
      trackedPath === undefined
    ) {
      throw new Error("snapshot Git index entry is incomplete");
    }
    if (
      path.isAbsolute(trackedPath) ||
      trackedPath.split("/").includes("..") ||
      trackedPath.includes("\\") ||
      [...trackedPath].some((character) => character.charCodeAt(0) < 32)
    ) {
      throw new Error("snapshot Git index contains an unsafe path");
    }
    entries.push({ mode, path: trackedPath });
  }
  entries.sort((left, right) => left.path.localeCompare(right.path, "en"));
  return entries;
}

function validateSnapshotSymlink(
  root: string,
  linkPath: string,
  linkTarget: string,
): void {
  if (
    path.isAbsolute(linkTarget) ||
    !isInside(root, path.resolve(path.dirname(linkPath), linkTarget))
  ) {
    throw new Error("snapshot source contains a symlink that escapes its root");
  }
}

function digestBytes(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function requireAbsolute(name: string, value: string): void {
  if (!path.isAbsolute(value)) throw new Error(`${name} must be absolute`);
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}
