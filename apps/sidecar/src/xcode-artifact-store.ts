import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { digestXcodeExecutionPayload } from "@intx/crypto-node";
import { hexEncode } from "@intx/types";
import {
  XCODE_EXECUTION_CONTRACT_VERSION,
  type ArtifactManifest,
  type XcodeArtifact,
  type XcodeArtifactKind,
  type XcodeExecutionRequest,
} from "@intx/types/xcode-execution";
import { createHash } from "node:crypto";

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
      return objectPath;
    },
  };
}

async function writeObjectAtomically(
  objectPath: string,
  bytes: Uint8Array,
): Promise<void> {
  try {
    const existing = await stat(objectPath);
    if (existing.isFile() && existing.size === bytes.byteLength) return;
    throw new Error("artifact digest path exists with an unexpected shape");
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code !== "ENOENT") {
      throw cause;
    }
  }
  const suffix = hexEncode(crypto.getRandomValues(new Uint8Array(8)));
  const temporary = `${objectPath}.tmp-${suffix}`;
  await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
  try {
    await rename(temporary, objectPath);
  } catch (cause) {
    try {
      const existing = await stat(objectPath);
      if (existing.isFile() && existing.size === bytes.byteLength) return;
    } catch {
      // Preserve the original rename failure below.
    }
    throw cause;
  }
}
