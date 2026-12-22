import { expect, test } from "@playwright/test";
import type {} from "./fixtures/canvas";

// An iPhone photo (HEIC) and a generated video (H.264 MP4), both tiny.
const PHOTO = "/tests/browser/fixtures/media/photo.heic";
const CLIP = "/tests/browser/fixtures/media/clip.mp4";

test.beforeEach(async ({ page }) => {
  await page.goto("/tests/browser/fixtures/canvas.html");
  await page.waitForFunction(() => !!window.canvasE2E);
});

test("references become JPEG or PNG whatever type the photo arrives in", async ({ page }) => {
  const results = await page.evaluate(async (photo) => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 48;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#3a7";
    context.fillRect(0, 0, 64, 48);
    context.clearRect(0, 0, 32, 48);
    const encode = (type: string) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.9));
    const sources: Record<string, Blob> = {};
    for (const type of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
      const blob = await encode(type);
      // Only types this browser's canvas writes; Safari has no WebP encoder, Chromium no GIF one.
      if (blob?.type === type) sources[type] = blob;
    }
    sources["image/heic"] = new Blob([await (await fetch(photo)).arrayBuffer()], { type: "image/heic" });

    const results: Record<string, { type?: string; width?: number; height?: number; alpha?: number; error?: string }> =
      {};
    for (const [type, source] of Object.entries(sources)) {
      try {
        const resized = await window.canvasE2E.resizeImageBlob(source, 32, 32);
        const bitmap = await createImageBitmap(resized);
        const probe = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
        probe.drawImage(bitmap, 0, 0);
        results[type] = {
          type: resized.type,
          width: bitmap.width,
          height: bitmap.height,
          alpha: probe.getImageData(0, 0, 1, 1).data[3],
        };
      } catch (error) {
        results[type] = { error: String(error) };
      }
    }
    const heic = sources["image/heic"];
    return {
      results,
      portable: {
        png: (await window.canvasE2E.portableImageBlob(sources["image/png"])) === sources["image/png"],
        heic: (await window.canvasE2E.portableImageBlob(heic)).type,
      },
      decodesHeic: await createImageBitmap(heic).then(
        () => true,
        () => false,
      ),
    };
  }, PHOTO);

  for (const [type, result] of Object.entries(results.results)) {
    if (type === "image/heic" && !results.decodesHeic) {
      // Chromium cannot decode HEIC at all; the original then goes unchanged.
      expect(result.error).toBeTruthy();
      continue;
    }
    expect(result.error, type).toBeUndefined();
    expect(result.type, type).toBe(type === "image/jpeg" || type === "image/heic" ? "image/jpeg" : "image/png");
    expect(result.width, type).toBe(32);
    expect(result.height, type).toBe(24);
    // Transparency survives as PNG; a JPEG gets white where the source was clear.
    if (result.type === "image/png" && type !== "image/heic") expect(result.alpha, type).toBe(0);
  }
  expect(results.portable.png).toBe(true);
  expect(results.portable.heic).toBe(results.decodesHeic ? "image/jpeg" : "image/heic");
});

test("an iPhone photo uploaded to the chat becomes a JPEG", async ({ page }) => {
  const result = await page.evaluate(async (photo) => {
    const bytes = await (await fetch(photo)).arrayBuffer();
    // iOS may name the photo without giving its type; the chat infers it from the name.
    const heic = new File([bytes], "IMG_0042.HEIC", { type: "" });
    const converted = await window.canvasE2E.heicToJpeg(heic, "image/heic");
    const png = new File([new Uint8Array([1])], "shot.png", { type: "image/png" });
    return {
      decodesHeic: await createImageBitmap(new Blob([bytes], { type: "image/heic" })).then(
        () => true,
        () => false,
      ),
      unchanged: converted === heic,
      name: converted.name,
      type: converted.type,
      size: await createImageBitmap(converted).then(
        (bitmap) => `${bitmap.width}x${bitmap.height}`,
        () => "",
      ),
      pngUntouched: (await window.canvasE2E.heicToJpeg(png, "image/png")) === png,
    };
  }, PHOTO);
  expect(result.pngUntouched).toBe(true);
  if (!result.decodesHeic) {
    // Chromium cannot read HEIC, so the chat keeps the photo as a plain file.
    expect(result.unchanged).toBe(true);
    return;
  }
  expect(result).toMatchObject({ unchanged: false, name: "IMG_0042.jpg", type: "image/jpeg", size: "64x48" });
});

test("every export format offered can be encoded", async ({ page }) => {
  const results = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 8;
    canvas.height = 8;
    canvas.getContext("2d")!.fillRect(0, 0, 4, 4);
    const source = await new Promise<Blob>((resolve) => canvas.toBlob((blob) => resolve(blob!), "image/png"));
    const results: Record<string, string> = {};
    for (const format of window.canvasE2E.exportFormats()) {
      results[format.value] = await window.canvasE2E
        .renderExport(source, window.canvasE2E.DEFAULTS, format.value)
        .then((blob) => blob.type, String);
    }
    return results;
  });
  expect(Object.keys(results)).toEqual(expect.arrayContaining(["png", "jpeg"]));
  for (const [format, type] of Object.entries(results)) expect(type).toBe(`image/${format}`);
});

test("a generated video keeps its size and duration", async ({ page }) => {
  const result = await page.evaluate(async (clip) => {
    const blob = new Blob([await (await fetch(clip)).arrayBuffer()], { type: "video/mp4" });
    if (!document.createElement("video").canPlayType("video/mp4")) return null;
    return window.canvasE2E.videoMetadata(blob).then(
      ({ data, width, height, duration }) => ({ poster: data.slice(0, 23), width, height, duration }),
      (error: unknown) => ({ error: String(error) }),
    );
  }, CLIP);
  test.skip(result === null, "This browser build plays no MP4");
  expect(result).toMatchObject({ width: 64, height: 36 });
  expect((result as { duration: number }).duration).toBeCloseTo(1, 0);
  expect(["data:image/jpeg;base64", ""]).toContain((result as { poster: string }).poster.slice(0, 22));
});
