import { describe, expect, test } from "bun:test";

import { hexDecode } from "@intx/types";
import {
  XcodeExecutionCancelAcknowledgement,
  XcodeExecutionCancelRequest,
  XcodeExecutionRequest,
  XcodeExecutionResult,
} from "@intx/types/xcode-execution";

import {
  canonicalizeXcodeExecutionPayload,
  digestXcodeExecutionPayload,
  verifyXcodeExecutionCancelAcknowledgementAuthentication,
  verifyXcodeExecutionCancelRequestAuthentication,
  verifyXcodeExecutionRequestAuthentication,
  verifyXcodeExecutionResultAuthentication,
} from "./xcode-execution-auth";

const fixtureRoot = `${import.meta.dir}/../../types/conformance/xcode-execution/v1`;

async function readFixtures() {
  const result = XcodeExecutionResult.assert(
    await Bun.file(`${fixtureRoot}/valid/result-succeeded.json`).json(),
  );
  const trusted: unknown = await Bun.file(
    `${fixtureRoot}/trusted-key.json`,
  ).json();
  if (
    trusted === null ||
    typeof trusted !== "object" ||
    !("keyId" in trusted) ||
    typeof trusted.keyId !== "string" ||
    !("publicKeyHex" in trusted) ||
    typeof trusted.publicKeyHex !== "string" ||
    !/^[0-9a-f]{64}$/.test(trusted.publicKeyHex)
  ) {
    throw new Error("trusted-key fixture is invalid");
  }
  return {
    result,
    trustedKey: {
      keyId: trusted.keyId,
      publicKey: hexDecode(trusted.publicKeyHex),
    },
  };
}

describe("Xcode execution authentication", () => {
  test("canonicalizes object keys while preserving array order", () => {
    const encoded = canonicalizeXcodeExecutionPayload({
      z: [2, 1],
      a: { d: true, c: "value" },
    });
    expect(new TextDecoder().decode(encoded)).toBe(
      '{"a":{"c":"value","d":true},"z":[2,1]}',
    );
  });

  test("computes stable contract-form digests", () => {
    expect(digestXcodeExecutionPayload({ b: 2, a: 1 })).toBe(
      "sha256:43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777",
    );
  });

  test("verifies the signed terminal-result conformance fixture", async () => {
    const { result, trustedKey } = await readFixtures();
    expect(verifyXcodeExecutionResultAuthentication(result, trustedKey)).toBe(
      true,
    );
  });

  test("verifies signed request, approval, and cancellation fixtures", async () => {
    const { trustedKey } = await readFixtures();
    const request = XcodeExecutionRequest.assert(
      await Bun.file(`${fixtureRoot}/valid/request-xcodebuild.json`).json(),
    );
    const cancellation = XcodeExecutionCancelRequest.assert(
      await Bun.file(`${fixtureRoot}/valid/cancel-request.json`).json(),
    );
    const acknowledgement = XcodeExecutionCancelAcknowledgement.assert(
      await Bun.file(`${fixtureRoot}/valid/cancel-acknowledgement.json`).json(),
    );

    expect(
      verifyXcodeExecutionRequestAuthentication(
        request,
        trustedKey,
        trustedKey,
      ),
    ).toBe(true);
    expect(
      verifyXcodeExecutionCancelRequestAuthentication(cancellation, trustedKey),
    ).toBe(true);
    expect(
      verifyXcodeExecutionCancelAcknowledgementAuthentication(
        acknowledgement,
        trustedKey,
      ),
    ).toBe(true);
  });

  test("rejects terminal-body tampering and the wrong enrolled key id", async () => {
    const { result, trustedKey } = await readFixtures();
    const tampered = XcodeExecutionResult.assert({
      ...result,
      result: {
        ...result.result,
        outcome: { status: "failed", exitCode: 1, errorCode: "tool_failed" },
      },
    });

    expect(verifyXcodeExecutionResultAuthentication(tampered, trustedKey)).toBe(
      false,
    );
    expect(
      verifyXcodeExecutionResultAuthentication(result, {
        ...trustedKey,
        keyId: "key_other",
      }),
    ).toBe(false);
  });
});
