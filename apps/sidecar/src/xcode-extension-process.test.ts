import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { generateKeyPair } from "@intx/crypto-node";
import { hexEncode } from "@intx/types";
import {
  XcodeExecutionCancelRequest,
  XcodeExecutionRequest,
} from "@intx/types/xcode-execution";

import { createProcessIsolatedXcodeExecutionExtension } from "./xcode-extension-process";
import type { XcodeExtensionEnrollment } from "./xcode-extension-enrollment";

const conformanceRoot = `${import.meta.dir}/../../../packages/types/conformance/xcode-execution/v1`;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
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
});
