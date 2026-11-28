import { describe, expect, it } from "vitest";
import { attachmentProblem } from "../ui/Composer";

describe("attachment limits", () => {
  it("names the problem instead of dropping files", () => {
    expect(attachmentProblem([{ name: "a.csv", size: 10 }])).toBeNull();
    expect(attachmentProblem([{ name: "video.mov", size: 26 * 1024 * 1024 }])).toContain("video.mov");
    expect(attachmentProblem(Array.from({ length: 11 }, (_, i) => ({ name: `f${i}`, size: 1 })))).toContain("hasta 10");
    expect(attachmentProblem(Array.from({ length: 5 }, (_, i) => ({ name: `f${i}`, size: 24 * 1024 * 1024 })))).toContain("100 MB");
  });
});
