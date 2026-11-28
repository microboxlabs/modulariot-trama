import { describe, expect, it } from "vitest";
import { renderAnswer } from "./markdown";

describe("renderAnswer", () => {
  it("renders Markdown structure", () => {
    const html = renderAnswer("# Listo\n\n- **3** notas\n- `board_patch`\n\n[guía](https://docs.x.ai)");
    expect(html).toContain("<h1>Listo</h1>");
    expect(html).toContain("<strong>3</strong>");
    expect(html).toContain("<code>board_patch</code>");
    expect(html).toContain('<a href="https://docs.x.ai">guía</a>');
  });

  it("escapes raw HTML and drops unsafe links and images", () => {
    const html = renderAnswer('<script>alert(1)</script><img src=x onerror=alert(1)>\n\n[x](javascript:alert(1)) ![p](https://e.com/a.png)');
    expect(html).not.toMatch(/<script|<img|href="javascript/i);
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("[x](javascript:alert(1))");
  });
});
