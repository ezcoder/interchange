import { writeFile } from "node:fs/promises";
import path from "node:path";

import { generateKeyPair } from "@intx/crypto-node";
import { hexEncode } from "@intx/types";

import { readXcodeExtensionEnrollment } from "./xcode-extension-enrollment";
import {
  enrollProductionXcodeHost,
  verifyProductionXcodeHostEnrollment,
} from "./xcode-host-enrollment";
import {
  createEnrolledWorkspaceSnapshot,
  verifyEnrolledWorkspaceSnapshot,
} from "./xcode-workspace-snapshot";

const USAGE = `usage:
  xcode-enroll key --private-key PATH --key-id ID
  xcode-enroll workspace --source DIR --snapshots-dir DIR --workspace-id ID --root-id ID --repository-id ID --platform ios --simulator-id UDID --output PATH
  xcode-enroll host --enrollment PATH
  xcode-enroll verify --enrollment PATH
`;

export async function runXcodeEnrollmentTool(
  argv: readonly string[],
): Promise<void> {
  const command = argv[0];
  const flags = parseFlags(argv.slice(1));
  switch (command) {
    case "key":
      await createExtensionKey(flags);
      return;
    case "workspace":
      await createWorkspace(flags);
      return;
    case "host":
      await enrollHost(flags);
      return;
    case "verify":
      await verifyEnrollment(flags);
      return;
    default:
      throw new Error(USAGE);
  }
}

async function createExtensionKey(flags: ParsedFlags): Promise<void> {
  requireOnly(flags, ["private-key", "key-id"]);
  const privateKeyPath = requireAbsoluteFlag(flags, "private-key");
  const keyId = requireIdentifierFlag(flags, "key-id");
  const key = await generateKeyPair();
  await writeFile(privateKeyPath, key.privateKey, { mode: 0o600, flag: "wx" });
  await writeOutput({
    keyId,
    publicKeyHex: hexEncode(key.publicKey),
    privateKeyPath,
  });
}

async function createWorkspace(flags: ParsedFlags): Promise<void> {
  requireOnly(flags, [
    "source",
    "snapshots-dir",
    "workspace-id",
    "root-id",
    "repository-id",
    "platform",
    "simulator-id",
    "output",
  ]);
  const platforms = requireFlags(flags, "platform").map(parsePlatform);
  const simulatorIds = requireFlags(flags, "simulator-id").map((value) =>
    requireIdentifier("simulator-id", value),
  );
  const result = await createEnrolledWorkspaceSnapshot({
    sourcePath: requireAbsoluteFlag(flags, "source"),
    snapshotsDir: requireAbsoluteFlag(flags, "snapshots-dir"),
    workspaceId: requireIdentifierFlag(flags, "workspace-id"),
    rootId: requireIdentifierFlag(flags, "root-id"),
    repositoryId: requireIdentifierFlag(flags, "repository-id"),
    allowedPlatforms: [...new Set(platforms)],
    allowedSimulatorIds: [...new Set(simulatorIds)],
  });
  const outputPath = requireAbsoluteFlag(flags, "output");
  await writeFile(
    outputPath,
    `${JSON.stringify(result.enrollment, null, 2)}\n`,
    { mode: 0o600, flag: "wx" },
  );
  await writeOutput({
    outputPath,
    workspace: result.enrollment,
  });
}

async function enrollHost(flags: ParsedFlags): Promise<void> {
  requireOnly(flags, ["enrollment"]);
  const enrollment = await readXcodeExtensionEnrollment(
    requireAbsoluteFlag(flags, "enrollment"),
  );
  await writeOutput(await enrollProductionXcodeHost(enrollment));
}

async function verifyEnrollment(flags: ParsedFlags): Promise<void> {
  requireOnly(flags, ["enrollment"]);
  const enrollment = await readXcodeExtensionEnrollment(
    requireAbsoluteFlag(flags, "enrollment"),
  );
  if (enrollment.executionMode === "simulator_only") {
    await verifyProductionXcodeHostEnrollment(enrollment);
  } else {
    await Promise.all(
      enrollment.tenants.flatMap((tenant) =>
        tenant.workspaces.map(verifyEnrolledWorkspaceSnapshot),
      ),
    );
  }
  await writeOutput({
    hostId: enrollment.host.hostId,
    executionMode: enrollment.executionMode,
    verified: true,
  });
}

type ParsedFlags = ReadonlyMap<string, readonly string[]>;

function parseFlags(args: readonly string[]): ParsedFlags {
  const flags = new Map<string, string[]>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (
      flag === undefined ||
      value === undefined ||
      !/^--[a-z][a-z-]*$/.test(flag) ||
      value.startsWith("--")
    ) {
      throw new Error(USAGE);
    }
    const name = flag.slice(2);
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return flags;
}

function requireOnly(flags: ParsedFlags, allowed: readonly string[]): void {
  for (const name of flags.keys()) {
    if (!allowed.includes(name)) throw new Error(`unknown flag --${name}`);
  }
}

function requireFlags(flags: ParsedFlags, name: string): readonly string[] {
  const values = flags.get(name);
  if (values === undefined || values.length === 0) {
    throw new Error(`--${name} is required`);
  }
  return values;
}

function requireFlag(flags: ParsedFlags, name: string): string {
  const values = requireFlags(flags, name);
  if (values.length !== 1 || values[0] === undefined) {
    throw new Error(`--${name} must be supplied exactly once`);
  }
  return values[0];
}

function requireAbsoluteFlag(flags: ParsedFlags, name: string): string {
  const value = requireFlag(flags, name);
  if (!path.isAbsolute(value)) throw new Error(`--${name} must be absolute`);
  return value;
}

function requireIdentifierFlag(flags: ParsedFlags, name: string): string {
  return requireIdentifier(name, requireFlag(flags, name));
}

function requireIdentifier(name: string, value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw new Error(`--${name} must be a closed identifier`);
  }
  return value;
}

function parsePlatform(value: string): "ios" | "visionos" | "watchos" {
  if (value === "ios" || value === "visionos" || value === "watchos") {
    return value;
  }
  throw new Error("--platform must be ios, visionos, or watchos");
}

async function writeOutput(value: unknown): Promise<void> {
  await Bun.write(Bun.stdout, `${JSON.stringify(value, null, 2)}\n`);
}
