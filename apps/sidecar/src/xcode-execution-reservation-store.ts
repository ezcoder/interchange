import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { type } from "arktype";

import {
  XcodeExecutionRequest,
  XcodeExecutionResult,
  type XcodeExecutionCancelRequest,
} from "@intx/types/xcode-execution";

const StoredReservation = type({
  "+": "reject",
  requestDigest: "string",
  request: XcodeExecutionRequest,
  "terminal?": XcodeExecutionResult,
});
const ReservationState = type({
  "+": "reject",
  version: "1",
  nonces: "string[]",
  cancellations: "string[]",
  reservations: StoredReservation.array(),
});
type ReservationState = typeof ReservationState.infer;
type StoredReservation = typeof StoredReservation.infer;

export type ReservationDecision =
  | { readonly kind: "none" }
  | { readonly kind: "accepted" }
  | { readonly kind: "stored"; readonly terminal: XcodeExecutionResult }
  | { readonly kind: "idempotency_conflict" }
  | { readonly kind: "replay_rejected" };

export function createXcodeExecutionReservationStore(storageDir: string) {
  const statePath = path.join(storageDir, "reservations.json");
  let state: ReservationState = {
    version: 1,
    nonces: [],
    cancellations: [],
    reservations: [],
  };
  let loaded = false;
  let serial: Promise<void> = Promise.resolve();

  async function load(): Promise<void> {
    if (loaded) return;
    try {
      const raw: unknown = JSON.parse(await readFile(statePath, "utf8"));
      state = ReservationState.assert(raw);
    } catch (cause) {
      if (
        !(cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      ) {
        throw cause;
      }
    }
    loaded = true;
  }

  async function persist(): Promise<void> {
    await mkdir(storageDir, { recursive: true });
    const temporary = `${statePath}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state)}\n`, {
      mode: 0o600,
    });
    await rename(temporary, statePath);
  }

  function locked<T>(operation: () => Promise<T>): Promise<T> {
    const result = serial.then(operation, operation);
    serial = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  return {
    lookup(request: XcodeExecutionRequest): Promise<ReservationDecision> {
      return locked(async () => {
        await load();
        const reservation = state.reservations.find(
          (entry) =>
            entry.request.binding.tenantId === request.binding.tenantId &&
            entry.request.delivery.idempotencyKey ===
              request.delivery.idempotencyKey,
        );
        if (reservation === undefined) return { kind: "none" };
        if (reservation.requestDigest !== request.requestDigest) {
          return { kind: "idempotency_conflict" };
        }
        if (reservation.terminal !== undefined) {
          return { kind: "stored", terminal: reservation.terminal };
        }
        return { kind: "replay_rejected" };
      });
    },

    reserve(request: XcodeExecutionRequest): Promise<ReservationDecision> {
      return locked(async () => {
        await load();
        const reservation = state.reservations.find(
          (entry) =>
            entry.request.binding.tenantId === request.binding.tenantId &&
            entry.request.delivery.idempotencyKey ===
              request.delivery.idempotencyKey,
        );
        if (reservation !== undefined) {
          if (reservation.requestDigest !== request.requestDigest) {
            return { kind: "idempotency_conflict" };
          }
          if (reservation.terminal !== undefined) {
            return { kind: "stored", terminal: reservation.terminal };
          }
          return { kind: "replay_rejected" };
        }

        const nonce = requestNonceKey(request);
        if (state.nonces.includes(nonce)) return { kind: "replay_rejected" };
        state = {
          ...state,
          nonces: [...state.nonces, nonce],
          reservations: [
            ...state.reservations,
            {
              requestDigest: request.requestDigest,
              request,
            },
          ],
        };
        await persist();
        return { kind: "accepted" };
      });
    },

    storeTerminal(
      request: XcodeExecutionRequest,
      terminal: XcodeExecutionResult,
    ): Promise<void> {
      return locked(async () => {
        await load();
        let found = false;
        const reservations: StoredReservation[] = state.reservations.map(
          (entry) => {
            if (
              entry.request.binding.tenantId !== request.binding.tenantId ||
              entry.request.delivery.idempotencyKey !==
                request.delivery.idempotencyKey
            ) {
              return entry;
            }
            if (entry.requestDigest !== request.requestDigest) {
              throw new Error(
                "cannot store terminal result against a conflicting reservation",
              );
            }
            found = true;
            return { ...entry, terminal };
          },
        );
        if (!found) {
          throw new Error("cannot store terminal result without a reservation");
        }
        state = { ...state, reservations };
        await persist();
      });
    },

    findByRequestId(requestId: string): Promise<StoredReservation | null> {
      return locked(async () => {
        await load();
        return (
          state.reservations.find(
            (entry) => entry.request.requestId === requestId,
          ) ?? null
        );
      });
    },

    consumeCancellation(
      request: XcodeExecutionCancelRequest,
    ): Promise<boolean> {
      return locked(async () => {
        await load();
        const key = `${request.authentication.keyId}\u0000${request.nonce}\u0000${String(request.sequence)}`;
        if (state.cancellations.includes(key)) return false;
        state = {
          ...state,
          cancellations: [...state.cancellations, key],
        };
        await persist();
        return true;
      });
    },
  };
}

function requestNonceKey(request: XcodeExecutionRequest): string {
  return `${request.authentication.keyId}\u0000${request.delivery.nonce}\u0000${String(request.delivery.sequence)}`;
}
