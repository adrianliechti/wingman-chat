// @vitest-environment happy-dom
import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import { bytesToDataUrl } from "@/shared/lib/fileContent";
import { createDocumentReader } from "./artifactDocuments";

vi.mock("@/shared/config", () => ({ getConfig: () => ({ client: { extractText: vi.fn() } }) }));

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

async function wordDocument(paragraphs: string[]): Promise<string> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs
      .map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`)
      .join("")}</w:body></w:document>`,
  );
  return bytesToDataUrl(await zip.generateAsync({ type: "uint8array" }), DOCX);
}

describe("artifact documents", () => {
  it("reads a stored Word document as Markdown with the attachment converter", async () => {
    const read = createDocumentReader();
    const content = await wordDocument(["Services Agreement", "Notice period: 90 days."]);
    const text = await read({ path: "/legal/contract.docx", content, contentType: DOCX });
    expect(text).toContain("Services Agreement");
    expect(text).toContain("Notice period: 90 days.");
  });

  it("converts each revision once while it is paged, and again once it changes", async () => {
    const convert = vi.fn(async (file: File) => `${file.name}: ${(await file.arrayBuffer()).byteLength} bytes`);
    const read = createDocumentReader({ convert, cacheSize: 1 });
    const first = { path: "/a.pdf", content: "data:application/pdf;base64,JVBERi0x", contentType: "application/pdf" };
    expect(await read(first)).toBe("a.pdf: 6 bytes");
    expect(await read(first)).toBe("a.pdf: 6 bytes");
    expect(convert).toHaveBeenCalledTimes(1);
    expect(convert.mock.calls[0][0].type).toBe("application/pdf");

    await read({ ...first, content: "data:application/pdf;base64,JVBERi0xLjc=" });
    // The cache holds one document here, so the first revision was let go.
    await read(first);
    expect(convert).toHaveBeenCalledTimes(3);
  });

  it("tries a failed conversion again and leaves images, archives and text to other paths", async () => {
    const convert = vi.fn().mockRejectedValueOnce(new Error("busy")).mockResolvedValue("text");
    const read = createDocumentReader({ convert });
    const pdf = { path: "/a.pdf", content: "data:application/pdf;base64,JVBERi0x" };
    await expect(read(pdf)).rejects.toThrow("busy");
    expect(await read(pdf)).toBe("text");

    expect(await read({ path: "/scan.png", content: "data:image/png;base64,aGVsbG8=" })).toBeUndefined();
    expect(await read({ path: "/a.zip", content: "data:application/zip;base64,UEsDBA==" })).toBeUndefined();
    expect(await read({ path: "/notes.md", content: "# Notes" })).toBeUndefined();
    expect(convert).toHaveBeenCalledTimes(2);
  });
});
