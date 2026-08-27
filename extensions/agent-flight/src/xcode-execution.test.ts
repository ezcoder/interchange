import { describe, expect, test } from "bun:test";
import { type } from "arktype";

import {
  ArtifactManifest,
  getXcodeExecutionResultConformanceIssues,
  StageApproval,
  XcodeExecutionRequest,
  XcodeExecutionResult,
} from "./xcode-execution";

const A = `sha256:${"a".repeat(64)}`;
const B = `sha256:${"b".repeat(64)}`;
const SIGNATURE = "c".repeat(128);

function createBinding() {
  return {
    tenantId: "tenant_acme",
    deploymentId: "deployment_release",
    plan: { id: "plan_release", revision: 3, digest: A },
    source: {
      repositoryId: "repo_app",
      revision: "1".repeat(40),
      treeDigest: A,
      cleanTreeRequired: true,
    },
    workspace: {
      id: "workspace_01",
      rootId: "root_checked_out_source",
      snapshotDigest: A,
      readOnlySource: true,
    },
    stage: { id: "stage_test", sequence: 2, digest: A },
  };
}

function createAuthentication(payloadDigest = A) {
  return {
    algorithm: "ed25519",
    keyId: "key_extension_01",
    payloadDigest,
    signature: SIGNATURE,
  };
}

function createApproval() {
  return {
    kind: "xcode.stage-approval",
    contractVersion: "1.0",
    approvalId: "approval_01",
    status: "approved",
    scope: "single_stage",
    approvedByPrincipalId: "principal_operator",
    approvedAt: "2026-08-26T16:00:00Z",
    expiresAt: "2026-08-26T17:00:00Z",
    approvedIntentDigest: A,
    binding: createBinding(),
    authentication: createAuthentication(),
  };
}

function createRequest() {
  return {
    kind: "xcode.execution-request",
    contractVersion: "1.0",
    requestId: "request_01",
    requestDigest: A,
    intentDigest: A,
    operationDigest: A,
    binding: createBinding(),
    delivery: {
      correlationId: "correlation_01",
      idempotencyKey: "idempotency_01",
      nonce: "d".repeat(32),
      sequence: 7,
      attempt: 1,
      issuedAt: "2026-08-26T16:01:00Z",
      expiresAt: "2026-08-26T16:30:00Z",
      cancellationId: "cancel_01",
    },
    operation: {
      tool: "xcodebuild",
      action: "test",
      container: { kind: "workspace", relativePath: "App.xcworkspace" },
      scheme: "App",
      configuration: "Debug",
      destination: {
        kind: "simulator",
        platform: "ios",
        simulatorId: "simulator_fixture_01",
      },
      packageResolution: "offline_pinned",
      codeSigning: "disabled",
    },
    limits: {
      timeoutMs: 300_000,
      cancellationGraceMs: 5_000,
      artifacts: {
        maxCount: 4,
        maxArtifactBytes: 2_000_000,
        maxTotalBytes: 4_000_000,
        allowedKinds: ["xcresult", "screenshot"],
      },
    },
    approval: createApproval(),
    authentication: createAuthentication(),
  };
}

function createManifest() {
  return {
    kind: "xcode.artifact-manifest",
    contractVersion: "1.0",
    requestId: "request_01",
    correlationId: "correlation_01",
    stageId: "stage_test",
    manifestDigest: B,
    collectionState: "complete",
    totalByteCount: 128,
    omittedCount: 0,
    artifacts: [
      {
        artifactId: "artifact_xcresult",
        kind: "xcresult",
        ref: "artifact:xcresult_01",
        mediaType: "application/vnd.apple.xcresult",
        sha256: B,
        byteCount: 128,
      },
    ],
  };
}

function createResult() {
  return {
    kind: "xcode.execution-result",
    contractVersion: "1.0",
    terminalDigest: B,
    result: {
      terminal: true,
      requestId: "request_01",
      requestDigest: A,
      correlationId: "correlation_01",
      idempotencyKey: "idempotency_01",
      nonce: "d".repeat(32),
      sequence: 7,
      cancellationId: "cancel_01",
      binding: createBinding(),
      operationDigest: A,
      startedAt: "2026-08-26T16:02:00Z",
      completedAt: "2026-08-26T16:03:00Z",
      outcome: { status: "succeeded", exitCode: 0 },
      artifacts: createManifest(),
    },
    authentication: createAuthentication(B),
  };
}

function expectValid(schema: (value: unknown) => unknown, value: unknown) {
  expect(schema(value) instanceof type.errors).toBe(false);
}

function expectInvalid(schema: (value: unknown) => unknown, value: unknown) {
  expect(schema(value) instanceof type.errors).toBe(true);
}

describe("XcodeExecutionRequest", () => {
  test("accepts a closed approved xcodebuild request", () => {
    expectValid(XcodeExecutionRequest, createRequest());
  });

  test("accepts only named simctl operations without argv", () => {
    const request = createRequest();
    const operation = {
      tool: "xcrun",
      subtool: "simctl",
      action: "screenshot",
      simulatorId: "simulator_fixture_01",
      outputArtifactId: "artifact_screenshot",
      format: "png",
    };
    expectValid(XcodeExecutionRequest, { ...request, operation });

    expectInvalid(XcodeExecutionRequest, {
      ...request,
      operation: { ...operation, argv: ["erase", "all"] },
    });
  });

  test("rejects shell, executable, arbitrary xcrun, and environment surfaces", () => {
    for (const operation of [
      { tool: "shell", command: "xcodebuild test" },
      { tool: "/usr/bin/xcodebuild", arguments: ["test"] },
      { tool: "xcrun", subtool: "altool", action: "upload-app" },
      { ...createRequest().operation, environment: { TOKEN: "secret" } },
    ]) {
      expectInvalid(XcodeExecutionRequest, {
        ...createRequest(),
        operation,
      });
    }
  });

  test("rejects approval drift from plan, source, workspace, or stage", () => {
    const request = createRequest();
    request.approval.binding.source.revision = "2".repeat(40);
    expectInvalid(XcodeExecutionRequest, request);
  });

  test("rejects an approval for a different intent", () => {
    const request = createRequest();
    request.approval.approvedIntentDigest = B;
    expectInvalid(XcodeExecutionRequest, request);
  });

  test("rejects a request after approval expiry", () => {
    const request = createRequest();
    request.delivery.expiresAt = "2026-08-26T17:30:00Z";
    expectInvalid(XcodeExecutionRequest, request);
  });

  test("rejects protocol cap escalation", () => {
    const request = createRequest();
    request.limits.timeoutMs = 1_800_001;
    expectInvalid(XcodeExecutionRequest, request);
  });

  test("rejects relative path traversal", () => {
    const request = createRequest();
    request.operation.container.relativePath = "../App.xcworkspace";
    expectInvalid(XcodeExecutionRequest, request);
  });
});

describe("StageApproval", () => {
  test("rejects non-terminal approval states and invalid validity windows", () => {
    expectInvalid(StageApproval, { ...createApproval(), status: "pending" });
    expectInvalid(StageApproval, {
      ...createApproval(),
      expiresAt: "2026-08-26T15:00:00Z",
    });
  });
});

describe("ArtifactManifest", () => {
  test("accepts bounded digest-addressed artifacts", () => {
    expectValid(ArtifactManifest, createManifest());
  });

  test("rejects an incorrect byte total", () => {
    expectInvalid(ArtifactManifest, {
      ...createManifest(),
      totalByteCount: 127,
    });
  });

  test("rejects duplicate artifact references", () => {
    const manifest = createManifest();
    const first = manifest.artifacts[0];
    if (first === undefined) throw new Error("fixture artifact is missing");
    manifest.artifacts.push({
      ...first,
      artifactId: "artifact_second",
    });
    manifest.totalByteCount = 256;
    expectInvalid(ArtifactManifest, manifest);
  });

  test("rejects paths and URLs in place of opaque artifact refs", () => {
    for (const ref of ["/tmp/result.xcresult", "https://example.test/result"])
      expectInvalid(ArtifactManifest, {
        ...createManifest(),
        artifacts: [{ ...createManifest().artifacts[0], ref }],
      });
  });
});

describe("XcodeExecutionResult", () => {
  test("accepts an authenticated structured terminal result", () => {
    expectValid(XcodeExecutionResult, createResult());
  });

  test("rejects unsigned and progress-only results", () => {
    const { authentication: _authentication, ...unsigned } = createResult();
    expectInvalid(XcodeExecutionResult, unsigned);
    expectInvalid(XcodeExecutionResult, {
      ...createResult(),
      result: { terminal: false, progress: 0.5 },
    });
  });

  test("rejects an authentication digest that does not cover terminalDigest", () => {
    const result = createResult();
    result.authentication.payloadDigest = A;
    expectInvalid(XcodeExecutionResult, result);
  });

  test("rejects raw logs and free-form error output", () => {
    const result = createResult();
    expectInvalid(XcodeExecutionResult, {
      ...result,
      result: { ...result.result, stdout: "raw build output" },
    });
  });

  test("detects cross-message correlation and cap violations", () => {
    const request = XcodeExecutionRequest.assert(createRequest());
    const result = XcodeExecutionResult.assert(createResult());
    expect(getXcodeExecutionResultConformanceIssues(request, result)).toEqual(
      [],
    );

    const mismatched = XcodeExecutionResult.assert({
      ...createResult(),
      result: {
        ...createResult().result,
        correlationId: "correlation_other",
        idempotencyKey: "idempotency_other",
        nonce: "e".repeat(32),
        artifacts: {
          ...createManifest(),
          correlationId: "correlation_other",
          totalByteCount: 3_000_000,
          artifacts: [
            {
              ...createManifest().artifacts[0],
              byteCount: 3_000_000,
            },
          ],
        },
      },
    });
    expect(
      getXcodeExecutionResultConformanceIssues(request, mismatched),
    ).toEqual([
      "correlationId_mismatch",
      "idempotencyKey_mismatch",
      "nonce_mismatch",
      "artifact_bytes_exceeded",
    ]);
  });
});
