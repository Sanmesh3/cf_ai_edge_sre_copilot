import type { ModelMessage, UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { fitContext, pruneOldToolResults } from "../src/server/context";
import { LIMITS } from "../src/shared/types";

const say = (role: "user" | "assistant", text: string): UIMessage => ({
  id: text.slice(0, 8),
  role,
  parts: [{ type: "text", text }]
});
const texts = (ms: UIMessage[]) => ms.map((m) => (m.parts[0] as { text: string }).text);

describe("fitContext", () => {
  it("cuts a huge paste, so it can't fail this turn and every later one", () => {
    const [cut, , last] = texts(fitContext([say("user", "x".repeat(100_000)), say("assistant", "ok"), say("user", "hi")], 16));
    expect(cut.length).toBeLessThan(LIMITS.maxMessageChars + 100);
    expect(cut).toContain("too long");
    expect(last).toBe("hi");
  });

  it("drops the oldest turns first and starts at a user message", () => {
    const turns = [say("user", "a".repeat(50)), say("assistant", "b".repeat(50)), say("user", "c"), say("assistant", "d"), say("user", "e")];
    expect(texts(fitContext(turns, 16, 130))).toEqual(["c", "d", "e"]);
    expect(texts(fitContext(turns, 4))).toEqual(["c", "d", "e"]);
  });

  it("always sends the latest user message, whatever its size", () => {
    expect(fitContext([say("user", "old"), say("user", "y".repeat(500))], 16, 100)).toHaveLength(1);
  });
});

describe("pruneOldToolResults", () => {
  const turn = (id: string): ModelMessage[] => [
    { role: "user", content: `question ${id}` },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "http_check", input: {} }] },
    {
      role: "tool",
      content: [{ type: "tool-result", toolCallId: id, toolName: "http_check", output: { type: "text", value: `LAX ${id}` } }]
    },
    { role: "assistant", content: `answer ${id}` }
  ];
  const followUp: ModelMessage = { role: "user", content: "Why LAX and not SJC?" };

  it("keeps the previous turn's results for a follow-up and drops older ones", () => {
    const sent = pruneOldToolResults([...turn("t1"), ...turn("t2"), followUp]);
    expect(JSON.stringify(sent)).toContain("LAX t2");
    expect(JSON.stringify(sent)).not.toContain("LAX t1");
    expect(JSON.stringify(sent)).toContain("answer t1");
  });

  it("keeps everything when there is only one question", () => {
    expect(pruneOldToolResults([followUp])).toEqual([followUp]);
    expect(pruneOldToolResults(turn("t1"))).toEqual(turn("t1"));
  });
});
