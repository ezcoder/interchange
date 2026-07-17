import type { InferenceEvent } from "@intx/types/runtime";

type CoalescibleEvent = Extract<
  InferenceEvent,
  {
    type:
      | "inference.text.delta"
      | "inference.thinking.delta"
      | "inference.refusal.delta"
      | "inference.tool_call.delta";
  }
>;

type PendingEvent = {
  latest: CoalescibleEvent;
  key: string;
  fragments: string[];
};

export type AttemptEventBuffer = {
  push(event: InferenceEvent): void;
  events(): readonly InferenceEvent[];
};

/**
 * Buffer one retry attempt without retaining a full-prefix `partial` object
 * for every provider fragment. `runInference` withholds the whole attempt
 * until its terminal event, so adjacent deltas are not observably live; one
 * concatenated delta with the latest partial preserves their exact bytes and
 * order while keeping the buffer linear in response size.
 */
export function createAttemptEventBuffer(): AttemptEventBuffer {
  const buffered: InferenceEvent[] = [];
  let pending: PendingEvent | null = null;

  function flushPending(): void {
    if (pending === null) return;
    buffered.push(withCombinedFragments(pending.latest, pending.fragments));
    pending = null;
  }

  function push(event: InferenceEvent): void {
    if (!isCoalescibleEvent(event)) {
      flushPending();
      buffered.push(event);
      return;
    }

    const key = coalescingKey(event);
    if (pending === null || pending.key !== key) {
      flushPending();
      pending = {
        latest: event,
        key,
        fragments: [fragment(event)],
      };
      return;
    }

    pending.latest = event;
    pending.fragments.push(fragment(event));
  }

  function events(): readonly InferenceEvent[] {
    flushPending();
    return buffered;
  }

  return { push, events };
}

function isCoalescibleEvent(event: InferenceEvent): event is CoalescibleEvent {
  return (
    event.type === "inference.text.delta" ||
    event.type === "inference.thinking.delta" ||
    event.type === "inference.refusal.delta" ||
    event.type === "inference.tool_call.delta"
  );
}

function coalescingKey(event: CoalescibleEvent): string {
  const index = String(event.data.index ?? -1);
  if (event.type === "inference.tool_call.delta") {
    return `${event.type}\u0000${event.data.callId}\u0000${index}`;
  }
  return `${event.type}\u0000${index}`;
}

function fragment(event: CoalescibleEvent): string {
  if (event.type === "inference.tool_call.delta") {
    return event.data.argumentFragment;
  }
  return event.data.token;
}

function withCombinedFragments(
  event: CoalescibleEvent,
  fragments: readonly string[],
): CoalescibleEvent {
  const combined = fragments.join("");
  switch (event.type) {
    case "inference.text.delta":
      return { ...event, data: { ...event.data, token: combined } };
    case "inference.thinking.delta":
      return { ...event, data: { ...event.data, token: combined } };
    case "inference.refusal.delta":
      return { ...event, data: { ...event.data, token: combined } };
    case "inference.tool_call.delta":
      return {
        ...event,
        data: { ...event.data, argumentFragment: combined },
      };
  }
}
