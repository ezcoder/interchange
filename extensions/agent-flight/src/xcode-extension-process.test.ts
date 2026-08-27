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
import { createRuntimeCapabilities } from "@intx/types/runtime-capabilities";
import {
  AGENT_FLIGHT_XCODE_EXTENSION_DESCRIPTOR,
  XCODE_EXECUTION_CAPABILITY,
  XcodeExecutionCancelRequest,
  XcodeExecutionRequest,
} from "./xcode-execution";

import { createProcessIsolatedXcodeExecutionExtension } from "./xcode-extension-process";
import type { XcodeExtensionEnrollment } from "./xcode-extension-enrollment";
import { enrollProductionXcodeHost } from "./xcode-host-enrollment";
import { createEnrolledWorkspaceSnapshot } from "./xcode-workspace-snapshot";

const conformanceRoot = `${import.meta.dir}/../conformance/xcode-execution/v1`;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(async (dir) => {
      await makeWritable(dir);
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

describe("process-isolated Xcode extension", () => {
  test("enrolls the child identity and returns signed structured responses over typed IPC", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "intx-xcode-process-"));
    temporaryDirectories.push(root);
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(path.join(workspaceRoot, "App.xcworkspace"), {
      recursive: true,
    });
    const extensionKey = await generateKeyPair();
    const privateKeyPath = path.join(root, "extension.private");
    await writeFile(privateKeyPath, extensionKey.privateKey, { mode: 0o600 });
    const trusted: unknown = await Bun.file(
      `${conformanceRoot}/trusted-key.json`,
    ).json();
    if (
      trusted === null ||
      typeof trusted !== "object" ||
      !("keyId" in trusted) ||
      !("publicKeyHex" in trusted)
    ) {
      throw new Error("trusted key fixture is invalid");
    }
    const keyId: unknown = trusted.keyId;
    const publicKeyHex: unknown = trusted.publicKeyHex;
    if (typeof keyId !== "string" || typeof publicKeyHex !== "string") {
      throw new Error("trusted key fixture is invalid");
    }
    const trustedKey = { keyId, publicKeyHex };
    const enrollment: XcodeExtensionEnrollment = {
      kind: "xcode.execution-extension-enrollment",
      version: 1,
      executionMode: "disabled",
      host: {
        hostId: "host_process_test",
        policy: "apple_simulator_only_v1",
      },
      extension: {
        keyId: "extension_process_test",
        publicKeyHex: hexEncode(extensionKey.publicKey),
        privateKeyPath,
      },
      storageDir: path.join(root, "state"),
      tenants: [
        {
          tenantId: "tenant_acme",
          requestKeys: [trustedKey],
          approvalKeys: [trustedKey],
          cancellationKeys: [trustedKey],
          workspaces: [
            {
              workspaceId: "workspace_01",
              rootId: "root_checked_out_source",
              rootPath: workspaceRoot,
              manifestPath: path.join(
                workspaceRoot,
                ".interchange-xcode-snapshot.json",
              ),
              snapshotDigest:
                "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              repositoryId: "repo_app",
              revision: "1111111111111111111111111111111111111111",
              treeDigest:
                "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              readOnly: true,
              allowedPlatforms: ["ios"],
              allowedSimulatorIds: ["simulator_fixture_01"],
            },
          ],
        },
      ],
    };
    const enrollmentPath = path.join(root, "enrollment.json");
    await writeFile(enrollmentPath, JSON.stringify(enrollment), {
      mode: 0o600,
    });
    const host = await createProcessIsolatedXcodeExecutionExtension({
      enrollmentPath,
    });
    try {
      expect(host.descriptor).toBe(AGENT_FLIGHT_XCODE_EXTENSION_DESCRIPTOR);
      const composedCapabilities = createRuntimeCapabilities(
        {},
        host.capabilities,
      );
      expect(composedCapabilities.resolve(XCODE_EXECUTION_CAPABILITY)).toBe(
        host.extension,
      );

      const request = XcodeExecutionRequest.assert(
        await Bun.file(
          `${conformanceRoot}/valid/request-xcodebuild.json`,
        ).json(),
      );
      const result = await host.extension.execute(request);
      expect(result.authentication.keyId).toBe("extension_process_test");
      expect(result.result.outcome).toEqual({
        status: "rejected",
        exitCode: null,
        errorCode: "approval_invalid",
      });
      expect("stdout" in result.result).toBe(false);
      expect("stderr" in result.result).toBe(false);

      const cancellation = XcodeExecutionCancelRequest.assert(
        await Bun.file(`${conformanceRoot}/valid/cancel-request.json`).json(),
      );
      const acknowledgement = await host.extension.cancel(cancellation);
      expect(acknowledgement.authentication.keyId).toBe(
        "extension_process_test",
      );
      expect(acknowledgement.status).toBe("rejected");
    } finally {
      await host.close();
    }
  });

  test("starts simulator-only production wiring only after durable host enrollment", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "intx-xcode-enabled-"));
    temporaryDirectories.push(root);
    const source = path.join(root, "source");
    await mkdir(path.join(source, "App.xcworkspace"), { recursive: true });
    await writeFile(
      path.join(source, "App.xcworkspace", "contents.xcworkspacedata"),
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
      workspaceId: "workspace_01",
      rootId: "root_checked_out_source",
      repositoryId: "repo_app",
      allowedPlatforms: ["ios"],
      allowedSimulatorIds: ["simulator_fixture_01"],
    });
    const extensionKey = await generateKeyPair();
    const privateKeyPath = path.join(root, "extension.private");
    await writeFile(privateKeyPath, extensionKey.privateKey, { mode: 0o600 });
    const enrollment: XcodeExtensionEnrollment = {
      kind: "xcode.execution-extension-enrollment",
      version: 1,
      executionMode: "simulator_only",
      host: {
        hostId: "mac_process_test",
        policy: "apple_simulator_only_v1",
      },
      extension: {
        keyId: "extension_enabled_test",
        publicKeyHex: hexEncode(extensionKey.publicKey),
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
    await enrollProductionXcodeHost(enrollment);
    const enrollmentPath = path.join(root, "enabled-enrollment.json");
    await writeFile(enrollmentPath, JSON.stringify(enrollment), {
      mode: 0o600,
    });

    const host = await createProcessIsolatedXcodeExecutionExtension({
      enrollmentPath,
    });
    try {
      const request = XcodeExecutionRequest.assert(
        await Bun.file(
          `${conformanceRoot}/valid/request-xcodebuild.json`,
        ).json(),
      );
      const result = await host.extension.execute(request);
      expect(result.result.outcome).toEqual({
        status: "rejected",
        exitCode: null,
        errorCode: "approval_invalid",
      });
    } finally {
      await host.close();
    }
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
