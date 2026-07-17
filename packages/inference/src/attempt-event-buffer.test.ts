import { describe, expect, test } from "bun:test";
import type { InferenceEvent } from "@intx/types/runtime";
import { createAttemptEventBuffer } from "./attempt-event-buffer";

describe("createAttemptEventBuffer", () => {
  test("coalesces adjacent text deltas without losing token bytes", () => {
    const buffer = createAttemptEventBuffer();

    buffer.push({
      type: "inference.text.delta",
      seq: 1,
      data: { token: "hel", partial: { text: "hel" }, index: 0 },
    });
    buffer.push({
      type: "inference.text.delta",
      seq: 2,
      data: { token: "lo", partial: { text: "hello" }, index: 0 },
    });

    expect(buffer.events()).toEqual([
      {
        type: "inference.text.delta",
        seq: 2,
        data: { token: "hello", partial: { text: "hello" }, index: 0 },
      },
    ]);
  });

  test("preserves ordering boundaries and distinct block indexes", () => {
    const buffer = createAttemptEventBuffer();
    const delta = (
      seq: number,
      index: number,
      token: string,
    ): InferenceEvent => ({
      type: "inference.text.delta",
      seq,
      data: { token, partial: { text: token }, index },
    });

    buffer.push(delta(1, 0, "a"));
    buffer.push(delta(2, 1, "b"));
    buffer.push({
      type: "inference.usage",
      seq: 3,
      data: {
        usage: {
          input: 1,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0,
          thinking: 0,
        },
        source: {
          sourceId: "source-1",
          provider: "openai",
          model: "test-model",
        },
      },
    });
    buffer.push(delta(4, 1, "c"));

    expect(buffer.events().map((event) => event.type)).toEqual([
      "inference.text.delta",
      "inference.text.delta",
      "inference.usage",
      "inference.text.delta",
    ]);
  });

  test("coalesces only matching tool calls", () => {
    const buffer = createAttemptEventBuffer();
    const toolDelta = (
      seq: number,
      callId: string,
      fragment: string,
      partialArguments: string,
    ): InferenceEvent => ({
      type: "inference.tool_call.delta",
      seq,
      data: {
        callId,
        argumentFragment: fragment,
        partial: {
          text: "",
          toolCalls: [{ id: callId, name: "lookup", partialArguments }],
        },
        index: 0,
      },
    });

    buffer.push(toolDelta(1, "call-1", '{"a', '{"a'));
    buffer.push(toolDelta(2, "call-1", '":1}', '{"a":1}'));
    buffer.push(toolDelta(3, "call-2", "{}", "{}"));

    const events = buffer.events();
    expect(events).toHaveLength(2);
    const first = events[0];
    expect(first?.type).toBe("inference.tool_call.delta");
    if (first?.type !== "inference.tool_call.delta") {
      throw new Error("expected a tool-call delta");
    }
    expect(first.data.argumentFragment).toBe('{"a":1}');
  });

  test("turns a quadratic full-prefix stream into a bounded attempt buffer", () => {
    const buffer = createAttemptEventBuffer();
    const characterCount = 20_000;
    let partial = "";

    for (let seq = 1; seq <= characterCount; seq += 1) {
      partial += "x";
      buffer.push({
        type: "inference.thinking.delta",
        seq,
        data: { token: "x", partial: { text: "", thinking: partial } },
      });
    }

    const events = buffer.events();
    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event?.type).toBe("inference.thinking.delta");
    if (event?.type !== "inference.thinking.delta") {
      throw new Error("expected a thinking delta");
    }
    expect(event.data.token).toHaveLength(characterCount);
    expect(event.data.partial.thinking).toHaveLength(characterCount);
    expect(JSON.stringify(events).length).toBeLessThan(50_000);
  });
});
