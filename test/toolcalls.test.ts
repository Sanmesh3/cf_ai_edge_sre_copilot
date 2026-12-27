import { describe, expect, it } from "vitest";
import { mayBeToolCall, oneCallPerTurn, parseWrittenCalls } from "../src/server/toolcalls";

const TOOLS = ["dns_lookup", "edge_trace"];
const a = '{"type": "function", "name": "dns_lookup", "parameters": {"hostname": "github.com", "recordType": "A"}}';
const b = '{"type": "function", "name": "edge_trace", "parameters": {"hostname": "github.com"}}';
const names = (text: string) => parseWrittenCalls(text, TOOLS)?.map((c) => c.toolName) ?? null;

describe("parseWrittenCalls", () => {
  it("reads the list of JSON strings Llama sent in production", () => {
    expect(parseWrittenCalls(JSON.stringify([a, b]), TOOLS)).toEqual([
      { toolName: "dns_lookup", input: '{"hostname":"github.com","recordType":"A"}' },
      { toolName: "edge_trace", input: '{"hostname":"github.com"}' }
    ]);
  });

  it.each([
    ["quotes left unescaped", `["${a}", "${b}"]`],
    ["a plain list", `[${a}, ${b}]`],
    ["objects in a row", `${a}; ${b}`],
    ["one per line", `${a}\n${b}`],
    ["a code block", "```json\n[" + a + "," + b + "]\n```"],
    ["Llama's own marker", `<|python_tag|>${a}; ${b}<|eom_id|>`]
  ])("reads calls written with %s", (_name, text) => {
    expect(names(text)).toEqual(TOOLS);
    expect(mayBeToolCall(text)).toBe(true);
  });

  it("accepts arguments sent as JSON text, and none at all", () => {
    expect(names('{"function": {"name": "dns_lookup", "arguments": "{\\"hostname\\": \\"a.com\\"}"}}')).toEqual(["dns_lookup"]);
    expect(names('{"name": "edge_trace"}')).toEqual(["edge_trace"]);
  });

  it.each([
    ["an unknown tool", '{"name": "rm_rf", "parameters": {}}'],
    ["other JSON", '{"status": 200}'],
    ["a call inside a sentence", `I would run ${a}`],
    ["a call that was cut off", a.slice(0, -4)],
    ["a list with only one real call", `[${a}, {"status": 200}]`]
  ])("leaves %s alone", (_name, text) => expect(names(text)).toBeNull());
});

describe("mayBeToolCall", () => {
  it("lets ordinary answers stream right away", () => {
    for (const text of ["**github.com is up.**", "[github.com](https://github.com) is up", "`a.com` resolves", "Yes"]) {
      expect(mayBeToolCall(text)).toBe(false);
    }
  });
});

describe("oneCallPerTurn", () => {
  const call = (id: string) => ({ type: "tool-call" as const, toolCallId: id, toolName: "dns_lookup", input: {} });
  const result = (id: string) => ({
    type: "tool-result" as const,
    toolCallId: id,
    toolName: "dns_lookup",
    output: { type: "text" as const, value: id }
  });
  const user = { role: "user" as const, content: [{ type: "text" as const, text: "compare" }] };
  const text = { type: "text" as const, text: "Checking" };

  it("pairs each call with its own result, in order", () => {
    const prompt = [
      user,
      { role: "assistant" as const, content: [text, call("a"), call("b")] },
      { role: "tool" as const, content: [result("b"), result("a")] },
      user
    ];
    expect(oneCallPerTurn(prompt)).toEqual([
      user,
      { role: "assistant", content: [text, call("a")] },
      { role: "tool", content: [result("a")] },
      { role: "assistant", content: [call("b")] },
      { role: "tool", content: [result("b")] },
      user
    ]);
  });

  it("leaves single calls and plain replies as they are", () => {
    const prompt = [
      user,
      { role: "assistant" as const, content: [call("a")] },
      { role: "tool" as const, content: [result("a")] },
      { role: "assistant" as const, content: [text] }
    ];
    expect(oneCallPerTurn(prompt)).toEqual(prompt);
  });
});
