import { afterEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { generateKeyPair } from "@intx/crypto-node";
import { hexEncode } from "@intx/types";

import type { XcodeExtensionEnrollment } from "./xcode-extension-enrollment";
import {
  enrollProductionXcodeHost,
  verifyProductionXcodeHostEnrollment,
} from "./xcode-host-enrollment";
import { createEnrolledWorkspaceSnapshot } from "./xcode-workspace-snapshot";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(async (dir) => {
      await makeWritable(dir);
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("production Xcode host enrollment", () => {
  test("requires an exact durable host state before simulator-only execution", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "intx-xcode-host-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "source");
    await mkdir(path.join(source, "RipCat.xcworkspace"), { recursive: true });
    await writeFile(
      path.join(source, "RipCat.xcworkspace", "contents.xcworkspacedata"),
      "<Workspace/>\n",
    );
    await runGit(source, ["init"]);
    await runGit(source, ["config", "user.name", "Interchange Test"]);
    await runGit(source, ["config", "user.email", "test@interchange.invalid"]);
    await runGit(source, ["add", "."]);
    await runGit(source, ["commit", "-m", "fixture"]);
    const { enrollment: workspace } = await createEnrolledWorkspaceSnapshot({
      sourcePath: source,
      snapshotsDir: path.join(root, "snapshots"),
      workspaceId: "workspace_ripcat_01",
      rootId: "root_ripcat_01",
      repositoryId: "repo_ripcat",
      allowedPlatforms: ["ios"],
      allowedSimulatorIds: ["SIMULATOR-UDID-01"],
    });
    const key = await generateKeyPair();
    const privateKeyPath = path.join(root, "extension.private");
    await writeFile(privateKeyPath, key.privateKey, { mode: 0o600 });
    const enrollment: XcodeExtensionEnrollment = {
      kind: "xcode.execution-extension-enrollment",
      version: 1,
      executionMode: "simulator_only",
      host: {
        hostId: "mac_builder_test",
        policy: "apple_simulator_only_v1",
      },
      extension: {
        keyId: "extension_test",
        publicKeyHex: hexEncode(key.publicKey),
        privateKeyPath,
      },
      storageDir: path.join(root, "state"),
      tenants: [
        {
          tenantId: "tenant_acme",
          requestKeys: [],
          approvalKeys: [],
          cancellationKeys: [],
          workspaces: [workspace],
        },
      ],
    };

    await expect(
      verifyProductionXcodeHostEnrollment(enrollment),
    ).rejects.toThrow();
    const state = await enrollProductionXcodeHost(enrollment);
    expect(state.configurationDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    await expect(
      verifyProductionXcodeHostEnrollment(enrollment),
    ).resolves.toEqual(state);

    const drifted: XcodeExtensionEnrollment = {
      ...enrollment,
      host: { ...enrollment.host, hostId: "other_mac_builder" },
    };
    await expect(verifyProductionXcodeHostEnrollment(drifted)).rejects.toThrow(
      "does not match",
    );
  });

  test("refuses to enroll disabled production mode", async () => {
    const disabled = {
      kind: "xcode.execution-extension-enrollment" as const,
      version: 1 as const,
      executionMode: "disabled" as const,
      host: {
        hostId: "mac_builder_test",
        policy: "apple_simulator_only_v1" as const,
      },
      extension: {
        keyId: "extension_test",
        publicKeyHex: "0".repeat(64),
        privateKeyPath: "/unused",
      },
      storageDir: "/unused",
      tenants: [],
    };
    await expect(enrollProductionXcodeHost(disabled)).rejects.toThrow(
      "disabled remains the default",
    );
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
