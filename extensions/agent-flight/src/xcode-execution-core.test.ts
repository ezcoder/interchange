import { afterEach, describe, expect, test } from "bun:test";
import { sign as nodeSign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { generateKeyPair, importPrivateKeyBytes } from "@intx/crypto-node";
import {
  digestXcodeExecutionPayload,
  verifyXcodeExecutionCancelAcknowledgementAuthentication,
  verifyXcodeExecutionResultAuthentication,
  xcodeExecutionCancelRequestAuthenticationPayload,
  xcodeExecutionRequestAuthenticationPayload,
} from "./xcode-execution-auth";
import { hexEncode } from "@intx/types";
import {
  getXcodeExecutionResultConformanceIssues,
  XcodeExecutionCancelRequest,
  XcodeExecutionRequest,
  type XcodeExecutionLimits,
  type XcodeExecutionOperation,
} from "./xcode-execution";

import {
  createXcodeExecutionCore,
  type XcodeCommandExecutor,
  xcodeExecutionIntentPayload,
} from "./xcode-execution-core";
import type { XcodeExtensionEnrollment } from "./xcode-extension-enrollment";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), "intx-xcode-core-"));
  temporaryDirectories.push(root);
  const workspaceRoot = path.join(root, "workspace");
  const storageDir = path.join(root, "extension-state");
  await mkdir(path.join(workspaceRoot, "App.xcworkspace"), {
    recursive: true,
  });
  const extensionKey = await generateKeyPair();
  const requestKey = await generateKeyPair();
  const approvalKey = await generateKeyPair();
  const cancellationKey = await generateKeyPair();
  const privateKeyPath = path.join(root, "extension.private");
  await writeFile(privateKeyPath, extensionKey.privateKey, { mode: 0o600 });
  const enrollment: XcodeExtensionEnrollment = {
    kind: "xcode.execution-extension-enrollment",
    version: 1,
    executionMode: "disabled",
    host: {
      hostId: "host_core_test",
      policy: "apple_simulator_only_v1",
    },
    extension: {
      keyId: "extension_test",
      publicKeyHex: hexEncode(extensionKey.publicKey),
      privateKeyPath,
    },
    storageDir,
    tenants: [
      {
        tenantId: "tenant_acme",
        requestKeys: [
          {
            keyId: "request_test",
            publicKeyHex: hexEncode(requestKey.publicKey),
          },
        ],
        approvalKeys: [
          {
            keyId: "approval_test",
            publicKeyHex: hexEncode(approvalKey.publicKey),
          },
        ],
        cancellationKeys: [
          {
            keyId: "cancellation_test",
            publicKeyHex: hexEncode(cancellationKey.publicKey),
          },
        ],
        workspaces: [
          {
            workspaceId: "workspace_01",
            rootId: "root_ripcat_snapshot",
            rootPath: workspaceRoot,
            manifestPath: path.join(
              workspaceRoot,
              ".interchange-xcode-snapshot.json",
            ),
            snapshotDigest: digest("a"),
            repositoryId: "repo_ripcat",
            revision: "1".repeat(40),
            treeDigest: digest("b"),
            readOnly: true,
            allowedPlatforms: ["ios"],
            allowedSimulatorIds: ["simulator_01"],
          },
        ],
      },
    ],
  };
  return {
    enrollment,
    extensionKey,
    requestKey,
    approvalKey,
    cancellationKey,
  };
}

type Setup = Awaited<ReturnType<typeof setup>>;

function defaultOperation(): XcodeExecutionOperation {
  return {
    tool: "xcodebuild",
    action: "test",
    container: { kind: "workspace", relativePath: "App.xcworkspace" },
    scheme: "RipCat",
    configuration: "Debug",
    destination: {
      kind: "simulator",
      platform: "ios",
      simulatorId: "simulator_01",
    },
    packageResolution: "offline_pinned",
    codeSigning: "disabled",
  };
}

function defaultLimits(): XcodeExecutionLimits {
  return {
    timeoutMs: 5_000,
    cancellationGraceMs: 25,
    artifacts: {
      maxCount: 4,
      maxArtifactBytes: 1024,
      maxTotalBytes: 2048,
      allowedKinds: ["xcresult", "screenshot"],
    },
  };
}

function createSignedRequest(
  keys: Setup,
  opts: {
    requestId?: string;
    idempotencyKey?: string;
    nonce?: string;
    sequence?: number;
    operation?: XcodeExecutionOperation;
    limits?: XcodeExecutionLimits;
  } = {},
) {
  const operation = opts.operation ?? defaultOperation();
  const limits = opts.limits ?? defaultLimits();
  const base = Date.now();
  const binding = {
    tenantId: "tenant_acme",
    deploymentId: "deployment_ripcat_verify",
    plan: { id: "plan_ripcat", revision: 1, digest: digest("c") },
    source: {
      repositoryId: "repo_ripcat",
      revision: "1".repeat(40),
      treeDigest: digest("b"),
      cleanTreeRequired: true as const,
    },
    workspace: {
      id: "workspace_01",
      rootId: "root_ripcat_snapshot",
      snapshotDigest: digest("a"),
      readOnlySource: true as const,
    },
    stage: { id: "stage_simulator_test", sequence: 1, digest: digest("d") },
  };
  const intentSeed = {
    kind: "xcode.execution-request" as const,
    contractVersion: "1.0" as const,
    requestId: opts.requestId ?? "request_01",
    requestDigest: digest("0"),
    intentDigest: digest("0"),
    operationDigest: digestXcodeExecutionPayload(operation),
    binding,
    delivery: {
      correlationId: "correlation_01",
      idempotencyKey: opts.idempotencyKey ?? "idempotency_01",
      nonce: opts.nonce ?? "1".repeat(32),
      sequence: opts.sequence ?? 1,
      attempt: 1,
      issuedAt: new Date(base - 1_000).toISOString(),
      expiresAt: new Date(base + 120_000).toISOString(),
      cancellationId: "cancellation_01",
    },
    operation,
    limits,
    approval: {
      kind: "xcode.stage-approval" as const,
      contractVersion: "1.0" as const,
      approvalId: "approval_01",
      status: "approved" as const,
      scope: "single_stage" as const,
      approvedByPrincipalId: "principal_operator",
      approvedAt: new Date(base - 60_000).toISOString(),
      expiresAt: new Date(base + 180_000).toISOString(),
      approvedIntentDigest: digest("0"),
      binding,
      authentication: emptyAuthentication("approval_test"),
    },
    authentication: emptyAuthentication("request_test"),
  };
  const intentDigest = digestXcodeExecutionPayload(
    xcodeExecutionIntentPayload(XcodeExecutionRequest.assert(intentSeed)),
  );
  const approvalBody = {
    ...intentSeed.approval,
    approvedIntentDigest: intentDigest,
  };
  const approvalPayload = {
    kind: approvalBody.kind,
    contractVersion: approvalBody.contractVersion,
    approvalId: approvalBody.approvalId,
    status: approvalBody.status,
    scope: approvalBody.scope,
    approvedByPrincipalId: approvalBody.approvedByPrincipalId,
    approvedAt: approvalBody.approvedAt,
    expiresAt: approvalBody.expiresAt,
    approvedIntentDigest: approvalBody.approvedIntentDigest,
    binding: approvalBody.binding,
  };
  const approval = {
    ...approvalBody,
    authentication: signPayload(
      approvalPayload,
      "approval_test",
      keys.approvalKey.privateKey,
    ),
  };
  const unsigned = XcodeExecutionRequest.assert({
    ...intentSeed,
    intentDigest,
    approval,
  });
  const requestPayload = xcodeExecutionRequestAuthenticationPayload(unsigned);
  const authentication = signPayload(
    requestPayload,
    "request_test",
    keys.requestKey.privateKey,
  );
  return XcodeExecutionRequest.assert({
    ...unsigned,
    requestDigest: authentication.payloadDigest,
    authentication,
  });
}

function createSignedCancellation(
  keys: Setup,
  request: ReturnType<typeof createSignedRequest>,
  sequence = 2,
) {
  const base = Date.now();
  const unsigned = XcodeExecutionCancelRequest.assert({
    kind: "xcode.execution-cancel-request",
    contractVersion: "1.0",
    cancelRequestId: `cancel_request_${String(sequence)}`,
    cancelDigest: digest("0"),
    requestId: request.requestId,
    requestDigest: request.requestDigest,
    correlationId: request.delivery.correlationId,
    cancellationId: request.delivery.cancellationId,
    nonce: String(sequence).repeat(32),
    sequence,
    issuedAt: new Date(base - 100).toISOString(),
    expiresAt: new Date(base + 30_000).toISOString(),
    authentication: emptyAuthentication("cancellation_test"),
  });
  const authentication = signPayload(
    xcodeExecutionCancelRequestAuthenticationPayload(unsigned),
    "cancellation_test",
    keys.cancellationKey.privateKey,
  );
  return XcodeExecutionCancelRequest.assert({
    ...unsigned,
    cancelDigest: authentication.payloadDigest,
    authentication,
  });
}

function emptyAuthentication(keyId: string) {
  return {
    algorithm: "ed25519" as const,
    keyId,
    payloadDigest: digest("0"),
    signature: "0".repeat(128),
  };
}

function signPayload(payload: unknown, keyId: string, seed: Uint8Array) {
  const payloadDigest = digestXcodeExecutionPayload(payload);
  const signature = nodeSign(
    null,
    new TextEncoder().encode(payloadDigest),
    importPrivateKeyBytes(seed),
  );
  return {
    algorithm: "ed25519" as const,
    keyId,
    payloadDigest,
    signature: hexEncode(signature),
  };
}

function digest(character: string): `sha256:${string}` {
  return `sha256:${character.repeat(64)}`;
}

describe("Xcode execution core", () => {
  test("authenticates, plans, rejects while execution is disabled, signs, and replays the durable terminal", async () => {
    const keys = await setup();
    let calls = 0;
    const executor: XcodeCommandExecutor = {
      async execute() {
        calls += 1;
        return { exitCode: 0, artifacts: [] };
      },
    };
    const request = createSignedRequest(keys);
    const core = await createXcodeExecutionCore({
      enrollment: keys.enrollment,
      executor,
    });
    const first = await core.execute(request);
    expect(first.result.outcome).toEqual({
      status: "rejected",
      exitCode: null,
      errorCode: "policy_rejected",
    });
    expect(calls).toBe(0);
    expect(
      verifyXcodeExecutionResultAuthentication(first, {
        keyId: keys.enrollment.extension.keyId,
        publicKey: keys.extensionKey.publicKey,
      }),
    ).toBe(true);
    expect(getXcodeExecutionResultConformanceIssues(request, first)).toEqual(
      [],
    );

    const restarted = await createXcodeExecutionCore({
      enrollment: keys.enrollment,
      executor,
      now: () => new Date(Date.parse(request.delivery.expiresAt) + 1_000),
    });
    expect(await restarted.execute(request)).toEqual(first);
    expect(calls).toBe(0);
  });

  test("collects digest-addressed artifacts within request caps", async () => {
    const keys = await setup();
    const request = createSignedRequest(keys);
    const executor: XcodeCommandExecutor = {
      async execute(plan) {
        expect(plan.executable).toBe("/usr/bin/xcodebuild");
        return {
          exitCode: 0,
          artifacts: [
            {
              artifactId: "z_screen",
              kind: "screenshot",
              mediaType: "image/png",
              bytes: new Uint8Array([4, 5]),
            },
            {
              artifactId: "a_result",
              kind: "xcresult",
              mediaType: "application/vnd.apple.xcresult",
              bytes: new Uint8Array([1, 2, 3]),
            },
          ],
        };
      },
    };
    const core = await createXcodeExecutionCore({
      enrollment: keys.enrollment,
      executor,
      allowExecutionForTests: true,
    });
    const result = await core.execute(request);
    expect(result.result.outcome).toEqual({ status: "succeeded", exitCode: 0 });
    expect(
      result.result.artifacts.artifacts.map((item) => item.artifactId),
    ).toEqual(["a_result", "z_screen"]);
    expect(result.result.artifacts.totalByteCount).toBe(5);
    expect(result.result.artifacts.artifacts[0]?.sha256).toBe(
      "sha256:039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
    );
    const { manifestDigest, ...manifestBody } = result.result.artifacts;
    expect(manifestDigest).toBe(digestXcodeExecutionPayload(manifestBody));
    expect(JSON.stringify(result.result.artifacts)).not.toContain(
      keys.enrollment.storageDir,
    );
    expect(getXcodeExecutionResultConformanceIssues(request, result)).toEqual(
      [],
    );
  });

  test("turns artifact omissions into a bounded artifact_limit_exceeded terminal", async () => {
    const keys = await setup();
    const request = createSignedRequest(keys, {
      limits: {
        ...defaultLimits(),
        artifacts: {
          maxCount: 1,
          maxArtifactBytes: 2,
          maxTotalBytes: 2,
          allowedKinds: ["screenshot"],
        },
      },
    });
    const core = await createXcodeExecutionCore({
      enrollment: keys.enrollment,
      allowExecutionForTests: true,
      executor: {
        async execute() {
          return {
            exitCode: 0,
            artifacts: [
              {
                artifactId: "too_large",
                kind: "screenshot",
                mediaType: "image/png",
                bytes: new Uint8Array([1, 2, 3]),
              },
            ],
          };
        },
      },
    });
    const result = await core.execute(request);
    expect(result.result.outcome).toEqual({
      status: "failed",
      exitCode: 1,
      errorCode: "artifact_limit_exceeded",
    });
    expect(result.result.artifacts.collectionState).toBe("partial");
    expect(result.result.artifacts.omittedCount).toBe(1);
    expect(result.result.artifacts.artifacts).toEqual([]);
  });

  test("rejects idempotency conflicts before a second executor call", async () => {
    const keys = await setup();
    let calls = 0;
    const core = await createXcodeExecutionCore({
      enrollment: keys.enrollment,
      allowExecutionForTests: true,
      executor: {
        async execute() {
          calls += 1;
          return { exitCode: 0, artifacts: [] };
        },
      },
    });
    await core.execute(createSignedRequest(keys));
    const conflict = await core.execute(
      createSignedRequest(keys, {
        requestId: "request_02",
        nonce: "2".repeat(32),
        sequence: 2,
      }),
    );
    expect(conflict.result.outcome).toEqual({
      status: "rejected",
      exitCode: null,
      errorCode: "idempotency_conflict",
    });
    expect(calls).toBe(1);
  });

  test("authenticates cancellation and always produces a signed cancelled terminal", async () => {
    const keys = await setup();
    let executionStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      executionStarted = resolve;
    });
    const core = await createXcodeExecutionCore({
      enrollment: keys.enrollment,
      allowExecutionForTests: true,
      executor: {
        execute(_plan, opts) {
          executionStarted?.();
          return new Promise((resolve) => {
            opts.signal.addEventListener("abort", () => {
              setTimeout(() => resolve({ exitCode: 1, artifacts: [] }), 5);
            });
          });
        },
      },
    });
    const request = createSignedRequest(keys);
    const terminalPromise = core.execute(request);
    await started;
    const acknowledgement = await core.cancel(
      createSignedCancellation(keys, request),
    );
    expect(acknowledgement.status).toBe("accepted");
    expect(
      verifyXcodeExecutionCancelAcknowledgementAuthentication(acknowledgement, {
        keyId: keys.enrollment.extension.keyId,
        publicKey: keys.extensionKey.publicKey,
      }),
    ).toBe(true);
    const terminal = await terminalPromise;
    expect(terminal.result.outcome).toEqual({
      status: "cancelled",
      exitCode: null,
      errorCode: "cancelled",
    });
    expect(getXcodeExecutionResultConformanceIssues(request, terminal)).toEqual(
      [],
    );
  });

  test("aborts at timeout and emits a signed timed_out terminal after grace", async () => {
    const keys = await setup();
    const request = createSignedRequest(keys, {
      limits: {
        ...defaultLimits(),
        timeoutMs: 1_000,
        cancellationGraceMs: 10,
      },
    });
    let observedAbort = false;
    const core = await createXcodeExecutionCore({
      enrollment: keys.enrollment,
      allowExecutionForTests: true,
      executor: {
        execute(_plan, opts) {
          opts.signal.addEventListener("abort", () => {
            observedAbort = true;
          });
          return new Promise(() => undefined);
        },
      },
    });
    const terminal = await core.execute(request);
    expect(observedAbort).toBe(true);
    expect(terminal.result.outcome).toEqual({
      status: "timed_out",
      exitCode: null,
      errorCode: "timeout",
    });
    expect(getXcodeExecutionResultConformanceIssues(request, terminal)).toEqual(
      [],
    );
  });
});
