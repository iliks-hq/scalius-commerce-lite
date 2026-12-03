import { describe, expect, it } from "vitest";
import { isEmptyRichText, richTextOrEmpty, richTextOrNull } from "./rich-text-value";

describe("rich-text values", () => {
  it("normalizes empty editor paragraphs and whitespace", () => {
    for (const html of ["", "  ", "<p></p>", "<p><br class=\"ProseMirror-trailingBreak\"></p>", "<p>&nbsp;</p><p> &#xA0; </p>", "<strong></strong>"]) {
      expect(isEmptyRichText(html)).toBe(true);
      expect(richTextOrEmpty(html)).toBe("");
      expect(richTextOrNull(html)).toBeNull();
    }
  });

  it("keeps text and empty visual nodes as content", () => {
    for (const html of ["<p>Text &amp; more</p>", "<p><img src=\"/image.webp\"></p>", "<hr>", "<iframe src=\"https://video.example/embed\"></iframe>"]) {
      expect(isEmptyRichText(html)).toBe(false);
      expect(richTextOrEmpty(html)).toBe(html);
      expect(richTextOrNull(html)).toBe(html);
    }
  });

  it("ignores comments and raw-text elements", () => {
    expect(isEmptyRichText("<!-- note --><script>hidden</script><p><br></p>")).toBe(true);
  });

  it("keeps the existing shortcut for very long content", () => {
    expect(isEmptyRichText("<p></p>".repeat(300))).toBe(false);
  });
});
