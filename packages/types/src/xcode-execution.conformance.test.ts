import { describe, expect, test } from "bun:test";
import { type, type Type } from "arktype";

import {
  ArtifactManifest,
  StageApproval,
  XcodeExecutionCancelAcknowledgement,
  XcodeExecutionCancelRequest,
  XcodeExecutionRequest,
  XcodeExecutionResult,
} from "./xcode-execution";

const FixtureSchemaName = type.enumerated(
  "ArtifactManifest",
  "StageApproval",
  "XcodeExecutionCancelAcknowledgement",
  "XcodeExecutionCancelRequest",
  "XcodeExecutionRequest",
  "XcodeExecutionResult",
);

const FixtureManifest = type({
  contractVersion: "'1.0'",
  fixtures: type({
    path: "string",
    schema: FixtureSchemaName,
    valid: "boolean",
    "+": "reject",
  }).array(),
  "+": "reject",
});

const schemas: Record<typeof FixtureSchemaName.infer, Type> = {
  ArtifactManifest,
  StageApproval,
  XcodeExecutionCancelAcknowledgement,
  XcodeExecutionCancelRequest,
  XcodeExecutionRequest,
  XcodeExecutionResult,
};

const fixtureRoot = `${import.meta.dir}/../conformance/xcode-execution/v1`;

describe("Xcode execution v1 conformance fixtures", () => {
  test("all fixture vectors have their declared validity", async () => {
    const manifest = FixtureManifest.assert(
      await Bun.file(`${fixtureRoot}/manifest.json`).json(),
    );

    for (const fixture of manifest.fixtures) {
      const value: unknown = await Bun.file(
        `${fixtureRoot}/${fixture.path}`,
      ).json();
      const accepted = !(schemas[fixture.schema](value) instanceof type.errors);
      expect(accepted, fixture.path).toBe(fixture.valid);
    }
  });
});
