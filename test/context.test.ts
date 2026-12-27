import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { fitContext } from "../src/server/context";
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
