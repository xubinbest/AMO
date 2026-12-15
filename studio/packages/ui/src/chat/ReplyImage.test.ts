import { describe, expect, it } from "vitest";
import { replyPreviews } from "./ReplyImage.js";

describe("reply image references", () => {
  it("recognizes file URLs and Windows paths on either platform, once per reply", () => {
    const preview = replyPreviews();
    const windows = "C:\\Plan\\gorilla_output\\猫 1.JPG";
    expect(preview("code", windows, "", null)).not.toBeNull();
    expect(preview("image", "file:///C:/Plan/gorilla_output/%E7%8C%AB%201.JPG", "猫", "link")).toBe("link");
    expect(replyPreviews()("code", windows, "", null)).not.toBeNull();
    expect(preview("link", "gorilla_output/second%20picture.webp", "", null)).not.toBeNull();
    expect(preview("link", "gorilla_output\\second%20picture.webp", "", "link")).toBe("link");
    expect(preview("image", "file:///Volumes/Plan/图.png", "", null)).not.toBeNull();
    expect(preview("code", "/Volumes/Plan/图.png", "", null)).toBeNull();
  });

  it("keeps web URLs, network shares, invalid paths and non-images as text or links", () => {
    const preview = replyPreviews();
    for (const path of [
      "https://example.invalid/file.png", "https%3A%2F%2Fexample.invalid/file.png", "data:image/png,file.png",
      "//server/share/a.jpg", "\\\\server\\share\\a.jpg", "%2F%2Fserver/share/a.jpg", "file:////server/share/a.jpg",
      "a%00b.jpg", "cat.jpg#L4", "cat.jpg.exe", "cat.png?x=3", "cat.png/child.txt",
    ]) expect(preview("image", path, "", "link"), path).toBe("link");
    expect(preview("code", "open cat.png", "", null)).toBeNull();
  });
});
