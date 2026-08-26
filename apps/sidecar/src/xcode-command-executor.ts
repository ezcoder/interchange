import { spawn } from "node:child_process";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
} from "node:fs/promises";
import path from "node:path";

import { XCODE_EXECUTION_MAX_ARTIFACT_BYTES } from "@intx/types/xcode-execution";

import type { XcodeArtifactCandidate } from "./xcode-artifact-store";
import {
  assertAuthorizedXcodeCommandPlan,
  type XcodeCommandPlan,
  type XcodePlannedArtifact,
  XcodePolicyError,
} from "./xcode-command-plan";
import type {
  XcodeCommandExecutionOutput,
  XcodeCommandExecutor,
  XcodeCommandExecutorOpts,
} from "./xcode-execution-core";
import { verifyEnrolledWorkspaceSnapshot } from "./xcode-workspace-snapshot";

const FIXED_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const PROCESS_SETTLE_ALLOWANCE_MS = 2_000;
const TAR_BLOCK_BYTES = 512;

type ProcessSignal = "SIGTERM" | "SIGKILL";

interface DirectProcessHandle {
  readonly pid: number;
  readonly exited: Promise<{ exitCode: number | null; signal: string | null }>;
}

interface DirectProcessSpawner {
  spawn(invocation: {
    executable: "/usr/bin/xcodebuild" | "/usr/bin/xcrun";
    args: readonly string[];
    cwd: string;
    env: Readonly<Record<string, string>>;
  }): DirectProcessHandle;
  signalProcessGroup(pid: number, signal: ProcessSignal): void;
}

/**
 * Creates the production adapter for closed, planner-issued Xcode commands.
 * It has no executable, argv, environment, cwd, or shell configuration seam.
 */
export async function createProductionXcodeCommandExecutor(opts: {
  storageDir: string;
}): Promise<XcodeCommandExecutor> {
  const runtimeRoot = path.join(opts.storageDir, "executor-runtime");
  const homeDir = path.join(runtimeRoot, "home");
  const temporaryDir = path.join(runtimeRoot, "tmp");
  await Promise.all([
    mkdir(homeDir, { recursive: true, mode: 0o700 }),
    mkdir(temporaryDir, { recursive: true, mode: 0o700 }),
  ]);
  const canonicalRuntimeRoot = await realpath(runtimeRoot);
  return createExecutor(
    {
      PATH: FIXED_PATH,
      HOME: path.join(canonicalRuntimeRoot, "home"),
      CFFIXED_USER_HOME: path.join(canonicalRuntimeRoot, "home"),
      TMPDIR: `${path.join(canonicalRuntimeRoot, "tmp")}${path.sep}`,
      USER: "interchange-xcode",
      LOGNAME: "interchange-xcode",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
    },
    createNodeProcessSpawner(),
    async (plan) => verifyEnrolledWorkspaceSnapshot(plan.workspace),
  );
}

function createExecutor(
  fixedEnvironment: Readonly<Record<string, string>>,
  spawner: DirectProcessSpawner,
  verifyWorkspace: (plan: XcodeCommandPlan) => Promise<void>,
): XcodeCommandExecutor {
  return {
    async execute(
      plan: XcodeCommandPlan,
      opts: XcodeCommandExecutorOpts,
    ): Promise<XcodeCommandExecutionOutput> {
      assertAuthorizedXcodeCommandPlan(plan);
      await verifyWorkspace(plan);
      if (opts.signal.aborted) {
        throw new Error("Xcode command was cancelled before direct spawn");
      }

      const handle = spawner.spawn({
        executable: plan.executable,
        args: plan.args,
        cwd: plan.cwd,
        env: fixedEnvironment,
      });
      let exited = false;
      let termination: Promise<void> | undefined;
      const terminate = () => {
        if (termination !== undefined) return;
        termination = terminateProcessGroup(
          handle,
          opts.cancellationGraceMs,
          spawner,
        );
      };
      opts.signal.addEventListener("abort", terminate, { once: true });
      if (opts.signal.aborted) terminate();

      const status = await handle.exited;
      exited = true;
      opts.signal.removeEventListener("abort", terminate);
      if (termination !== undefined) await termination;
      if (opts.signal.aborted) {
        throw new Error("Xcode command process group terminated");
      }
      if (!exited) {
        throw new Error("Xcode command process did not reach a terminal state");
      }

      return {
        exitCode: normalizeExitStatus(status.exitCode, status.signal),
        artifacts: await collectDeclaredArtifacts(plan.artifacts),
      };
    },
  };
}

async function terminateProcessGroup(
  handle: DirectProcessHandle,
  graceMs: number,
  spawner: DirectProcessSpawner,
): Promise<void> {
  signalProcessGroupIgnoringMissing(spawner, handle.pid, "SIGTERM");
  const exitedDuringGrace = await Promise.race([
    handle.exited.then(() => true),
    delay(graceMs).then(() => false),
  ]);
  if (!exitedDuringGrace) {
    signalProcessGroupIgnoringMissing(spawner, handle.pid, "SIGKILL");
    const killed = await Promise.race([
      handle.exited.then(() => true),
      delay(PROCESS_SETTLE_ALLOWANCE_MS).then(() => false),
    ]);
    if (!killed) {
      throw new Error("Xcode command process group did not exit after SIGKILL");
    }
  }
}

function signalProcessGroupIgnoringMissing(
  spawner: DirectProcessSpawner,
  pid: number,
  signal: ProcessSignal,
): void {
  try {
    spawner.signalProcessGroup(pid, signal);
  } catch (cause) {
    if (
      !(cause instanceof Error && "code" in cause && cause.code === "ESRCH")
    ) {
      throw cause;
    }
  }
}

function createNodeProcessSpawner(): DirectProcessSpawner {
  return {
    spawn(invocation) {
      const child = spawn(invocation.executable, [...invocation.args], {
        cwd: invocation.cwd,
        detached: true,
        env: { ...invocation.env },
        shell: false,
        stdio: "ignore",
      });
      if (child.pid === undefined) {
        throw new Error("Xcode command direct spawn did not return a pid");
      }
      const exited = new Promise<{
        exitCode: number | null;
        signal: string | null;
      }>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (exitCode, signal) => {
          resolve({ exitCode, signal });
        });
      });
      return { pid: child.pid, exited };
    },
    signalProcessGroup(pid, signal) {
      process.kill(-pid, signal);
    },
  };
}

async function collectDeclaredArtifacts(
  artifacts: readonly XcodePlannedArtifact[],
): Promise<readonly XcodeArtifactCandidate[]> {
  const candidates: XcodeArtifactCandidate[] = [];
  for (const artifact of artifacts) {
    try {
      const artifactStat = await lstat(artifact.outputPath);
      const bytes = artifactStat.isDirectory()
        ? await createDeterministicTar(artifact.outputPath)
        : artifactStat.isFile()
          ? new Uint8Array(await readFile(artifact.outputPath))
          : null;
      if (bytes === null) continue;
      if (bytes.byteLength > XCODE_EXECUTION_MAX_ARTIFACT_BYTES) {
        candidates.push({ ...artifact, bytes });
        continue;
      }
      candidates.push({
        artifactId: artifact.artifactId,
        kind: artifact.kind,
        mediaType: artifact.mediaType,
        bytes,
      });
    } catch (cause) {
      if (
        cause instanceof Error &&
        "code" in cause &&
        cause.code === "ENOENT"
      ) {
        continue;
      }
      throw cause;
    }
  }
  return candidates;
}

async function createDeterministicTar(root: string): Promise<Uint8Array> {
  const records = await listArtifactRecords(root, "");
  const chunks: Uint8Array[] = [];
  let totalBytes = TAR_BLOCK_BYTES * 2;
  for (const record of records) {
    const body =
      record.kind === "file" ? await readFile(record.absolute) : null;
    const bodyBytes = body?.byteLength ?? 0;
    totalBytes += TAR_BLOCK_BYTES + roundUpToTarBlock(bodyBytes);
    if (totalBytes > XCODE_EXECUTION_MAX_ARTIFACT_BYTES + TAR_BLOCK_BYTES * 4) {
      throw new XcodePolicyError(
        "declared artifact exceeds the host packaging ceiling",
      );
    }
    chunks.push(
      createTarHeader(
        record.relative,
        record.kind,
        bodyBytes,
        record.linkTarget,
      ),
    );
    if (body !== null) {
      chunks.push(new Uint8Array(body));
      const padding = roundUpToTarBlock(body.byteLength) - body.byteLength;
      if (padding > 0) chunks.push(new Uint8Array(padding));
    }
  }
  chunks.push(new Uint8Array(TAR_BLOCK_BYTES * 2));
  return concatenate(chunks, totalBytes);
}

type ArtifactRecord = {
  absolute: string;
  relative: string;
  kind: "file" | "directory" | "symlink";
  linkTarget: string;
};

async function listArtifactRecords(
  root: string,
  relative: string,
): Promise<ArtifactRecord[]> {
  const absolute = relative === "" ? root : path.join(root, relative);
  const entries = await readdir(absolute, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name, "en"));
  const records: ArtifactRecord[] = [];
  if (relative !== "") {
    records.push({
      absolute,
      relative: `${relative}/`,
      kind: "directory",
      linkTarget: "",
    });
  }
  for (const entry of entries) {
    const childRelative =
      relative === "" ? entry.name : `${relative}/${entry.name}`;
    const childAbsolute = path.join(root, childRelative);
    if (entry.isDirectory()) {
      records.push(...(await listArtifactRecords(root, childRelative)));
    } else if (entry.isFile()) {
      records.push({
        absolute: childAbsolute,
        relative: childRelative,
        kind: "file",
        linkTarget: "",
      });
    } else if (entry.isSymbolicLink()) {
      const linkTarget = await readlink(childAbsolute);
      if (path.isAbsolute(linkTarget)) {
        throw new XcodePolicyError(
          "declared artifact contains an absolute symlink",
        );
      }
      const resolvedTarget = path.resolve(
        path.dirname(childAbsolute),
        linkTarget,
      );
      if (!isInside(root, resolvedTarget)) {
        throw new XcodePolicyError(
          "declared artifact symlink escapes its bundle",
        );
      }
      records.push({
        absolute: childAbsolute,
        relative: childRelative,
        kind: "symlink",
        linkTarget,
      });
    } else {
      throw new XcodePolicyError(
        "declared artifact contains an unsupported entry",
      );
    }
  }
  return records;
}

function createTarHeader(
  name: string,
  kind: ArtifactRecord["kind"],
  byteCount: number,
  linkTarget: string,
): Uint8Array {
  const { prefix, basename } = splitTarPath(name);
  const header = new Uint8Array(TAR_BLOCK_BYTES);
  writeTarString(header, 0, 100, basename);
  writeTarOctal(header, 100, 8, kind === "file" ? 0o600 : 0o700);
  writeTarOctal(header, 108, 8, 0);
  writeTarOctal(header, 116, 8, 0);
  writeTarOctal(header, 124, 12, byteCount);
  writeTarOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = kind === "file" ? 0x30 : kind === "directory" ? 0x35 : 0x32;
  writeTarString(header, 157, 100, linkTarget);
  writeTarString(header, 257, 6, "ustar");
  header[263] = 0x30;
  header[264] = 0x30;
  writeTarString(header, 345, 155, prefix);
  const checksum = header.reduce((sum, value) => sum + value, 0);
  writeTarOctal(header, 148, 8, checksum);
  return header;
}

function splitTarPath(name: string): { prefix: string; basename: string } {
  if (new TextEncoder().encode(name).byteLength <= 100) {
    return { prefix: "", basename: name };
  }
  for (
    let index = name.lastIndexOf("/");
    index > 0;
    index = name.lastIndexOf("/", index - 1)
  ) {
    const prefix = name.slice(0, index);
    const basename = name.slice(index + 1);
    if (
      new TextEncoder().encode(prefix).byteLength <= 155 &&
      new TextEncoder().encode(basename).byteLength <= 100
    ) {
      return { prefix, basename };
    }
  }
  throw new XcodePolicyError(
    "declared artifact path exceeds the tar name ceiling",
  );
}

function writeTarString(
  target: Uint8Array,
  offset: number,
  width: number,
  value: string,
): void {
  const encoded = new TextEncoder().encode(value);
  if (encoded.byteLength > width) {
    throw new XcodePolicyError("declared artifact tar field is too long");
  }
  target.set(encoded, offset);
}

function writeTarOctal(
  target: Uint8Array,
  offset: number,
  width: number,
  value: number,
): void {
  const encoded = value.toString(8).padStart(width - 2, "0");
  writeTarString(target, offset, width - 1, encoded);
  target[offset + width - 1] = 0;
}

function concatenate(
  chunks: readonly Uint8Array[],
  byteCount: number,
): Uint8Array {
  const output = new Uint8Array(byteCount);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function roundUpToTarBlock(byteCount: number): number {
  return Math.ceil(byteCount / TAR_BLOCK_BYTES) * TAR_BLOCK_BYTES;
}

function normalizeExitStatus(
  exitCode: number | null,
  signal: string | null,
): number {
  if (exitCode !== null) return exitCode;
  return signal === null ? 1 : 128 + signalNumber(signal);
}

function signalNumber(signal: string): number {
  switch (signal) {
    case "SIGTERM":
      return 15;
    case "SIGKILL":
      return 9;
    default:
      return 1;
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Test-only constructor; production child wiring cannot supply a spawner. */
export function createXcodeCommandExecutorForTests(opts: {
  fixedEnvironment: Readonly<Record<string, string>>;
  spawner: DirectProcessSpawner;
}): XcodeCommandExecutor {
  return createExecutor(
    opts.fixedEnvironment,
    opts.spawner,
    async () => undefined,
  );
}

export type { DirectProcessHandle, DirectProcessSpawner };
