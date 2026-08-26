import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { digestXcodeExecutionPayload } from "@intx/crypto-node";
import {
  XCODE_EXECUTION_CONTRACT_VERSION,
  type ArtifactManifest,
  type XcodeArtifact,
  type XcodeArtifactKind,
  type XcodeExecutionRequest,
} from "@intx/types/xcode-execution";

export type XcodeArtifactCandidate = {
  readonly artifactId: string;
  readonly kind: XcodeArtifactKind;
  readonly mediaType: XcodeArtifact["mediaType"];
  readonly bytes: Uint8Array;
};

export type CollectedXcodeArtifacts = {
  readonly manifest: ArtifactManifest;
  readonly limitsExceeded: boolean;
};

export function createXcodeArtifactStore(rootDir: string) {
  const objectsDir = path.join(rootDir, "objects");

  return {
    async collect(
      request: XcodeExecutionRequest,
      candidates: readonly XcodeArtifactCandidate[],
    ): Promise<CollectedXcodeArtifacts> {
      await mkdir(objectsDir, { recursive: true });
      const policy = request.limits.artifacts;
      const accepted: XcodeArtifact[] = [];
      const seenIds = new Set<string>();
      let totalByteCount = 0;
      let omittedCount = 0;

      const ordered = [...candidates].sort((left, right) =>
        left.artifactId < right.artifactId
          ? -1
          : left.artifactId > right.artifactId
            ? 1
            : 0,
      );
      for (const candidate of ordered) {
        const duplicate = seenIds.has(candidate.artifactId);
        seenIds.add(candidate.artifactId);
        const bytes = candidate.bytes.byteLength;
        const exceeds =
          duplicate ||
          !policy.allowedKinds.includes(candidate.kind) ||
          accepted.length >= policy.maxCount ||
          bytes > policy.maxArtifactBytes ||
          totalByteCount + bytes > policy.maxTotalBytes;
        if (exceeds) {
          omittedCount += 1;
          continue;
        }

        const shaHex = createHash("sha256")
          .update(candidate.bytes)
          .digest("hex");
        const objectPath = path.join(objectsDir, shaHex);
        await writeObjectAtomically(objectPath, candidate.bytes);
        const ref = `artifact:${shaHex}.${candidate.artifactId}`;
        accepted.push({
          artifactId: candidate.artifactId,
          kind: candidate.kind,
          ref,
          mediaType: candidate.mediaType,
          sha256: `sha256:${shaHex}`,
          byteCount: bytes,
        });
        totalByteCount += bytes;
      }

      const body = {
        kind: "xcode.artifact-manifest" as const,
        contractVersion: XCODE_EXECUTION_CONTRACT_VERSION,
        requestId: request.requestId,
        correlationId: request.delivery.correlationId,
        stageId: request.binding.stage.id,
        collectionState:
          omittedCount === 0 ? ("complete" as const) : ("partial" as const),
        totalByteCount,
        omittedCount,
        artifacts: accepted,
      };
      const manifest: ArtifactManifest = {
        ...body,
        manifestDigest: digestXcodeExecutionPayload(body),
      };
      return { manifest, limitsExceeded: omittedCount > 0 };
    },

    async empty(request: XcodeExecutionRequest): Promise<ArtifactManifest> {
      return (await this.collect(request, [])).manifest;
    },

    async resolve(ref: string): Promise<string> {
      const match =
        /^artifact:([0-9a-f]{64})\.[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.exec(
          ref,
        );
      if (match === null) {
        throw new Error("artifact reference is not owned by this Xcode store");
      }
      const digest = match[1];
      if (digest === undefined) {
        throw new Error("artifact reference digest is missing");
      }
      const objectPath = path.join(objectsDir, digest);
      const objectStat = await stat(objectPath);
      if (!objectStat.isFile()) {
        throw new Error("artifact reference does not resolve to a file");
      }
      const actualDigest = createHash("sha256")
        .update(await readFile(objectPath))
        .digest("hex");
      if (actualDigest !== digest) {
        throw new Error("artifact reference content digest does not match");
      }
      return objectPath;
    },
  };
}

async function writeObjectAtomically(
  objectPath: string,
  bytes: Uint8Array,
): Promise<void> {
  try {
    if (await existingObjectMatches(objectPath, bytes)) return;
    throw new Error("artifact digest path exists with unexpected content");
  } catch (cause) {
    if (
      !(cause instanceof Error && "code" in cause && cause.code === "ENOENT")
    ) {
      throw cause;
    }
  }
  const temporary = `${objectPath}.tmp-${randomBytes(8).toString("hex")}`;
  await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
  try {
    await rename(temporary, objectPath);
  } catch (cause) {
    try {
      if (await existingObjectMatches(objectPath, bytes)) {
        await rm(temporary, { force: true });
        return;
      }
    } catch {
      // Preserve the original rename failure below.
    }
    throw cause;
  }
}

async function existingObjectMatches(
  objectPath: string,
  expected: Uint8Array,
): Promise<boolean> {
  const existing = await stat(objectPath);
  if (!existing.isFile() || existing.size !== expected.byteLength) return false;
  const [actualDigest, expectedDigest] = await Promise.all([
    readFile(objectPath).then((bytes) =>
      createHash("sha256").update(bytes).digest("hex"),
    ),
    Promise.resolve(createHash("sha256").update(expected).digest("hex")),
  ]);
  return actualDigest === expectedDigest;
}
