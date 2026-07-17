import { describe, expect, test } from "bun:test";
import type {
  ConversationTurn,
  InferenceEvent,
  InferenceSource,
} from "@intx/types/runtime";
import {
  createDefaultScheduler,
  runInference,
  type Dependencies,
} from "./harness";
import { createBuiltinRegistry } from "./providers";

const SOURCE: InferenceSource = {
  id: "openai:attempt-buffer-test",
  provider: "openai",
  baseURL: "https://example.test/v1",
  apiKey: "test",
  model: "attempt-buffer-test",
};

const TURN: ConversationTurn = {
  role: "user",
  content: [{ type: "text", text: "think" }],
  timestamp: 0,
};

describe("runInference attempt event buffer", () => {
  test("compacts a character-granular full-prefix stream before yielding", async () => {
    const characterCount = 2_000;
    const chunk = JSON.stringify({
      choices: [
        {
          index: 0,
          delta: { reasoning_content: "x" },
          finish_reason: null,
        },
      ],
    });
    const terminal = JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    });
    const responseBody =
      `${Array.from({ length: characterCount }, () => `data: ${chunk}\n\n`).join("")}` +
      `data: ${terminal}\n\ndata: [DONE]\n\n`;

    const deps: Dependencies = {
      fetch: () =>
        Promise.resolve(
          new Response(responseBody, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        ),
      scheduler: createDefaultScheduler(),
      adapters: createBuiltinRegistry(),
    };
    const events: InferenceEvent[] = [];
    let seq = 0;

    for await (const event of runInference({
      turns: [TURN],
      source: SOURCE,
      nextSeq: () => ++seq,
      deps,
    })) {
      events.push(event);
    }

    const thinkingEvents = events.filter(
      (event) => event.type === "inference.thinking.delta",
    );
    expect(thinkingEvents).toHaveLength(1);
    const thinking = thinkingEvents[0];
    if (thinking?.type !== "inference.thinking.delta") {
      throw new Error("expected one thinking delta");
    }
    expect(thinking.data.token).toBe("x".repeat(characterCount));
    expect(thinking.data.partial.thinking).toBe("x".repeat(characterCount));
    expect(events.at(-1)?.type).toBe("inference.done");
    expect(events.map((event) => event.seq)).toEqual(
      events.map((_, index) => index + 1),
    );
  });
});
