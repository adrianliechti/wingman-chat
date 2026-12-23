import { expect, test as base, type Locator, type Page } from "@playwright/test";
import { mcpToolName } from "../../src/features/settings/lib/mcpToolNames";
import {
  details,
  filledLetter,
  letter,
  timeOff,
  timeOffRequest,
  twoDaysOff,
  unmark,
} from "../../src/shared/lib/test-support/revisionDrafts";
import { isolateOpfs } from "./helpers/opfs";

base("native TanStack phases survive prebundling and a persisted wire round trip", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/markdown.html");
  const replay = await page.evaluate(async (modulePath) => {
    const { nativePhaseReplay } = await import(/* @vite-ignore */ modulePath);
    return (await nativePhaseReplay()).replay;
  }, "/src/shared/lib/test-support/tanstackPhases.ts");
  expect(replay).toMatchObject([
    { id: "commentary", phase: "commentary", content: [{ text: "Working" }] },
    { id: "final", phase: "final_answer", content: [{ text: "Done" }] },
  ]);
});

const test = base.extend({
  context: async ({ browserName, context, playwright, baseURL, viewport }, use, info) => {
    if (browserName !== "webkit") return use(context);
    // WebKit's ephemeral contexts do not support OPFS. Use an isolated profile
    // so these UI tests exercise the same chat persistence as a real browser.
    const persistent = await playwright.webkit.launchPersistentContext(info.outputPath("webkit-profile"), {
      baseURL,
      viewport,
    });
    const cleanupOpfs = await isolateOpfs(persistent);
    try {
      await use(persistent);
    } finally {
      await cleanupOpfs();
      await persistent.close();
    }
  },
});

async function open(page: Page, query = "") {
  await page.route("**/config.json", (route) =>
    route.fulfill({
      json: {
        models: [],
        navigation: true,
        artifacts: {},
        translator: { model: "fixture", files: [], languages: ["English", "German"] },
        renderer: { model: "fixture" },
      },
    }),
  );
  await page.goto(`/tests/browser/fixtures/react-ui.html${query}`, { waitUntil: "domcontentloaded" });
}

/** Dispatches a paste and, like a browser, inserts the text unless the page handled it. */
async function paste(input: Locator, text: string, options: { html?: string; image?: boolean } = {}) {
  await input.evaluate(
    (element, { text, html, image }) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      if (html) clipboardData.setData("text/html", html);
      if (image) clipboardData.items.add(new File(["thumbnail"], "image.png", { type: "image/png" }));
      const handled = !element.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
      if (!handled) document.execCommand("insertText", false, text.replace(/\r\n?/g, "\n"));
    },
    { text, ...options },
  );
}

/** Canvas opens on its create page; earlier work is picked from the filmstrip. */
async function pickFromStrip(page: Page, name: string) {
  await page.getByRole("option", { name }).getByRole("button", { name }).click();
}

for (const existingChat of [false, true]) {
  for (const repeats of [1, 300]) {
    for (const submit of ["Enter", "button"] as const) {
      test(`webpage paste (${repeats} paragraphs, ${existingChat ? "existing" : "new"} chat) clears after ${submit}`, async ({
        page,
      }) => {
        await open(page, existingChat ? "?seed" : "");
        if (existingChat) await expect(page.locator('[data-role="user"]').getByText("Question 119")).toBeVisible();
        const input = page.getByRole("textbox", { name: "Chat message input" });
        await expect(input).toBeEnabled();
        const pasted = "Page heading\r\nA paragraph copied from a webpage.\rAnother paragraph.\n".repeat(repeats);
        // Some sources also include an image representation of the selection.
        await paste(input, pasted, { html: "<h1>Page heading</h1><p>A paragraph</p>", image: true });
        await expect(input).toHaveValue(pasted.replace(/\r\n?/g, "\n"));
        if (submit === "Enter") await input.press("Enter");
        else await page.getByRole("button", { name: "Send message", exact: true }).click();
        await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
        await expect(input).toBeEnabled();
        await expect(input).toHaveValue("");
        await input.fill("My next question");
        await page.evaluate(() => window.reactUiE2E.finish("Copied page reviewed"));
        await expect(page.locator('[data-role="assistant"]').last()).toContainText("Copied page reviewed");
        await expect(input).toBeEnabled();
        await expect(input).toHaveValue("My next question");
        await input.fill("");
        await expect(input).toHaveValue("");
      });
    }
  }
}

test("native webpage clipboard paste clears after Enter submission", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Clipboard permissions require Chromium");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  await expect(input).toBeEnabled();
  const pasted = "Page heading\r\nA paragraph copied from a webpage.\r\n".repeat(300);
  await page.evaluate(async (text) => {
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob([text], { type: "text/plain" }),
        "text/html": new Blob(["<h1>Page heading</h1><p>A paragraph</p>"], { type: "text/html" }),
      }),
    ]);
  }, pasted);
  await input.focus();
  await input.press("ControlOrMeta+v");
  await expect(input).toHaveValue(pasted.replace(/\r\n?/g, "\n"));
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  await page.evaluate(() => window.reactUiE2E.finish("Page reviewed"));
  await expect(page.locator('[data-role="assistant"]').last()).toContainText("Page reviewed");
  await expect(page.getByRole("button", { name: "Stop generating", exact: true })).toHaveCount(0);
  await expect(input).toBeEnabled();
  await expect(input).toHaveValue("");
  await input.fill("Next question");
  await expect(input).toHaveValue("Next question");
});

test("Edge on Windows: Outlook paste with CRLF line breaks after typed text clears after send", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "Simulates Edge on Windows");
  await open(page, "?seed");
  await expect(page.locator('[data-role="user"]').getByText("Question 119")).toBeVisible();
  const input = page.getByRole("textbox", { name: "Chat message input" });
  await expect(input).toBeEnabled();
  // Edge on Windows fires `change` when a user-edited, focused field is disabled; Chromium on macOS doesn't.
  await input.evaluate((element: HTMLTextAreaElement) => {
    let edited = false;
    element.addEventListener("input", (e) => (edited ||= e.isTrusted));
    new MutationObserver(() => {
      if (!element.disabled || !edited) return;
      edited = false;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }).observe(element, { attributes: true, attributeFilter: ["disabled"] });
  });
  const mail = "Hallo Team,\r\n\r\nanbei die Zahlen für Q3.\r\n\r\nFreundliche Grüsse\r\nAnna\r\n";
  await input.focus();
  await input.pressSequentially("blabla:");
  await input.press("Shift+Enter");
  // Synthetic paste keeps the CRLF line breaks a Windows clipboard delivers.
  await paste(input, mail);
  await expect(input).toHaveValue(`blabla:\n${mail.replace(/\r\n/g, "\n")}`);
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  await expect(input).toBeEnabled();
  await expect(input).toHaveValue("");
});

for (const outcome of ["error", "cancel"] as const) {
  test(`composer retains a follow-up draft after response ${outcome}`, async ({ page }) => {
    await open(page);
    const input = page.getByRole("textbox", { name: "Chat message input" });
    await input.fill("Review this page\n".repeat(300));
    await input.press("Enter");
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("");
    await input.fill("An unsent follow-up");
    if (outcome === "error") await page.evaluate(() => window.reactUiE2E.fail());
    else await page.getByRole("button", { name: "Stop generating", exact: true }).click();
    await expect(page.getByRole("button", { name: "Stop generating", exact: true })).toHaveCount(0);
    await expect(input).toBeEnabled();
    await expect(input).toHaveValue("An unsent follow-up");
    await input.fill("Still editable");
    await expect(input).toHaveValue("Still editable");
  });
}

test("chat input receives focus after initial loading and page refresh", async ({ page }) => {
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  await expect(input).toBeFocused();
  await page.reload();
  await expect(input).toBeFocused();
});

test("New chat focuses the message input even when already on a new chat", async ({ page }) => {
  await open(page, "?seed");
  const input = page.getByRole("textbox", { name: "Chat message input" });
  const newChat = page.getByRole("button", { name: "New chat", exact: true });
  await expect(page.locator('[data-role="user"]').getByText("Question 119")).toBeVisible();
  await newChat.click();
  await expect(page.locator('[data-role="user"]')).toHaveCount(0);
  await expect(input).toBeFocused();
  await newChat.click();
  await expect(input).toBeFocused();
  await page.keyboard.type("Hello");
  await expect(input).toHaveValue("Hello");
});

test("invalid inline UI repairs automatically and stays repaired after reload", async ({ page }) => {
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  await input.fill("Show a pairing result");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  const surface = {
    version: "1.0",
    createSurface: {
      surfaceId: "pairing",
      catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
      components: [
        { id: "root", component: "Column", children: ["pair_result"] },
        {
          id: "pair_result",
          component: "Callout",
          catalogId: "urn:wingman:inline-ui:catalog:1",
          text: "Pairing succeeded",
          tone: { "@path": "/tone" } as unknown,
        },
      ],
      dataModel: { tone: "success" },
    },
  };
  const ui = () => "```ui\n" + JSON.stringify(surface) + "\n```";
  await page.evaluate((reply) => window.reactUiE2E.finish(reply), ui());
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
  expect(await page.evaluate(() => JSON.stringify(window.reactUiE2E.state().input))).toContain("tone: Expected");
  expect(await page.evaluate(() => window.reactUiE2E.state().tools)).toEqual([]);
  surface.createSurface.components[1].tone = "success";
  await page.evaluate((reply) => window.reactUiE2E.finish(reply), ui());
  await expect(page.getByText("Pairing succeeded", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.evaluate(() => window.reactUiE2E.flush());
  await page.reload();
  await expect(page.getByText("Pairing succeeded", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("activity content has no extra gap beneath its title", async ({ page }) => {
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  await input.fill("Build an HTML explorer");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  await page.evaluate(() => window.reactUiE2E.callTool("load_skill", { name: "html-artifacts" }));
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
  await page.evaluate(() =>
    window.reactUiE2E.callTool("read_skill_resource", {
      skill: "html-artifacts",
      path: "references/sdk.md",
    }),
  );
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(3);
  await page.evaluate(() => window.reactUiE2E.think("Check the interface before finishing."));
  const group = page.locator('[data-role="tool-group"]');
  await group.getByRole("button").first().click();
  const rows = group.getByRole("button", { name: /^Read skill/ });
  await expect(rows).toHaveCount(2);
  const first = await rows.nth(0).boundingBox();
  const second = await rows.nth(1).boundingBox();
  const rowGap = second!.y - first!.y - first!.height;

  const thinking = page.getByRole("button", { name: /^Thinking/ });
  const preview = page.getByRole("region", { name: "Thinking preview" });
  await expect(preview).toHaveText("Check the interface before finishing.");
  const thinkingBounds = await thinking.boundingBox();
  const contentTop = await preview
    .locator("p")
    .first()
    .evaluate((element) => element.getBoundingClientRect().top);
  expect(contentTop - thinkingBounds!.y - thinkingBounds!.height).toBeLessThanOrEqual(rowGap + 1);

  await rows.first().click();
  await expect(page.getByRole("heading", { name: "HTML artifact runtime", exact: true })).toBeVisible();
  const toolGap = await rows.first().evaluate((row) => {
    const content = row.nextElementSibling!.firstElementChild!;
    return content.getBoundingClientRect().top - row.getBoundingClientRect().bottom;
  });
  expect(toolGap).toBeLessThanOrEqual(rowGap + 1);
  await page.evaluate(() => window.reactUiE2E.finish("Done"));
});

test("thinking previews the latest update and expands into the chat without an inner scrollbar", async ({ page }) => {
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  await input.fill("Plan an explorer");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  const reasoning =
    "**Planning the explorer**\n\n" +
    Array.from({ length: 100 }, (_, index) => `Reasoning paragraph ${index}: consider the next step.`).join("\n\n");
  await page.evaluate((text) => window.reactUiE2E.think(text), reasoning);
  const preview = page.getByRole("region", { name: "Thinking preview" });
  const output = page.getByRole("region", { name: "Thinking output" });
  const thinking = page.getByRole("button", { name: /Thinking….*Planning the explorer/ });
  await expect(thinking).toHaveAttribute("aria-expanded", "false");
  await expect(preview).toHaveText("Reasoning paragraph 99: consider the next step.");
  await expect(output).toHaveCount(0);

  const longUpdate = "Now checking the next step. ".repeat(100);
  const latest = reasoning + "\n\n" + longUpdate;
  await page.evaluate((text) => window.reactUiE2E.think(text), latest);
  await expect(preview).toContainText(longUpdate.trim());
  await expect(preview).not.toContainText("Reasoning paragraph 99");
  await expect(preview).toHaveCSS("-webkit-line-clamp", "3");
  expect((await preview.boundingBox())!.height).toBeLessThanOrEqual(68);
  await expect(preview).toHaveCSS("overflow-y", "hidden");

  await thinking.click();
  await expect(thinking).toHaveAttribute("aria-expanded", "true");
  await expect(preview).toHaveCount(0);
  await expect(output).toContainText("Reasoning paragraph 0");
  await expect(output).toContainText(longUpdate.trim());
  await expect(output).toHaveCSS("overflow-y", "visible");
  expect((await output.boundingBox())!.height).toBeGreaterThan(128);
  expect(await output.evaluate((element) => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);

  const finalReasoning = latest + "\n\nFinal checks are done.";
  await page.evaluate((text) => window.reactUiE2E.think(text), finalReasoning);
  await expect(output).toContainText("Final checks are done.");
  await expect(thinking).toHaveAttribute("aria-expanded", "true");
  await thinking.click();
  await expect(preview).toHaveText("Final checks are done.");
  await expect(output).toHaveCount(0);
  await thinking.click();
  await expect(output).toBeVisible();

  await page.evaluate(() => window.reactUiE2E.finish("Done"));
  await expect(page.getByText("Done", { exact: true })).toBeVisible();
  await expect(preview).toHaveCount(0);
  await expect(output).toHaveCount(0);
  const thought = page.getByRole("button", { name: /^Thought/ });
  await expect(thought).toHaveAttribute("aria-expanded", "false");
  await page.evaluate(() => window.reactUiE2E.flush());
  await page.reload();
  await thought.click();
  await expect(output).toContainText("Reasoning paragraph 0");
  await expect(output).toContainText("Final checks are done.");
  await expect(output).toHaveCSS("overflow-y", "visible");
});

for (const legacySelection of [false, true]) {
  test(`built-in skills load on demand without a Studio menu (${legacySelection ? "legacy selection" : "fresh settings"})`, async ({
    page,
  }) => {
    await page.addInitScript((selected) => {
      localStorage.setItem("app_tools", JSON.stringify(selected ? ["studio"] : []));
      localStorage.setItem("app_skills", "[]");
    }, legacySelection);
    const loaded: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/skills/") && path.endsWith(".md")) loaded.push(path);
    });
    await open(page);
    const input = page.getByRole("textbox", { name: "Chat message input" });
    await expect(input).toBeVisible();
    await page.getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: "Add File", exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /Studio/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await input.fill("Build an HTML data explorer");
    await input.press("Enter");
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
    const request = await page.evaluate(() => window.reactUiE2E.state());
    expect(request.tools).toContain("load_skill");
    expect(request.tools).toContain("read_skill_resource");
    expect(request.instructions).toContain("html-artifacts");
    expect(request.instructions).toContain("document-drafting");
    expect(request.instructions).not.toContain("## Studio");
    expect(loaded).toEqual([]);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("app_tools") ?? "[]"))).not.toContain("studio");

    await page.evaluate(() => window.reactUiE2E.callTool("load_skill", { name: "html-artifacts" }));
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
    expect(loaded).toEqual(["/skills/studio/html-artifacts/SKILL.md"]);
    await page.getByRole("button", { name: /^Read skill\b/ }).click({ timeout: 10_000 });
    await expect(page.getByRole("heading", { name: "HTML artifact runtime", exact: true })).toBeVisible();
    await page.evaluate(() =>
      window.reactUiE2E.callTool("read_skill_resource", {
        skill: "html-artifacts",
        path: "references/sdk.md",
      }),
    );
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(3);
    expect(loaded).toEqual([
      "/skills/studio/html-artifacts/SKILL.md",
      "/skills/studio/html-artifacts/references/sdk.md",
    ]);
    await page.evaluate(() => window.reactUiE2E.finish("Done"));
  });
}

test("sidebar resizing keeps its cursor and releases the drag overlay", async ({ page }) => {
  test.setTimeout(45_000);
  await open(page, "?seed");
  const input = page.getByRole("textbox", { name: "Chat message input" });
  await expect(input).toBeVisible();
  await page.getByRole("button", { name: "Open sidebar", exact: true }).filter({ visible: true }).click();
  const handle = page.getByRole("button", { name: "Resize sidebar", exact: true });
  await expect(handle).toBeVisible();
  await expect(handle).toHaveCSS("cursor", "ew-resize");
  await handle.hover();
  const before = await handle.boundingBox();
  await page.mouse.down();
  await page.mouse.move(before!.x + 90, before!.y + 30, { steps: 5 });
  await expect(input).toHaveCSS("cursor", "ew-resize");
  await expect.poll(async () => (await handle.boundingBox())!.x - before!.x).toBeGreaterThan(50);
  await page.mouse.up();
  await expect(input).not.toHaveCSS("cursor", "ew-resize");
  await input.fill("The resize overlay is gone");
  await expect(input).toHaveValue("The resize overlay is gone");
});

test("Canvas loads optional image styles from the shared design reference", async ({ page }) => {
  const loaded: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/skills/") && path.endsWith(".md")) loaded.push(path);
  });
  await open(page);
  await page.getByRole("link", { name: "Canvas", exact: true }).click();
  await page.getByRole("button", { name: "New creation" }).first().click();
  await page.getByRole("button", { name: "All styles", exact: true }).click();
  const watercolor = page.getByRole("button", { name: "Watercolor", exact: true });
  await watercolor.click();
  await expect(watercolor).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("Style · Watercolor")).toBeVisible();
  expect(loaded).toEqual(["/skills/studio/canvas-design/references/image-styles.md"]);
});

test("Canvas generates into the filmstrip, develops on the GPU and keeps the recipe", async ({ page }) => {
  // WebKit runs in a persistent profile, so earlier images may still be in the
  // library: open the dialog from whichever "New image" button is shown and
  // use a prompt unique to this run.
  const prompt = `A fox in the snow ${Date.now()}`;
  await open(page, "?canvas");
  await page.getByRole("button", { name: "New creation" }).first().click();
  await page.getByRole("textbox", { name: "Prompt" }).fill(prompt);
  await page.getByRole("radio", { name: "3:2", exact: true }).click();
  await page.getByRole("button", { name: "Generate" }).click();

  const stage = page.locator(`canvas[aria-label="${prompt}"]`);
  await expect(stage).toBeVisible();
  expect(await page.evaluate(() => window.reactUiE2E.state().renders)).toEqual([
    { model: "gpt-image-1", prompt, options: { aspectRatio: "3:2", quality: "medium" } },
  ]);
  await expect(page.getByRole("option", { name: prompt })).toHaveAttribute("aria-selected", "true");
  // The 3:2 request became a 384×256 image rendered at that size.
  await expect
    .poll(() => stage.evaluate((canvas: HTMLCanvasElement) => [canvas.width, canvas.height]))
    .toEqual([384, 256]);

  // The develop pipeline must actually change pixels: render the same source
  // through the export path with and without an exposure cut.
  const brightness = await page.evaluate(async (alt) => {
    // Served by the dev server; variables keep TypeScript from resolving the paths here.
    const exportModule = "/src/features/canvas/lib/exportImage.ts";
    const recipeModule = "/src/features/canvas/lib/recipe.ts";
    const { renderExport } = (await import(exportModule)) as typeof import("../../src/features/canvas/lib/exportImage");
    const { DEFAULTS } = (await import(recipeModule)) as typeof import("../../src/features/canvas/lib/recipe");
    const thumbnail = document.querySelector<HTMLImageElement>(`img[alt="${alt}"]`)!;
    const source = await (await fetch(thumbnail.src)).blob();
    const mean = async (recipe: typeof DEFAULTS) => {
      const bitmap = await createImageBitmap(await renderExport(source, recipe, "png"));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      const data = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) sum += data[i] + data[i + 1] + data[i + 2];
      return sum / (data.length / 4) / 3;
    };
    return [await mean(DEFAULTS), await mean({ ...DEFAULTS, exposure: -3 }), await mean({ ...DEFAULTS, exposure: 2 })];
  }, prompt);
  expect(brightness[0]).toBeGreaterThan(60);
  expect(brightness[1]).toBeLessThan(brightness[0] * 0.5);
  expect(brightness[2]).toBeGreaterThan(brightness[0] * 1.2);

  const exposure = page.getByRole("slider", { name: "Exposure", exact: true });
  const value = page.getByRole("spinbutton", { name: "Exposure value" });
  await value.fill("1.5");
  await value.press("Enter");
  await expect(exposure).toHaveValue("1.5");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(exposure).toHaveValue("0");
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await expect(exposure).toHaveValue("1.5");

  await page.getByRole("button", { name: "Reset adjustments" }).click();
  await expect(exposure).toHaveValue("0");
  await expect(page.getByRole("button", { name: "Reset adjustments" })).toBeDisabled();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(exposure).toHaveValue("1.5");

  // A GPU reset must wait for restoration and then rebuild on the same canvas.
  await stage.evaluate(
    (canvas: HTMLCanvasElement) =>
      new Promise<void>((resolve) => {
        const extension = canvas.getContext("webgl2")!.getExtension("WEBGL_lose_context")!;
        canvas.addEventListener("webglcontextlost", () => setTimeout(() => extension.restoreContext(), 100), {
          once: true,
        });
        canvas.addEventListener("webglcontextrestored", () => resolve(), { once: true });
        extension.loseContext();
      }),
  );
  await expect(exposure).toBeEnabled();
  await expect(stage).toBeVisible();

  // Crop mode shows the whole picture with a frame; Done applies the crop.
  const size = () => stage.evaluate((canvas: HTMLCanvasElement) => [canvas.width, canvas.height]);
  await page.getByRole("tab", { name: "Crop" }).click();
  await expect(page.getByRole("button", { name: "Move crop" })).toBeVisible();
  await page.getByRole("radio", { name: "1:1", exact: true }).click();
  await expect.poll(size).toEqual([384, 256]);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect.poll(size).toEqual([256, 256]);
  await page.keyboard.press("c");
  await page.getByRole("button", { name: "Rotate right" }).click();
  await expect.poll(size).toEqual([256, 384]);
  await page.keyboard.press("Escape");
  await expect.poll(size).toEqual([256, 256]);
  await page.getByRole("tab", { name: "Crop" }).click();
  await page.getByRole("button", { name: "Reset crop and rotation" }).click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect.poll(size).toEqual([384, 256]);

  // Retouch: a rectangle selection becomes the mask of an inpainting request,
  // the result is a new version, and restoring the first version drops it.
  await page.keyboard.press("r");
  await page.getByRole("radio", { name: "Rectangle" }).click();
  await expect(page.getByRole("button", { name: "Remove selection" })).toBeDisabled();
  const box = (await stage.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.7, { steps: 4 });
  await page.mouse.up();
  await page.getByRole("button", { name: "Remove selection" }).click();
  await expect(page.getByText("Retouching…")).toBeVisible();
  await expect(page.getByText("Retouching…")).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => window.reactUiE2E.state().renders.at(-1)))
    .toMatchObject({ model: "gpt-image-1", images: 1, prompt: expect.stringContaining("Remove everything inside") });
  expect((await page.evaluate(() => window.reactUiE2E.state().renders.at(-1)!.mask)) ?? 0).toBeGreaterThan(0);
  // Retouch keeps the matching source aspect instead of requesting the default square.
  expect(await page.evaluate(() => window.reactUiE2E.state().renders.at(-1)!.options)).toMatchObject({
    aspectRatio: "3:2",
  });
  await expect.poll(size).toEqual([384, 256]);
  await page.getByRole("tab", { name: "Versions" }).click();
  await expect(page.getByText("AI retouch", { exact: true })).toBeVisible();
  await expect(page.getByText("Removed selection")).toBeVisible();
  await page.getByRole("button", { name: "Restore" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Restore", exact: true }).click();
  await expect(page.getByText("AI retouch", { exact: true })).toHaveCount(0);
  await expect.poll(size).toEqual([384, 256]);
  await page.getByRole("tab", { name: "Light" }).click();

  await expect(exposure).toHaveValue("0");
  await page.getByRole("spinbutton", { name: "Exposure value" }).fill("1.5");
  await page.getByRole("spinbutton", { name: "Exposure value" }).press("Enter");

  await page.getByRole("button", { name: "Show original" }).click();
  await expect(page.getByText("Original", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Export" }).click();
  await expect(page.getByRole("menuitem", { name: /^PNG/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^JPEG/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^WebP/ })).toBeVisible();
  await page.keyboard.press("Escape");

  // The recipe persists with the image (debounced, then flushed) and survives a reload.
  await page.waitForTimeout(500);
  await page.evaluate(() => window.reactUiE2E.flush());
  await page.reload();
  await pickFromStrip(page, prompt);
  await expect(page.locator(`canvas[aria-label="${prompt}"]`)).toBeVisible();
  await expect(page.getByRole("slider", { name: "Exposure", exact: true })).toHaveValue("1.5");
});

test("Canvas generates SVG and GIF from the prompt into a view-only viewer", async ({ page }) => {
  const stamp = Date.now();
  const svgPrompt = `A paper boat ${stamp}`;
  const gifPrompt = `A bouncing ball ${stamp}`;
  await open(page, "?canvas&vector");
  const generate = async (prompt: string, format: "SVG" | "GIF", frames?: string) => {
    await page.getByRole("button", { name: "New creation" }).first().click();
    await page.getByRole("textbox", { name: "Prompt" }).fill(prompt);
    await page.getByRole("button", { name: "Flare", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Format/ }).hover();
    await page.getByRole("menuitemradio", { name: new RegExp(`^${format}`) }).click();
    if (frames) {
      await page.getByRole("button", { name: "Flare", exact: true }).click();
      await page.getByRole("menuitem", { name: /^Frames/ }).hover();
      await page.getByRole("menuitemradio", { name: new RegExp(`^${frames}`) }).click();
    }
    // Vector and animated output can't take references.
    await expect(page.getByRole("button", { name: "Reference", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Generate" }).click();
  };
  const expectViewer = async (prompt: string, badge: string) => {
    await expect(page.getByRole("img", { name: prompt })).toHaveCount(2); // viewer + filmstrip
    await expect(page.getByText(badge, { exact: true })).toBeVisible();
    await expect(page.locator(`canvas[aria-label="${prompt}"]`)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Adjustments" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Download" })).toBeVisible();
    // The bytes decode as their own format, so the content type was kept.
    await expect
      .poll(() =>
        page
          .getByRole("img", { name: prompt })
          .first()
          .evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBeGreaterThan(0);
  };

  await generate(svgPrompt, "SVG");
  await expectViewer(svgPrompt, "SVG");
  await generate(gifPrompt, "GIF", "16");
  await expectViewer(gifPrompt, "Animated GIF");
  expect(await page.evaluate(() => window.reactUiE2E.state().renders)).toEqual([
    { model: "gpt-image-2.6-flare", prompt: svgPrompt, options: { quality: "medium", format: "svg" } },
    { model: "gpt-image-2.6-flare", prompt: gifPrompt, options: { quality: "medium", format: "gif", frameCount: 16 } },
  ]);

  // Both survive a reload and still open in the viewer.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("option", { name: svgPrompt }).getByRole("button", { name: svgPrompt }).click();
  await expectViewer(svgPrompt, "SVG");
});

test("Canvas keeps a live adjustment when switching photos immediately", async ({ page }) => {
  await open(page, "?canvas");
  const png = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(16, 16);
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#807060";
    context.fillRect(0, 0, 16, 16);
    return Array.from(new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer()));
  });
  const first = `First-${Date.now()}`;
  const second = `Second-${Date.now()}`;
  const photo = (name: string) => ({ name: `${name}.png`, mimeType: "image/png", buffer: Buffer.from(png) });
  await page.getByLabel("Photos to open").setInputFiles([photo(first)]);
  await expect(page.getByRole("option", { name: first })).toHaveAttribute("aria-selected", "true");
  // With pictures in the strip, more photos are opened from its "Open photo" tile.
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("listbox", { name: "Images" }).getByRole("button", { name: "Open photo" }).click();
  await (await chooser).setFiles([photo(second)]);
  await expect(page.getByRole("option", { name: second })).toHaveAttribute("aria-selected", "true");
  const value = page.getByRole("spinbutton", { name: "Exposure value" });
  await expect(value).toBeEnabled();
  await value.fill("1.75");
  await page.getByRole("button", { name: first, exact: true }).click();
  await page.getByRole("button", { name: second, exact: true }).click();
  await expect(value).toHaveValue("1.75");
  await page.evaluate(() => window.reactUiE2E.flush());
  await page.reload();
  await pickFromStrip(page, second);
  await expect(value).toHaveValue("1.75");
});

test("Canvas crop locks and retouch rectangles follow rotated and straightened geometry", async ({ page }) => {
  await open(page, "?canvas");
  const title = `Geometry-${Date.now()}`;
  const png = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(300, 200);
    canvas.getContext("2d")!.fillRect(0, 0, 300, 200);
    return Array.from(new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer()));
  });
  await page
    .getByLabel("Photos to open")
    .setInputFiles({ name: `${title}.png`, mimeType: "image/png", buffer: Buffer.from(png) });
  await expect(page.getByRole("option", { name: title })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("slider", { name: "Exposure", exact: true })).toBeEnabled();
  await page.getByRole("tab", { name: "Crop" }).click();
  await page.getByRole("radio", { name: "3:2", exact: true }).click();
  await page.getByRole("button", { name: "Rotate right", exact: true }).click();
  await expect(page.getByRole("radio", { name: "2:3", exact: true })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("radio", { name: "3:2", exact: true })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("button", { name: "Redo", exact: true }).click();
  await page.getByRole("button", { name: "Crop right", exact: true }).press("ArrowLeft");
  const frame = (await page.getByRole("button", { name: "Move crop", exact: true }).boundingBox())!;
  expect(frame.width / frame.height).toBeCloseTo(2 / 3, 2);
  await page.getByRole("button", { name: "Reset crop and rotation" }).click();
  await page.getByRole("spinbutton", { name: "Straighten value" }).fill("30");
  await page.getByRole("spinbutton", { name: "Straighten value" }).press("Enter");
  await page.getByRole("tab", { name: "Retouch" }).click();
  await page.getByRole("radio", { name: "Rectangle" }).click();
  const selection = page.getByRole("img", { name: "Selection", exact: true });
  const box = (await selection.boundingBox())!;
  const draw = async (a: number, b: number) => {
    await page.mouse.move(box.x + box.width * a, box.y + box.height * a);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * b, box.y + box.height * b, { steps: 4 });
    await page.mouse.up();
    await page.mouse.move(0, 0);
  };
  await draw(0.25, 0.75);
  await expect(page.getByRole("button", { name: "Remove selection", exact: true })).toBeEnabled();
  const samples = await selection.locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
    const ctx = canvas.getContext("2d")!;
    return [0.1, 0.3, 0.5, 0.7, 0.9].flatMap((u) =>
      [0.1, 0.3, 0.5, 0.7, 0.9].map((v) => ({
        selected: u > 0.25 && u < 0.75 && v > 0.25 && v < 0.75,
        alpha: ctx.getImageData(Math.floor(u * canvas.width), Math.floor(v * canvas.height), 1, 1).data[3],
      })),
    );
  });
  for (const sample of samples) expect(sample.alpha > 50).toBe(sample.selected);
  await page.getByRole("radio", { name: "Erase", exact: true }).click();
  await draw(0.2, 0.8);
  await expect(page.getByRole("button", { name: "Remove selection", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Invert", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove selection", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Invert", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove selection", exact: true })).toBeDisabled();
});

test("Canvas flatten remains atomic after switching photos and previews the original before restore", async ({
  page,
}) => {
  await open(page, "?canvas");
  const png = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(64, 48);
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#6080a0";
    ctx.fillRect(0, 0, 64, 48);
    return Array.from(new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer()));
  });
  const other = `Other-${Date.now()}`;
  const title = `Flatten-${Date.now()}`;
  await page
    .getByLabel("Photos to open")
    .setInputFiles(
      [other, title].map((name) => ({ name: `${name}.png`, mimeType: "image/png", buffer: Buffer.from(png) })),
    );
  await expect(page.getByRole("option", { name: title })).toHaveAttribute("aria-selected", "true");
  const exposure = page.getByRole("spinbutton", { name: "Exposure value" });
  await expect(exposure).toBeEnabled();
  await exposure.fill("1.5");
  await exposure.press("Enter");
  await page.getByRole("tab", { name: "Crop" }).click();
  await page.getByRole("radio", { name: "1:1", exact: true }).click();
  await page.getByRole("tab", { name: "Retouch" }).click();
  // Hold the finished GPU export until the editor that started it has unmounted.
  await page.evaluate(() => {
    // oxlint-disable-next-line typescript/unbound-method -- Invoked with its canvas receiver below.
    const encode = OffscreenCanvas.prototype.convertToBlob;
    OffscreenCanvas.prototype.convertToBlob = function (options) {
      const result = encode.call(this, options);
      if (!this.getContext("webgl2")) return result;
      Reflect.set(window, "flattenHeld", true);
      return result.then(
        (blob) =>
          new Promise<Blob>((resolve) => {
            Reflect.set(window, "releaseFlatten", () => {
              OffscreenCanvas.prototype.convertToBlob = encode;
              resolve(blob);
            });
          }),
      );
    };
  });
  await page.getByRole("button", { name: "Flatten adjustments into the image" }).click();
  await page.waitForFunction(() => typeof Reflect.get(window, "releaseFlatten") === "function");
  await page.getByRole("button", { name: other, exact: true }).click();
  await page.evaluate(() => Reflect.get(window, "releaseFlatten")());
  await page.getByRole("button", { name: title, exact: true }).click();
  await expect(exposure).toHaveValue("0");
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
  await page.getByRole("tab", { name: "Versions" }).click();
  await expect(page.getByText("Flattened adjustments", { exact: true })).toBeVisible();
  const stage = page.locator(`canvas[aria-label="${title}"]`);
  const size = () => stage.evaluate((canvas: HTMLCanvasElement) => [canvas.width, canvas.height]);
  await expect.poll(size).toEqual([48, 48]);
  await page.getByRole("button", { name: "Preview Opened photo", exact: true }).click();
  await expect(page.getByText("Version preview", { exact: true })).toBeVisible();
  await expect.poll(size).toEqual([64, 48]);
  await expect(page.getByText("Flattened adjustments", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Preview Current", exact: true }).click();
  await expect.poll(size).toEqual([48, 48]);
  await page.getByRole("button", { name: "Preview Opened photo", exact: true }).click();
  await expect.poll(size).toEqual([64, 48]);
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Restore", exact: true }).click();
  await expect(page.getByText("Flattened adjustments", { exact: true })).toHaveCount(0);
  await page.getByRole("tab", { name: "Light" }).click();
  await expect(exposure).toHaveValue("0");
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
  await page.evaluate(() => window.reactUiE2E.flush());
  await page.reload();
  await pickFromStrip(page, title);
  await expect(exposure).toHaveValue("0");
  await expect.poll(size).toEqual([64, 48]);
});

test("Canvas separates Current edits from the opened photo and previews without restoring", async ({ page }) => {
  await open(page, "?canvas");
  const title = `Versions-${Date.now()}`;
  const png = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(64, 48);
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#6080a0";
    context.fillRect(0, 0, 64, 48);
    return Array.from(new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer()));
  });
  await page
    .getByLabel("Photos to open")
    .setInputFiles({ name: `${title}.png`, mimeType: "image/png", buffer: Buffer.from(png) });
  await expect(page.getByRole("option", { name: title })).toHaveAttribute("aria-selected", "true");
  const exposure = page.getByRole("spinbutton", { name: "Exposure value" });
  await expect(exposure).toBeEnabled();
  await exposure.fill("1.5");
  await exposure.press("Enter");
  await page.getByRole("tab", { name: "Crop" }).click();
  await page.getByRole("radio", { name: "1:1", exact: true }).click();
  await page.getByRole("tab", { name: "Versions" }).click();
  const current = page.getByRole("button", { name: "Preview Current", exact: true });
  const original = page.getByRole("button", { name: "Preview Opened photo", exact: true });
  await expect(current).toHaveAttribute("aria-pressed", "true");
  await expect(original).toBeVisible();
  await expect(current.locator("img")).toBeVisible();
  const stage = page.locator(`canvas[aria-label="${title}"]`);
  const size = () => stage.evaluate((canvas: HTMLCanvasElement) => [canvas.width, canvas.height]);
  await expect.poll(size).toEqual([48, 48]);
  await original.click();
  await expect(page.getByText("Version preview", { exact: true })).toBeVisible();
  await expect.poll(size).toEqual([64, 48]);
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
  await current.click();
  await expect(page.getByText("Version preview", { exact: true })).toHaveCount(0);
  await expect.poll(size).toEqual([48, 48]);
  await page.getByRole("tab", { name: "Light" }).click();
  await expect(exposure).toHaveValue("1.5");
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeEnabled();
  await page.getByRole("tab", { name: "Versions" }).click();
  await original.click();
  await expect(page.getByText("Version preview", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Restore", exact: true }).click();
  await expect(page.getByText("Version preview", { exact: true })).toHaveCount(0);
  await expect(current).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "Restore", exact: true })).toHaveCount(0);
  await page.getByRole("tab", { name: "Light" }).click();
  await expect(exposure).toHaveValue("0");
  await expect.poll(size).toEqual([64, 48]);
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
});

test("Activity retains drafts, stops hidden effects and portals, and leaves persistent iframes alive", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await open(page, "?panels");
  const draft = page.getByRole("textbox", { name: "Panel draft" });
  const frameDraft = page.frameLocator('iframe[title="Persistent app"]').getByRole("textbox");
  await draft.fill("Unsaved draft");
  await frameDraft.fill("Live app state");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().effects)).toBe(1);
  await page.getByRole("button", { name: "Toggle panels" }).click();
  await expect(draft).toBeHidden();
  await expect(page.getByRole("button", { name: "Panel portal" })).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().effects)).toBe(0);
  await page.getByRole("button", { name: "Toggle panels" }).click();
  await expect(draft).toHaveValue("Unsaved draft");
  await expect(frameDraft).toHaveValue("Live app state");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().effects)).toBe(1);
  await page.getByRole("button", { name: "Change workspace" }).click();
  await expect(draft).toHaveValue("");
  expect(errors).toEqual([]);
});

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`navigation highlight follows routes, history and resizing (${reducedMotion})`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.emulateMedia({ reducedMotion });
    await open(page);
    await expect(page.getByRole("textbox", { name: "Chat message input" })).toBeVisible();
    const nav = page.locator("nav");
    const chat = nav.getByRole("link", { name: "Chat", exact: true });
    const translate = nav.getByRole("link", { name: "Translate", exact: true });
    const highlight = nav.locator('a[data-page] > span[aria-hidden="true"]');
    await expect(highlight).toHaveCount(1);
    await translate.click();
    await expect(page).toHaveURL(/\/translate$/);
    await expect(translate.locator('span[aria-hidden="true"]')).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(/\/chat$/);
    await expect(chat.locator('span[aria-hidden="true"]')).toBeVisible();
    await page.setViewportSize({ width: 900, height: 700 });
    await expect
      .poll(async () => {
        const link = await chat.boundingBox();
        const marker = await highlight.boundingBox();
        return !!link && !!marker && Math.abs(link.x - marker.x) < 1 && Math.abs(link.width - marker.width) < 1;
      })
      .toBe(true);
    await page.setViewportSize({ width: 390, height: 700 });
    await expect(chat).toBeHidden();
    await page.setViewportSize({ width: 1100, height: 700 });
    await expect(highlight).toBeVisible();
    expect(errors).toEqual([]);
  });
}

for (const existingChat of [false, true]) {
  test(`shows activity before the first token in ${existingChat ? "an existing" : "a new"} chat`, async ({ page }) => {
    await open(page, existingChat ? "?seed" : "");
    const input = page.getByRole("textbox", { name: "Chat message input" });
    await input.fill("Please think about this");
    await input.press("Enter");
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
    const activity = page.locator('[data-role="assistant"]').getByRole("status");
    await expect(activity).toBeVisible();
    await expect(activity).not.toBeEmpty();
    await page.evaluate(() => window.reactUiE2E.stream("Here is my answer"));
    await expect(activity).toHaveCount(0);
    await expect(page.locator('[data-role="assistant"]').last()).toContainText("Here is my answer");
    await page.evaluate(() => window.reactUiE2E.finish("Here is my answer"));
    await input.fill("Think again");
    await input.press("Enter");
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
    await expect(activity).toBeVisible();
    await page.getByRole("button", { name: "Stop generating", exact: true }).click();
    await expect(activity).toHaveCount(0);
  });
}

test("activity labels vary across responses and stay stable while composing", async ({ page }) => {
  await page.addInitScript(() => {
    let id = 0;
    crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`;
  });
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  const activity = page.locator('[data-role="assistant"]').getByRole("status");
  const labels = new Set<string>();
  for (let turn = 1; turn <= 4; turn++) {
    await input.fill("Think about this");
    await input.press("Enter");
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(turn);
    await expect(activity).toBeVisible();
    const label = (await activity.textContent())!;
    labels.add(label);
    await input.fill("A draft while waiting");
    await expect(activity).toHaveText(label);
    await input.fill("");
    await page.evaluate(() => window.reactUiE2E.finish("Done"));
    await expect(activity).toHaveCount(0);
  }
  expect(labels.size).toBeGreaterThan(1);
});

test("Stop clears subagent loading activity and keeps it stopped after reload", async ({ page }) => {
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  await input.fill("Delegate this task");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().tools)).toContain("agent");
  await page.evaluate(() => window.reactUiE2E.callTool("agent", { prompt: "Find evidence" }));
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
  const card = page.locator('[class~="group/subagent"]');
  await expect(card.locator("summary .animate-spin")).toHaveCount(1);
  await page.getByRole("button", { name: "Stop generating", exact: true }).click();
  await expect(card.locator("summary")).toContainText("Stopped");
  await expect(card.locator(".animate-spin")).toHaveCount(0);
  await page.evaluate(() => window.reactUiE2E.finish("Late child reply"));
  await expect(page.getByText("Late child reply", { exact: true })).toHaveCount(0);
  await page.evaluate(() => window.reactUiE2E.flush());
  await page.reload();
  await expect(card.locator("summary")).toContainText("Stopped");
  await expect(card.locator(".animate-spin")).toHaveCount(0);
});

for (const feature of [
  { name: "web_research", label: "Deep research" },
  { name: "web_search", label: "Web Search" },
  { name: "web_fetch", label: "Web Fetch" },
]) {
  test(`runs ${feature.name} directly and displays progress and results`, async ({ page }, info) => {
    const errors: string[] = [];
    let remoteCalls = 0;
    const instructions =
      "Compare recent public reports on electric vehicle charging infrastructure in Switzerland, focusing on coverage, reliability, and expansion plans. Prefer primary sources and include direct source URLs.\n\nDistinguish confirmed findings from estimates, identify the publication date for each source, and explain where reports disagree. Keep the answer concise and state any gaps in the available evidence.";
    const args =
      feature.name === "web_research"
        ? { instructions }
        : feature.name === "web_search"
          ? {
              queries: ["Adrian Liechti public professional profiles", "Adrian Liechti projects"],
              allowed_domains: ["github.com"],
              max_results: 8,
            }
          : {
              url: "https://example.test/reports/charging-infrastructure?country=Switzerland",
              query: "Coverage and reliability",
              max_chars: 4096,
            };
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/fixture-research-mcp", async (route) => {
      if (route.request().method() !== "POST") return route.fulfill({ status: 405 });
      const request = route.request().postDataJSON();
      if (request.id === undefined) return route.fulfill({ status: 202 });
      if (request.method === "server/discover")
        return route.fulfill({
          json: { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } },
        });
      let result = {};
      if (request.method === "initialize")
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "Web", version: "1" },
        };
      if (request.method === "tools/list")
        result = {
          tools: [
            {
              name: feature.name,
              title: feature.label,
              description: "Find sources",
              inputSchema: {
                type: "object",
                properties: {},
              },
            },
          ],
        };
      if (request.method === "tools/call") {
        remoteCalls++;
        expect(request.params._meta.progressToken).toBeDefined();
        expect(request.params.arguments).toEqual(args);
        result = { content: [{ type: "text", text: "Research evidence" }] };
      }
      await route.fulfill({ json: { jsonrpc: "2.0", id: request.id, result } });
    });
    const discovery = page.waitForResponse(
      (response) =>
        response.url().endsWith("/fixture-research-mcp") &&
        response.request().method() === "POST" &&
        response.request().postDataJSON()?.method === "tools/list",
    );
    await open(page, "?seed&research");
    await discovery;
    await expect(page.getByRole("button", { name: "Fixture", exact: true })).toBeVisible();
    const input = page.getByRole("textbox", { name: "Chat message input" });
    await input.fill("Research this topic");
    await input.press("Enter");
    const toolName = mcpToolName("internet", feature.name);
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().tools)).toContain(toolName);
    await page.evaluate(({ name, args }) => window.reactUiE2E.callTool(name, args), { name: toolName, args });
    await expect(page.getByText("Searching sources", { exact: true })).toBeVisible();
    expect(remoteCalls).toBe(1);
    await expect(page.getByLabel("Agent requests")).toHaveCount(0);
    await page.evaluate(() => window.reactUiE2E.researchProgress(2, "Reading sources", 4));
    await expect(page.getByText("Reading sources · 50%", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("progress.png") });
    await page.evaluate(() => window.reactUiE2E.finishResearch());
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
    await expect(page.getByText("Reading sources · 50%", { exact: true })).toHaveCount(0);
    const result = page.getByRole("button", { name: feature.label, exact: false });
    await expect(result).toBeVisible();
    await result.click();
    await expect(page.getByText("Research evidence", { exact: true })).toBeVisible();
    await result.click();
    await page.screenshot({ path: info.outputPath("research.png") });
    await page.setViewportSize({ width: 390, height: 750 });
    await expect(result).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.evaluate(() => window.reactUiE2E.finish("Here is the answer"));
    await expect(page.locator('[data-role="assistant"]').last()).toContainText("Here is the answer");
    await expect(page.getByLabel("Agent requests")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Used 2 tools", exact: true })).toHaveCount(0);
    await page.evaluate(() => window.reactUiE2E.flush());
    expect(errors).toEqual([]);
  });
}

for (const reducedMotion of ["no-preference", "reduce"] as const) {
  test(`large text chunks render progressively and Stop retains the full text (${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await open(page);
    const input = page.getByRole("textbox", { name: "Chat message input" });
    await input.fill("Stream a response");
    await input.press("Enter");
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
    const burst = "Hello 🌍. A received text chunk. ".repeat(30);
    const lengths = await page.evaluate(async (text) => {
      const sizes: number[] = [];
      const observer = new MutationObserver(() => {
        const value = [...document.querySelectorAll('[data-role="assistant"]')].at(-1)?.textContent?.trim() ?? "";
        if (text.startsWith(value) && sizes.at(-1) !== value.length) sizes.push(value.length);
      });
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      window.reactUiE2E.stream(text);
      await new Promise((resolve) => setTimeout(resolve, 350));
      observer.disconnect();
      return sizes;
    }, burst);
    expect(lengths.some((length) => length > 0 && length < burst.trim().length)).toBe(
      reducedMotion === "no-preference",
    );
    await expect(page.locator('[data-role="assistant"]').last()).toHaveText(burst.trim());

    const final = burst + "More text that must survive Stop. ".repeat(30);
    await page.evaluate((text) => {
      window.reactUiE2E.stream(text);
      // Stop while the newly received burst is still being revealed.
      setTimeout(() => document.querySelector<HTMLButtonElement>('button[title="Stop generating (Esc)"]')?.click(), 30);
    }, final);
    await expect(page.getByRole("button", { name: "Stop generating", exact: true })).toHaveCount(0);
    await expect(page.locator('[data-role="assistant"]').last()).toContainText(final.trim());
    await page.evaluate(() => window.reactUiE2E.finish("Late provider completion"));
    await expect(page.locator('[data-role="assistant"]').last()).toContainText(final.trim());
  });
}

test("chat highlights the name and second date in both the email and the shorter reply", async ({ page }) => {
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  const markdown = (text: string) =>
    text
      .replace("Here's a draft you can send:", "Here's a draft you can send:\n\n---")
      .replace("Subject:", "**Subject:**")
      .replace("Thanks,\nChristian", "Thanks,  \nChristian")
      .replace("Shorter version for chat or Teams:\n\n", "---\n\n**Shorter version for chat or Teams:**\n\n> ");
  await input.fill("write a messag to my boss and ask if the 24th of december is free");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  await page.evaluate((text) => window.reactUiE2E.finish(text), markdown(timeOff));
  await expect(page.getByText("Hi [Boss's name],")).toBeVisible();
  await input.fill(timeOffRequest);
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
  await page.evaluate((text) => window.reactUiE2E.finish(text), markdown(unmark(twoDaysOff)));
  const highlighted = () => page.evaluate(() => Array.from(CSS.highlights.get("chat-change") ?? [], String));
  await expect
    .poll(highlighted, { timeout: 5000 })
    .toEqual([
      "Days",
      "and 31",
      "Adrian",
      "and Thursday, 31 December",
      "Before each day, I'll finish",
      "Adrian",
      "and 31",
      "both days",
    ]);
});

test("chat highlights all filled fields in a complete resignation email", async ({ page }) => {
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  const markdown = (text: string) => text.replace("Subject:", "**Subject:**").replace(/([^\n])\n(?!\n)/g, "$1  \n");
  await input.fill("Write a resignation email with spaces for my details.");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  await page.evaluate((text) => window.reactUiE2E.finish(text), markdown(letter));
  await expect(page.getByText("Dear [Boss's Name],")).toBeVisible();
  await input.fill(details);
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
  await page.evaluate((text) => window.reactUiE2E.finish(text), markdown(unmark(filledLetter)));
  const highlighted = () => page.evaluate(() => Array.from(CSS.highlights.get("chat-change") ?? [], String));
  await expect
    .poll(highlighted, { timeout: 5000 })
    .toEqual([
      "Rutzer",
      "Adrian Keller",
      "Operations Manager",
      "Alpine Press",
      "three",
      "31 March 2027",
      "Rutzer",
      "41 44 555 01 23",
    ]);
});

test("chat highlights the recipient and both surname replacements in one revision", async ({ page }) => {
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  const draft = `Here's a resignation email you can adapt:

---

**Subject:** Resignation – Christian [Last Name]

Dear [Boss's Name],

I am writing to formally resign from my position as [Job Title] at [Company Name].

Thank you again for everything. I wish you and the team continued success.

Kind regards,\\
Christian [Last Name]\\
[Phone number]`;
  await input.fill("write a mail to my boss that i resign");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  await page.evaluate((text) => window.reactUiE2E.finish(text), draft);
  await expect(page.getByText("Dear [Boss's Name],")).toBeVisible();

  await input.fill("my bosses name is adrian and my lastname rutzer");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
  const revised = draft
    .replace("Here's a resignation email you can adapt:", "Here's the email with your names filled in:")
    .replaceAll("[Last Name]", "Rutzer")
    .replace("[Boss's Name]", "Adrian");
  await page.evaluate((text) => window.reactUiE2E.finish(text), revised);
  const highlighted = () => page.evaluate(() => Array.from(CSS.highlights.get("chat-change") ?? [], String));
  await expect.poll(highlighted, { timeout: 5000 }).toEqual(["Rutzer", "Adrian", "Rutzer"]);
});

test("chat highlights only the latest edits to a formatted email and can show them again", async ({ page }) => {
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  const body = `Thanks for taking the time to meet with us. These monthly rates are valid until **Friday**.

| Plan | Currency | Price |
| --- | --- | ---: |
| Basic | CHF | 50 |
| Plus | CHF | 80 |
| Pro | CHF | 120 |

Best wishes,
Sam`;
  await input.fill("Write an email to Alex");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  await page.evaluate((body) => window.reactUiE2E.finish("Dear Alex,\n\n" + body), body);
  await expect(page.getByText("Dear Alex,")).toBeVisible();
  await input.fill("Change the greeting to Hello");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
  await page.evaluate((body) => window.reactUiE2E.finish("**Hello**,\n\n" + body), body);

  const highlighted = () => page.evaluate(() => Array.from(CSS.highlights.get("chat-change") ?? [], String));
  await expect.poll(highlighted, { timeout: 5000 }).toEqual(["Hello"]);
  await page.evaluate(() => CSS.highlights.delete("chat-change"));
  await page.getByRole("button", { name: "Show changes" }).click();
  await expect.poll(highlighted).toEqual(["Hello"]);

  await input.fill("Extend the deadline to Monday and lower Plus to CHF 50 and Pro to CHF 80.");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(3);
  const revised = body.replace("Friday", "Monday").replace("80", "50").replace("120", "80");
  await page.evaluate((body) => window.reactUiE2E.finish("**Hello**,\n\n" + body), revised);
  await expect.poll(highlighted, { timeout: 5000 }).toEqual(["Monday", "50", "80"]);
});

test("compiled chat keeps stream DOM stable, measures the composer and updates virtualized search", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await open(page, "?seed");
  const input = page.getByRole("textbox", { name: "Chat message input" });
  await expect(input).toBeVisible();
  await expect(page.locator('[data-role="assistant"]')).toContainText("A long answer.");
  const composerGap = () =>
    page.locator("main > div.overflow-auto > div").evaluate((content) => {
      const footer = document.querySelector("footer")!;
      return Math.abs(parseFloat(getComputedStyle(content).paddingBottom) - footer.getBoundingClientRect().height - 24);
    });
  await expect.poll(composerGap).toBeLessThan(1);
  await input.fill("A taller draft\n".repeat(8));
  await expect.poll(composerGap).toBeLessThan(1);
  await input.fill("Follow up");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  await page.evaluate(() => window.reactUiE2E.stream("First draft"));
  const response = page.locator('[data-role="assistant"]').last();
  await expect(response).toContainText("First draft");
  await response.hover();
  await expect(response.getByRole("button")).toHaveCount(0);
  await response.evaluate((element) => element.setAttribute("data-stream-instance", "original"));
  await page.evaluate(() => window.reactUiE2E.stream("First draft updated"));
  await expect(response).toContainText("First draft updated");
  await page.evaluate(() => window.reactUiE2E.finish("First draft updated. Final answer"));
  await expect(response).toContainText("Final answer");
  await expect(response).toHaveAttribute("data-stream-instance", "original");
  await expect(response.getByRole("button", { name: "Copy to clipboard (Alt+click for raw markdown)" })).toBeVisible();
  await page.getByRole("button", { name: "Open sidebar", exact: true }).filter({ visible: true }).click();
  await page.getByRole("button", { name: "Search chats" }).click();
  const search = page.getByPlaceholder("Search…", { exact: true });
  await search.fill("Saved chat 1");
  await expect(page.getByRole("button", { name: "Saved chat 118", exact: true })).toBeVisible();
  await search.fill("Saved chat 42");
  await expect(page.getByRole("button", { name: "Saved chat 42", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Saved chat 118", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Saved chat 42", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/history-42$/);
  await expect(page.locator('[data-role="assistant"]')).toHaveCount(1);
  await expect(page.locator('[data-role="assistant"]')).toContainText("Answer 42");
  expect(errors).toEqual([]);
});

for (const { label, title, hash, repeatedHeading, absolute } of [
  { label: "unique heading", title: "TypeScript", hash: "typescript", repeatedHeading: false, absolute: false },
  { label: "repeated heading", title: "TypeScript", hash: "typescript", repeatedHeading: true, absolute: false },
  {
    label: "punctuation and full URL",
    title: "Shell & config",
    hash: "shell--config",
    repeatedHeading: true,
    absolute: true,
  },
]) {
  test(`chat fragment links land below the top bar in their own reply (${label})`, async ({ page }) => {
    await open(page);
    const input = page.getByRole("textbox", { name: "Chat message input" });
    await input.fill("First question");
    await input.press("Enter");
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
    await page.evaluate(
      (text) => window.reactUiE2E.finish(text),
      repeatedHeading ? `## ${title}\n\nEarlier reply.` : "Earlier reply.",
    );
    await expect(input).toBeEnabled();
    await input.fill("Give me the full document");
    await input.press("Enter");
    await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
    const href = `${absolute ? page.url().split("#")[0] : ""}#${hash}`;
    let source =
      `[Jump to details](${href})\n\n` +
      "Background paragraph.\n\n".repeat(50) +
      `## ${title}\n\n` +
      "Supporting paragraph.\n\n".repeat(40) +
      "End of initial chunk.\n\n";
    await page.evaluate((text) => window.reactUiE2E.stream(text), source);
    const reply = page.locator('[data-role="assistant"]').last();
    const heading = reply.getByRole("heading", { name: title, exact: true });
    await expect(heading).toHaveCount(1);
    // Let the first received chunk finish its reveal before clicking; the response
    // remains live, and the next chunk below verifies that navigation stays anchored.
    await expect(reply).toContainText("End of initial chunk.");
    const route = page.url();
    await reply.getByRole("link", { name: "Jump to details" }).click();
    const gap = () =>
      heading.evaluate(
        (element) =>
          element.getBoundingClientRect().top -
          document.querySelector("[data-app-topbar]")!.getBoundingClientRect().bottom,
      );
    await expect(heading).toBeInViewport();
    await expect.poll(gap, { timeout: 5000 }).toBeGreaterThanOrEqual(20);
    await expect.poll(gap).toBeLessThan(80);
    // Streaming and a resized bar must preserve the selected passage.
    source += "More streamed text.\n\n".repeat(20);
    await page.evaluate((text) => window.reactUiE2E.stream(text), source);
    await expect(reply).toContainText("More streamed text.");
    await page.locator("[data-app-topbar]").evaluate((element) => {
      (element as HTMLElement).style.minHeight = "100px";
    });
    await expect.poll(gap).toBeGreaterThanOrEqual(20);
    await expect.poll(gap).toBeLessThan(80);
    await page.evaluate((text) => window.reactUiE2E.finish(text), source);
    await expect(input).toBeEnabled();
    await expect.poll(gap).toBeGreaterThanOrEqual(20);
    expect(page.url()).toBe(route);
    // The normal reading gesture still releases the target.
    await heading.hover();
    await page.mouse.wheel(0, 450);
    await expect(heading).not.toBeInViewport();
    await page.getByRole("button", { name: "Latest", exact: true }).click();
    await expect(page.getByRole("button", { name: "Latest", exact: true })).toHaveCount(0);
  });
}

const planningChatTitle = "Planning notes for the upcoming release and delivery milestones";

test("search opens the matching passage, highlights it and allows returning to latest", async ({ page }, info) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await open(page, "?search");
  await page.getByRole("button", { name: "Open sidebar", exact: true }).filter({ visible: true }).click();
  await page.getByRole("button", { name: "Search chats", exact: true }).click();
  const search = page.getByRole("textbox", { name: "Search chats", exact: true });
  await search.fill("violet");
  const result = page.getByRole("button", { name: planningChatTitle, exact: true });
  await expect(result.locator("mark")).toHaveText("violet");
  await expect(result).toContainText("delivery marker");
  expect(
    await result
      .locator('[id^="search-excerpt-"]')
      .evaluate((element) => element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight)),
  ).toBeLessThanOrEqual(3);
  const titleViewport = result.locator(".chat-title-viewport");
  const options = page.getByRole("button", { name: `Chat options for ${planningChatTitle}`, exact: true });
  const rightEdge = (locator: Locator) => locator.evaluate((element) => element.getBoundingClientRect().right);
  expect(Math.abs((await rightEdge(titleViewport)) - (await rightEdge(result)))).toBeLessThan(3);
  await result.hover();
  const menu = (await options.boundingBox())!;
  const title = (await titleViewport.boundingBox())!;
  expect(title.x + title.width).toBeLessThanOrEqual(menu.x);
  expect(Math.abs(menu.y + menu.height / 2 - title.y - title.height / 2)).toBeLessThan(3);

  const titleScroll = result.locator(".chat-title-scroll");
  await expect(titleScroll).toHaveCSS("transition-delay", "0.7s");
  await titleScroll.evaluate((element) => element.getAnimations()[0].finish());
  const titleEnd = () => expect.poll(() => rightEdge(titleScroll)).toBeCloseTo(title.x + title.width, 0);
  await titleEnd();

  await search.hover();
  await expect(titleScroll).toHaveCSS("transform", "none");
  await result.hover();
  expect(await rightEdge(titleScroll)).toBeGreaterThan(title.x + title.width);
  await titleEnd();

  await search.hover();
  await result.focus();
  await expect(options).toHaveCSS("opacity", "1");
  expect(await rightEdge(titleViewport)).toBeLessThanOrEqual(menu.x);

  const beforeRename = page.url();
  await options.click();
  await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
  const rename = page.locator("aside").getByRole("textbox", { name: "", exact: true });
  await expect(rename).toHaveValue(planningChatTitle);
  await rename.press("Escape");
  await expect(page).toHaveURL(beforeRename);

  await result.locator("..").click({ position: { x: 3, y: 12 } });
  await expect(page).toHaveURL(/\/chat\/search-history\/search-answer$/);
  const passage = page.locator('[data-message-id="search-answer"]').getByText("violet beacon", { exact: true });
  await expect(passage).toBeInViewport();
  const gapBelowBar = () =>
    passage.evaluate(
      (element) =>
        element.getBoundingClientRect().top -
        document.querySelector("[data-app-topbar]")!.getBoundingClientRect().bottom,
    );
  await expect.poll(gapBelowBar).toBeGreaterThanOrEqual(20);
  await expect
    .poll(() =>
      page.evaluate(() => Array.from(CSS.highlights.get("chat-search") ?? [], (range) => (range as Range).toString())),
    )
    .toContain("violet");
  await page.getByRole("button", { name: "Latest", exact: true }).click();
  await expect(passage).not.toBeInViewport();
  // Reopening the same result must jump again, even though its URL is unchanged.
  await result.click();
  await expect(passage).toBeInViewport();
  await page.reload();
  await expect(passage).toBeInViewport();
  // A human message can be targeted too, within the already open conversation.
  const searchButton = page.getByRole("button", { name: "Search chats", exact: true });
  if ((await searchButton.boundingBox())!.x < 0) {
    await page.getByRole("button", { name: "Open sidebar", exact: true }).filter({ visible: true }).click();
  }
  await searchButton.click();
  await search.fill("copper compass");
  await expect(result.locator("mark")).toHaveText("copper compass");
  await result.click();
  await expect(page.locator('[data-message-id="search-followup"]')).toBeInViewport();
  await expect
    .poll(() =>
      page
        .locator('[data-message-id="search-followup"]')
        .evaluate(
          (element) =>
            element.getBoundingClientRect().top -
            document.querySelector("[data-app-topbar]")!.getBoundingClientRect().bottom,
        ),
    )
    .toBeGreaterThanOrEqual(20);
  await page.screenshot({ path: info.outputPath("search-result.png") });
  // Title-only hits retain ordinary chat navigation and clear the previous highlight.
  await search.fill("violet");
  await page.getByRole("button", { name: "Violet archive", exact: true }).click();
  await expect(page).toHaveURL(/\/chat\/search-title$/);
  await expect.poll(() => page.evaluate(() => CSS.highlights.has("chat-search"))).toBe(false);
  await page.goBack();
  await expect(page).toHaveURL(/\/chat\/search-history\/search-followup$/);
  await expect(page.locator('[data-message-id="search-followup"]')).toBeInViewport();
  await expect
    .poll(() =>
      page.evaluate(() => Array.from(CSS.highlights.get("chat-search") ?? [], (range) => (range as Range).toString())),
    )
    .toContain("copper compass");
  // A copied URL opens its message without relying on the original search state.
  await page.goto("/chat/search-history/search-prompt", { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-message-id="search-prompt"]')).toBeInViewport();
  expect(errors).toEqual([]);
});

test("search targets stay below a resized top bar on mobile", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "?search");
  await page.getByRole("button", { name: "Open sidebar", exact: true }).filter({ visible: true }).click();
  // The phone search field is tucked above the list until the reader scrolls up.
  const search = page.getByRole("searchbox", { name: "Search chats", exact: true });
  await page.locator("aside .overflow-y-auto").hover();
  await page.mouse.wheel(0, -300);
  await expect(search).toBeInViewport();
  await search.fill("copper compass");
  const result = page.getByRole("button", { name: planningChatTitle, exact: true });
  const options = page.getByRole("button", { name: `Chat options for ${planningChatTitle}`, exact: true });
  const title = (await result.locator(".chat-title-viewport").boundingBox())!;
  expect(title.x + title.width).toBeLessThanOrEqual((await options.boundingBox())!.x);
  await result.locator("..").click({ position: { x: 4, y: 16 } });
  const message = page.locator('[data-message-id="search-followup"]');
  await expect(message).toBeInViewport();
  const gap = () =>
    message.evaluate(
      (element) =>
        element.getBoundingClientRect().top -
        document.querySelector("[data-app-topbar]")!.getBoundingClientRect().bottom,
    );
  await expect.poll(gap).toBeGreaterThanOrEqual(20);
  await page.locator("[data-app-topbar]").evaluate((element) => {
    (element as HTMLElement).style.minHeight = "100px";
  });
  await expect.poll(gap).toBeGreaterThanOrEqual(20);
});

test("mobile chat keeps the latest response and Latest control above the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "?seed");
  const response = page.locator('[data-role="assistant"]').last();
  await expect(response).toContainText("A long answer.");
  const scroll = page.locator("main > div.overflow-auto");
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const gap = () =>
    response.evaluate(
      (element) =>
        document.querySelector("footer")!.getBoundingClientRect().top - element.getBoundingClientRect().bottom,
    );
  await expect.poll(gap).toBeGreaterThanOrEqual(0);
  await page.evaluate(() => {
    // iOS shrinks only the visual viewport when its software keyboard opens.
    Object.defineProperty(window.visualViewport, "height", {
      configurable: true,
      get: () => window.innerHeight - 320,
    });
    window.visualViewport!.dispatchEvent(new Event("resize"));
  });
  await expect(page.locator("footer")).toHaveCSS("bottom", "320px");
  await expect.poll(gap).toBeGreaterThanOrEqual(0);
  await expect.poll(() => scroll.evaluate((element) => element.getBoundingClientRect().bottom)).toBe(524);
  // A restored multiline draft can cover the center of the scroll viewport.
  // Wheel over the exposed history, below the floating top bar.
  await scroll.hover({ position: { x: 20, y: 100 } });
  await page.mouse.wheel(0, -400);
  const latest = page.getByRole("button", { name: "Latest", exact: true });
  await expect(latest).toBeVisible();
  await expect
    .poll(() =>
      latest.evaluate(
        (element) =>
          document.querySelector("footer")!.getBoundingClientRect().top - element.getBoundingClientRect().bottom,
      ),
    )
    .toBeGreaterThanOrEqual(0);
  await latest.click();
  await expect.poll(gap).toBeGreaterThanOrEqual(0);
  await page.evaluate(() => {
    Reflect.deleteProperty(window.visualViewport!, "height");
    window.visualViewport!.dispatchEvent(new Event("resize"));
  });
  await expect(page.locator("footer")).toHaveCSS("bottom", "0px");
  await expect.poll(() => scroll.evaluate((element) => element.getBoundingClientRect().bottom)).toBe(844);
  await expect.poll(gap).toBeGreaterThanOrEqual(0);
});

test("mobile agent model picker switches between text and Real-time Voice", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, "?agent");
  await page.getByRole("button", { name: "Fixture", exact: true }).click();
  await expect(page.getByRole("menuitemradio", { name: "Real-time Voice", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Agent None", exact: true }).click();
  await page.getByRole("button", { name: "Open Mobile agent", exact: true }).click();
  const model = page.getByRole("button", { name: "Fixture", exact: true });
  await model.click();
  const voice = page.getByRole("menuitemradio", { name: "Real-time Voice", exact: true });
  await voice.click();
  await page.getByRole("button", { name: "Real-time Voice", exact: true }).click();
  await expect(voice).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemradio", { name: "Fixture", exact: true }).click();
  await expect(model).toBeVisible();
});

test("hi then long Markdown keeps the start readable; Latest follows until the reader scrolls up", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  await input.fill("hi");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  await page.evaluate(() => window.reactUiE2E.finish("Hi! How can I help?"));
  await expect(page.locator('[data-role="assistant"]')).toContainText("Hi! How can I help?");
  await input.fill("Render a long Markdown answer with headings, paragraphs, lists and a table.");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
  const response = page.locator('[data-role="assistant"]').last();
  const scroll = page.locator("main > div.overflow-auto");
  const gap = () => scroll.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
  const prompt = page.locator('[data-role="user"]').last();
  const promptTop = () => prompt.evaluate((element) => element.getBoundingClientRect().top);
  await expect.poll(promptTop).toBeCloseTo(72, 0);
  let markdown = "";
  for (let section = 1; section <= 4; section++) {
    markdown += `## Section ${section}\n\n${"A paragraph with **bold** and _italic_ text.\n\n".repeat(8)}- One\n- Two\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n\`\`\`js\nconsole.log("Example");\n\`\`\`\n\n`;
    await page.evaluate((text) => window.reactUiE2E.stream(text), markdown);
    await expect(response).toContainText(`Section ${section}`);
    await expect(response.getByRole("button")).toHaveCount(0);
    if (section <= 2) {
      await expect.poll(promptTop).toBeCloseTo(72, 0);
    }
    if (section === 2) {
      await page.getByRole("button", { name: "Latest", exact: true }).click();
    }
    if (section >= 2) await expect.poll(gap).toBeLessThan(3);
  }
  await scroll.hover();
  await page.mouse.wheel(0, -650);
  await expect(page.getByRole("button", { name: "Latest", exact: true })).toBeVisible();
  const readingPosition = await scroll.evaluate((element) => element.scrollTop);
  markdown += "## While reading\n\n" + "More streamed text.\n\n".repeat(12);
  await page.evaluate((text) => window.reactUiE2E.stream(text), markdown);
  await expect(response).toContainText("While reading");
  await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeCloseTo(readingPosition, 0);
  await page.getByRole("button", { name: "Latest", exact: true }).click();
  await expect.poll(gap).toBeLessThan(3);
  markdown += "## Final section\n\n" + "Final streamed text.\n\n".repeat(10);
  await page.evaluate((text) => window.reactUiE2E.stream(text), markdown);
  await expect(response).toContainText("Final section");
  await expect.poll(gap).toBeLessThan(3);
  let releaseImage!: () => void;
  const imageReady = new Promise<void>((resolve) => {
    releaseImage = resolve;
  });
  await page.route("**/react-ui-delayed-image.svg", async (route) => {
    await imageReady;
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="900"><rect width="400" height="900" fill="teal"/></svg>',
    });
  });
  markdown += "\n\n![Delayed layout](/react-ui-delayed-image.svg)\n\n";
  await page.evaluate((text) => window.reactUiE2E.stream(text), markdown);
  const image = response.getByRole("img", { name: "Delayed layout" });
  await expect(image).toHaveCount(1);
  releaseImage();
  await expect.poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalHeight)).toBe(900);
  await expect.poll(gap).toBeLessThan(3);
  await page.evaluate((text) => window.reactUiE2E.finish(text), markdown);
  await expect(input).toBeEnabled();
  await expect(
    response.getByRole("button", { name: "Copy to clipboard (Alt+click for raw markdown)", exact: true }),
  ).toHaveCount(1);
  await expect(response.getByRole("button", { name: "Copy table for Excel", exact: true })).toHaveCount(4);
  await expect(response.getByRole("button", { name: "Copy", exact: true })).toHaveCount(4);
  await expect.poll(gap).toBeLessThan(3);
  await page.setViewportSize({ width: 700, height: 550 });
  await expect.poll(gap).toBeLessThan(3);
  // Scrollbar/accessibility scrolling also pauses, then reaching the end resumes.
  await scroll.evaluate((element) => {
    element.scrollTop -= 300;
  });
  await expect(page.getByRole("button", { name: "Latest", exact: true })).toBeVisible();
  await scroll.hover();
  await page.mouse.wheel(0, 2000);
  await expect.poll(gap).toBeLessThan(3);
  // WebKit can update scrollTop before delivering the scroll event that
  // restores follow mode. Wait for the UI to observe reaching the end.
  await expect(page.getByRole("button", { name: "Latest", exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 650, height: 450 });
  await expect.poll(gap).toBeLessThan(3);
  await input.fill("Another question");
  await input.press("Enter");
  await expect.poll(promptTop).toBeCloseTo(72, 0);
  expect(errors).toEqual([]);
});

test("composer skill picker loads disabled skills with resources on follow-ups and after reload", async ({ page }) => {
  await open(page, "?composer");
  const input = page.getByRole("textbox", { name: "Chat message input" });
  const suggestions = page.getByRole("listbox", { name: "Skill suggestions" });
  await input.fill("/");
  await expect(suggestions.getByRole("option")).toHaveCount(3);
  await expect(suggestions.getByRole("option", { name: /draft-response/ })).toBeVisible();
  await expect(suggestions.getByRole("option", { name: /support:escalate/ })).toBeVisible();
  await expect(suggestions.getByRole("option", { name: /html-artifacts/ })).toHaveCount(0);
  await input.press("Escape");
  await expect(suggestions).toHaveCount(0);
  await expect(input).toHaveValue("/");
  expect(await page.evaluate(() => window.reactUiE2E.state().calls)).toBe(0);

  await input.fill("Please /draft then reply");
  for (let i = 0; i < " then reply".length; i++) await input.press("ArrowLeft");
  expect(
    await input.evaluate((el: HTMLTextAreaElement) => ({
      start: el.selectionStart,
      end: el.selectionEnd,
      focused: document.activeElement === el,
    })),
  ).toEqual({ start: 13, end: 13, focused: true });
  await expect(suggestions.getByRole("option", { name: /draft-response/ })).toBeVisible();
  await input.press("Tab");
  await expect(input).toHaveValue("Please  then reply");
  await expect(page.getByRole("button", { name: "Remove skill draft-response" })).toBeVisible();
  await page.getByRole("button", { name: "Remove skill draft-response" }).click();

  await input.fill("/draft");
  await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
  expect(await page.evaluate(() => window.reactUiE2E.state().calls)).toBe(0);
  await expect(suggestions).toBeVisible();
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(page.getByRole("button", { name: "Remove skill draft-response" })).toBeVisible();
  expect(await page.evaluate(() => window.reactUiE2E.state().calls)).toBe(0);
  await input.fill("Please reply");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  const state = await page.evaluate(() => window.reactUiE2E.state());
  expect(JSON.stringify(state.input.at(-1))).toContain("load_skill");
  expect(state.instructions).not.toContain("Follow the customer response template.");
  expect(await page.evaluate(() => localStorage.getItem("app_skills"))).toBeNull();
  await page.evaluate(() => window.reactUiE2E.callTool("load_skill", { name: "draft-response" }));
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
  expect(await page.evaluate(() => JSON.stringify(window.reactUiE2E.state().input))).toContain(
    "Follow the customer response template.",
  );
  expect(await page.evaluate(() => JSON.stringify(window.reactUiE2E.state().input))).toContain(
    "references/response.md",
  );
  await page.evaluate(() => window.reactUiE2E.finish("Reply ready"));
  await expect(page.getByText("Reply ready", { exact: true })).toBeVisible();
  await expect(page.getByTitle("Selected skill")).toHaveText("draft-response");
  await input.fill("Check the reply against the checklist");
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(3);
  await page.evaluate(() =>
    window.reactUiE2E.callTool("read_skill_resource", { skill: "draft-response", path: "references/response.md" }),
  );
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(4);
  expect(await page.evaluate(() => JSON.stringify(window.reactUiE2E.state().input))).toContain(
    "Follow the customer response template.",
  );
  expect(await page.evaluate(() => JSON.stringify(window.reactUiE2E.state().input))).toContain(
    "Response checklist: acknowledge, explain, resolve.",
  );
  await page.evaluate(() => window.reactUiE2E.finish("Checklist complete"));
  await expect(page.getByText("Checklist complete", { exact: true })).toBeVisible();
  await page.evaluate(() => window.reactUiE2E.flush());
  const id = new URL(page.url()).pathname.split("/").pop();
  await page.addInitScript(() => {
    const fixture = window as typeof window & { skillReadHeld: boolean; releaseSkillRead: () => void };
    const getFile = Object.getOwnPropertyDescriptor(FileSystemFileHandle.prototype, "getFile")!
      .value as FileSystemFileHandle["getFile"];
    const ready = new Promise<void>((resolve) => {
      fixture.releaseSkillRead = resolve;
    });
    FileSystemFileHandle.prototype.getFile = async function () {
      const file = await getFile.call(this);
      if (this.name === "SKILL.md" && document.querySelector('[aria-label="Chat message input"]')) {
        fixture.skillReadHeld = true;
        await ready;
      }
      return file;
    };
  });
  await page.goto(`/tests/browser/fixtures/react-ui.html?composer&chat=${id}`);
  await page.waitForFunction(() => (window as typeof window & { skillReadHeld: boolean }).skillReadHeld);
  await expect(input).toBeDisabled();
  await page.evaluate(() => (window as typeof window & { releaseSkillRead: () => void }).releaseSkillRead());
  await expect(input).toBeFocused();
  await input.fill("Use that checklist again");
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  await input.press("Enter");
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  await page.evaluate(() =>
    window.reactUiE2E.callTool("read_skill_resource", { skill: "draft-response", path: "references/response.md" }),
  );
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
  expect(await page.evaluate(() => JSON.stringify(window.reactUiE2E.state().input))).toContain(
    "Response checklist: acknowledge, explain, resolve.",
  );
  await page.evaluate(() =>
    window.reactUiE2E.callTool("execute_script", {
      path: "/skills/draft-response/scripts/check.js",
      language: "javascript",
    }),
  );
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(3);
  expect(await page.evaluate(() => JSON.stringify(window.reactUiE2E.state().input))).toContain(
    "Selected skill script ran",
  );
  await page.evaluate(() => window.reactUiE2E.finish("Review complete"));
  await expect(page.getByText("Review complete", { exact: true })).toBeVisible();
  await page.getByTitle("Edit message", { exact: true }).first().click();
  await page.getByRole("button", { name: "Remove skill draft-response" }).click();
  await page.getByTitle("Save & Submit", { exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(4);
  expect(await page.evaluate(() => window.reactUiE2E.state().instructions)).not.toContain("draft-response");
  await expect(page.getByTitle("Selected skill")).toHaveCount(0);
});

test("composer can send only a plugin skill without enabling the plugin", async ({ page }) => {
  await open(page, "?composer");
  const input = page.getByRole("textbox", { name: "Chat message input" });
  await input.fill("/support");
  await page.getByRole("option", { name: /support:escalate/ }).click();
  await expect(input).toHaveValue("");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  await page.evaluate(() => window.reactUiE2E.callTool("load_skill", { name: "support:escalate" }));
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(2);
  expect(await page.evaluate(() => JSON.stringify(window.reactUiE2E.state().input))).toContain(
    "Follow the escalation procedure.",
  );
  expect(await page.evaluate(() => localStorage.getItem("app_tools"))).not.toContain("plugin:support");
});

test("composer can send an attachment without typed text", async ({ page }) => {
  await open(page);
  const input = page.getByRole("textbox", { name: "Chat message input" });
  await expect(input).toBeVisible();
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles({
      name: "attachment-only.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("A document sent without a caption."),
    });
  const send = page.getByRole("button", { name: "Send message", exact: true });
  await expect(input).toHaveValue("");
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => page.evaluate(() => window.reactUiE2E.state().calls)).toBe(1);
  expect(await page.evaluate(() => JSON.stringify(window.reactUiE2E.state().input.at(-1)))).toContain(
    "/attachment-only.txt",
  );
  await page.evaluate(() => window.reactUiE2E.finish("Document received"));
  await expect(page.getByText("Document received", { exact: true })).toBeVisible();
  await expect(send).toHaveCount(0);
});

test("Canvas composes a song from a style and lyrics, plays it and restores it after reload", async ({ page }) => {
  test.setTimeout(60_000);
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() =>
    Object.defineProperty(window, "showSaveFilePicker", { value: undefined, configurable: true }),
  );
  const style = `Warm folk ballad ${Date.now()}`;
  await open(page, "?canvas&song");
  await page.getByRole("button", { name: "New creation" }).first().click();
  // The create page is on the stage as soon as Canvas opens.
  const dialog = page.getByRole("region", { name: "New song" });
  await expect(dialog).toBeVisible();
  // One kind of model needs no tabs. A music model takes text only: no references, aspect or image styles.
  await expect(dialog.getByRole("radiogroup", { name: "Create" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Reference", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("radiogroup", { name: "Aspect ratio" })).toHaveCount(0);
  await expect(dialog.getByRole("radio", { name: "Describe", exact: true })).toBeChecked();
  await expect(dialog.getByRole("textbox", { name: "Lyrics" })).toHaveCount(0);
  const generate = dialog.getByRole("button", { name: "Generate", exact: true });
  await expect(generate).toBeDisabled();

  const promptField = dialog.getByRole("textbox", { name: "Prompt" });
  const promptBox = dialog.getByRole("radiogroup", { name: "Song input" }).locator("..");
  await promptField.focus();
  await promptField.blur();
  const restingBorder = await promptBox.evaluate((element) => getComputedStyle(element).borderTopColor);
  const expectStableBorder = async (field: typeof promptField) => {
    await field.focus();
    await expect(field).toHaveCSS("border-top-width", "0px");
    await expect(field).toHaveCSS("outline-style", "none");
    await expect(promptBox).toHaveCSS("border-top-color", restingBorder);
  };
  await expectStableBorder(promptField);

  // Switching the mode swaps the fields without resizing the page.
  const height = () => dialog.evaluate((element: HTMLElement) => element.offsetHeight);
  const described = await height();
  await dialog.getByRole("radio", { name: "Instrumental", exact: true }).click();
  expect(await height()).toBe(described);
  await expectStableBorder(promptField);
  await dialog.getByRole("radio", { name: "Lyrics", exact: true }).click();
  expect(await height()).toBe(described);
  await expectStableBorder(dialog.getByRole("textbox", { name: "Style" }));
  const lyrics = dialog.getByRole("textbox", { name: "Lyrics" });
  await expectStableBorder(lyrics);
  await dialog.getByRole("button", { name: "[Verse]", exact: true }).click();
  await expect(lyrics).toHaveValue("[Verse]\n");
  await expect(lyrics).toBeFocused();
  await page.keyboard.type("Walking home");
  await dialog.getByRole("button", { name: "[Chorus]", exact: true }).click();
  await page.keyboard.type("We keep moving on");
  await expect(lyrics).toHaveValue("[Verse]\nWalking home\n\n[Chorus]\nWe keep moving on");
  // Lyrics alone are enough; the style is optional.
  await expect(generate).toBeEnabled();
  await dialog.getByRole("textbox", { name: "Style" }).fill(style);
  await dialog.getByRole("button", { name: "Lyria", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Duration/ }).hover();
  await page.getByRole("menuitemradio", { name: "2 min", exact: true }).click();
  await generate.click();

  const prompt = `${style}\n\nLength: about 2 minutes.\n\nLyrics:\n\n[Verse]\nWalking home\n\n[Chorus]\nWe keep moving on`;
  // Only the selected song mounts a player, also when an earlier run left songs in the library.
  const audio = page.locator("audio");
  await expect(audio).toHaveAttribute("aria-label", prompt);
  expect(await page.evaluate(() => window.reactUiE2E.state().songs)).toEqual([{ model: "lyria-3.5", prompt }]);
  await expect(page.getByText("We keep moving on", { exact: false }).first()).toBeVisible();

  // The waveform is the seek bar, with the decoded length as its range.
  const seek = page.getByRole("slider", { name: "Seek" });
  await expect(seek).toHaveAttribute("aria-valuemax", "1");
  await expect(seek).toHaveAttribute("aria-valuetext", "0:00 of 0:01");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.played.length)).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  await seek.focus();
  await page.keyboard.press("End");
  await expect(seek).toHaveAttribute("aria-valuenow", "1");
  await page.keyboard.press("Home");
  await expect(seek).toHaveAttribute("aria-valuenow", "0");

  const bytes = await audio.evaluate(async (element: HTMLAudioElement) =>
    Array.from(new Uint8Array(await (await fetch(element.src)).arrayBuffer())),
  );
  expect(bytes.length).toBeGreaterThan(1000);
  // Canvas reopens on its create page, with the song one click away in the strip.
  await page.reload();
  await expect(page.getByRole("region", { name: /^New / })).toBeVisible();
  await expect(audio).toHaveCount(0);
  await page.getByRole("option", { name: style }).getByRole("button").first().click();
  await expect(audio).toHaveAttribute("aria-label", prompt);
  await expect(page.getByRole("slider", { name: "Seek" })).toHaveAttribute("aria-valuemax", "1");
  const restored = await audio.evaluate(async (element: HTMLAudioElement) =>
    Array.from(new Uint8Array(await (await fetch(element.src)).arrayBuffer())),
  );
  expect(restored).toEqual(bytes);
  // The library tile shows the cover drawn from the stored waveform.
  const tile = page.getByRole("listbox", { name: "Images, videos and songs" }).getByRole("option", { selected: true });
  await expect(tile.locator("img")).toHaveAttribute("src", /^data:image\/svg\+xml;base64,/);
  await expect(tile.getByRole("button", { name: "Delete song", exact: true })).toBeAttached();

  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^warm-folk-ballad-.*\.mp3$/);
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks)).toEqual(Buffer.from(bytes));
});

test("Canvas keeps song controls in place while long lyrics scroll", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1024, height: 600 });
  await open(page, "?canvas&song");
  const create = page.getByRole("region", { name: "New song" });
  const player = page.getByRole("region", { name: "Song player" });
  const text = player.getByRole("region", { name: "Song text" });
  const seek = player.getByRole("slider", { name: "Seek" });
  const download = page.getByRole("button", { name: "Download", exact: true });
  const library = page.getByRole("listbox", { name: "Images, videos and songs" });
  await expect(library.getByRole("button", { name: "New creation" })).toHaveCSS(
    "border-top-style",
    browserName === "webkit" ? "dashed" : "solid",
  );
  const generate = async (lyrics: string) => {
    await create.getByRole("radio", { name: "Lyrics", exact: true }).click();
    await create.getByRole("textbox", { name: "Lyrics" }).fill(lyrics);
    await create.getByRole("button", { name: "Generate", exact: true }).click();
    await expect(text).toBeVisible();
  };
  const positions = () => Promise.all([seek.boundingBox(), download.boundingBox()]);

  await generate("A short song");
  await expect(seek).toBeInViewport();
  await expect(download).toBeInViewport();
  const shortPositions = await positions();
  await page.getByRole("button", { name: "New creation" }).first().click();
  await generate(Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of the song`).join("\n"));
  await expect(text).toContainText("Line 60 of the song");
  expect(await positions()).toEqual(shortPositions);
  await expect(player).toHaveCSS("border-radius", "0px");
  await expect(player).toHaveCSS("box-shadow", "none");
  const tile = library.getByRole("option", { selected: true });
  if (browserName === "webkit") await expect(tile).toHaveCSS("box-shadow", "none");
  else await expect(tile).not.toHaveCSS("box-shadow", "none");

  for (const viewport of [
    { width: 1024, height: 600 },
    { width: 390, height: 500 },
  ]) {
    await page.setViewportSize(viewport);
    await expect(seek).toBeInViewport();
    const before = await positions();
    const [waveform] = before;
    const stage = await player.boundingBox();
    const relativeCenter = (waveform!.y + waveform!.height / 2 - stage!.y) / stage!.height;
    expect(relativeCenter).toBeGreaterThan(0.35);
    expect(relativeCenter).toBeLessThan(0.6);
    await text.evaluate((element) => (element.scrollTop = 0));
    await text.hover();
    await page.mouse.wheel(0, 500);
    await expect.poll(() => text.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    expect(await positions()).toEqual(before);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  }
});

test("Canvas offers image, video and song as tabs, each with its own models", async ({ page }) => {
  await open(page, "?canvas&song&mixed");
  const dialog = page.getByRole("region", { name: /^New (image|video|song)$/ });
  const title = dialog.getByRole("heading");
  const tabs = dialog.getByRole("radiogroup", { name: "Create" });
  // The catalogue lists music, then video, then images; the page still opens on its first tab.
  await expect(title).toHaveText("New image");
  await expect(tabs.getByRole("radio")).toHaveText(["Image", "Video", "Song"]);
  await expect(tabs.getByRole("radio", { name: "Image", exact: true })).toBeChecked();
  const height = () => dialog.evaluate((element: HTMLElement) => element.offsetHeight);
  const imageHeight = await height();

  // The model menu lists this kind's models only, and shows them whole instead of scrolling.
  const images = ["Painter", "Flare", "Nano Banana", "MAI Image", "MAI Image Flash", "Flux", "Imagen", "DALL-E"];
  await dialog.getByRole("button", { name: "Painter", exact: true }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitemradio")).toHaveText(images);
  await menu.getByRole("menuitemradio", { name: "Flare", exact: true }).click();
  // Flare adds five option rows under the list, the tallest this menu gets.
  await dialog.getByRole("button", { name: "Flare", exact: true }).click();
  await expect(menu.getByRole("menuitem", { name: /^Complexity/ })).toBeInViewport({ ratio: 1 });
  const list = menu.locator(".overflow-y-auto").first();
  expect(await list.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
  // Picking a row closes the menu again.
  await menu.getByRole("menuitemradio", { name: "Flare", exact: true }).click();
  await expect(menu).toHaveCount(0);

  // Switching the kind swaps the form and the menu's models without resizing the page.
  await tabs.getByRole("radio", { name: "Song", exact: true }).click();
  await expect(title).toHaveText("New song");
  await expect(dialog.getByRole("radio", { name: "Describe", exact: true })).toBeChecked();
  await expect(dialog.getByRole("button", { name: "Reference", exact: true })).toHaveCount(0);
  expect(await height()).toBe(imageHeight);
  await dialog.getByRole("button", { name: "Lyria", exact: true }).click();
  await expect(menu.getByRole("menuitemradio")).toHaveText(["Lyria"]);
  await menu.getByRole("menuitemradio", { name: "Lyria", exact: true }).click();
  await expect(menu).toHaveCount(0);

  await tabs.getByRole("radio", { name: "Video", exact: true }).click();
  await expect(title).toHaveText("New video");
  await expect(dialog.getByRole("button", { name: "Omni", exact: true })).toBeVisible();
  await expect(dialog.getByRole("radio", { name: "Describe", exact: true })).toHaveCount(0);
  expect(await height()).toBe(imageHeight);

  // A tab comes back to the model chosen there.
  await tabs.getByRole("radio", { name: "Image", exact: true }).click();
  await expect(title).toHaveText("New image");
  await expect(dialog.getByRole("button", { name: "Flare", exact: true })).toBeVisible();
  await expect(dialog.getByRole("radiogroup", { name: "Aspect ratio" })).toBeVisible();
  expect(await height()).toBe(imageHeight);
});

test("Canvas generates video, downloads its bytes and restores playback after reload", async ({ page }) => {
  test.setTimeout(60_000);
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() =>
    Object.defineProperty(window, "showSaveFilePicker", { value: undefined, configurable: true }),
  );
  const prompt = `A fox running ${Date.now()}`;
  await open(page, "?canvas&video");
  await page.getByRole("button", { name: "New creation" }).first().click();
  await expect(page.getByRole("button", { name: "Omni", exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Prompt" }).fill(prompt);
  await expect(page.getByRole("button", { name: "Reference", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Omni", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Duration/ }).hover();
  await page.getByRole("menuitemradio", { name: "15s", exact: true }).click();
  await page.getByRole("button", { name: "Omni", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Resolution/ }).hover();
  await page.getByRole("menuitemradio", { name: /^720p/ }).click();
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  const video = page.locator(`video[aria-label="${prompt}"]`);
  await expect(video).toBeVisible();
  await video.evaluate((element: HTMLVideoElement) => element.play());
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThanOrEqual(2);
  await expect(page.locator(`canvas[aria-label="${prompt}"]`)).toHaveCount(0);
  expect(await page.evaluate(() => window.reactUiE2E.state().renders)).toEqual([
    { model: "gemini-omni-1.2-flash", prompt, options: { format: "mp4", durationSeconds: 15, resolution: "720p" } },
  ]);
  const bytes = await video.evaluate(async (element: HTMLVideoElement) =>
    Array.from(new Uint8Array(await (await fetch(element.src)).arrayBuffer())),
  );
  expect(bytes.length).toBeGreaterThan(100);
  await page.reload();
  await pickFromStrip(page, prompt);
  await expect(video).toBeVisible();
  await expect
    .poll(() => video.evaluate((element: HTMLVideoElement) => [element.videoWidth, element.videoHeight]))
    .toEqual([160, 90]);
  const restored = await video.evaluate(async (element: HTMLVideoElement) =>
    Array.from(new Uint8Array(await (await fetch(element.src)).arrayBuffer())),
  );
  expect(restored).toEqual(bytes);
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/\.mp4$/);
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks)).toEqual(Buffer.from(bytes));
});

test("Translate keeps its controls in the pane headers and only refinement under the result", async ({ page }) => {
  await page.route("**/config.json", (route) =>
    route.fulfill({
      json: {
        models: [],
        navigation: true,
        artifacts: {},
        tts: { model: "fixture-voice" },
        translator: {
          model: "fixture",
          providers: [
            { id: "deepl", name: "DeepL" },
            { id: "llm", name: "Language model" },
          ],
          files: [".pdf", ".docx"],
          languages: ["de", "en"],
          maxTextLength: 5000,
        },
      },
    }),
  );
  await page.route("**/api/v1/translate", (route) =>
    route.fulfill({ contentType: "text/plain", body: "Guten Morgen zusammen." }),
  );
  // German has a formal and an informal address, so the formality setting is offered.
  await page.addInitScript(() => localStorage.setItem("translate_preferences", JSON.stringify({ targetLang: "de" })));
  await page.goto("/tests/browser/fixtures/react-ui.html", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Translate", exact: true }).click();
  const edge = (locator: Locator, side: "top" | "bottom") =>
    locator.evaluate((element, which) => Math.round(element.getBoundingClientRect()[which]), side);

  // The source header offers a document where the static "Detect language" label was.
  const source = page.getByRole("region", { name: "Source text" });
  const input = source.getByRole("textbox", { name: "Text to translate" });
  await expect(page.getByText("Detect language")).toHaveCount(0);
  const attach = source.getByRole("button", { name: "Translate a document" });
  expect(await edge(attach, "bottom")).toBeLessThanOrEqual(await edge(input, "top"));
  const chooser = page.waitForEvent("filechooser");
  await attach.click();
  await chooser;

  await input.fill("Good morning everyone.");
  await input.press("ControlOrMeta+Enter");
  const translation = page.getByRole("region", { name: "Translation" });
  const result = translation.getByText("Guten Morgen zusammen.", { exact: true });
  await expect(result).toBeVisible();
  // The way to clear the text sits in that header too, without a character counter.
  expect(await edge(source.getByRole("button", { name: "Clear text" }), "bottom")).toBeLessThanOrEqual(
    await edge(input, "top"),
  );
  await expect(source.getByText(/\d+ \/ 5,000/)).toHaveCount(0);

  // Everything that acts on the translation is above it, on the language's row.
  const formality = translation.getByRole("button", { name: "Formality", exact: true });
  const copy = translation.getByRole("button", { name: /^Copy to clipboard/ });
  const above = [
    translation.getByRole("button", { name: "Target language" }),
    formality,
    translation.getByRole("button", { name: "Style", exact: true }),
    translation.getByRole("button", { name: "Play message", exact: true }),
    copy,
  ];
  for (const control of above) {
    await expect(control).toBeVisible();
    expect(await edge(control, "bottom")).toBeLessThanOrEqual(await edge(result, "top"));
  }
  // With room in the row, the language button names its translator in full.
  const translator = above[0].getByText("· DeepL", { exact: true });
  await expect(translator).toBeVisible();
  expect(await translator.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  // Under it there is only the field to refine it.
  const refine = translation.getByRole("textbox", { name: "Refine the translation" });
  expect(await edge(refine, "top")).toBeGreaterThanOrEqual(await edge(result, "bottom"));
  await expect(translation.getByRole("button")).toHaveCount(above.length + 1);

  // A pane too narrow for that row keeps formality and style at the bottom; copy stays on top.
  await input.blur();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(formality).toBeVisible();
  expect(await edge(formality, "top")).toBeGreaterThanOrEqual(await edge(result, "bottom"));
  expect(await edge(copy, "bottom")).toBeLessThanOrEqual(await edge(result, "top"));
  expect(await edge(attach, "bottom")).toBeLessThanOrEqual(await edge(input, "top"));
});

test("Translate offers formality where the language has it, explains each choice and remembers it", async ({
  page,
}) => {
  const rewrites = () => page.evaluate(() => window.reactUiE2E.state().rewrites);
  await page.route("**/config.json", (route) =>
    route.fulfill({
      json: {
        models: [],
        navigation: true,
        artifacts: {},
        translator: { model: "fixture", files: [], languages: ["de", "en"] },
      },
    }),
  );
  await page.route("**/api/v1/translate", (route) =>
    route.fulfill({ contentType: "text/plain", body: "Wie geht es dir?" }),
  );
  await page.addInitScript(() => localStorage.setItem("translate_preferences", JSON.stringify({ targetLang: "de" })));
  await page.goto("/tests/browser/fixtures/react-ui.html", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Translate", exact: true }).click();
  const input = page.getByRole("textbox", { name: "Text to translate" });
  await input.fill("How are you?");
  await input.press("ControlOrMeta+Enter");
  const translation = page.getByRole("region", { name: "Translation" });
  await expect(translation.getByText("Wie geht es dir?", { exact: true })).toBeVisible();
  // Nothing chosen: the translation is shown as the translator returned it, without a second request.
  expect(await rewrites()).toHaveLength(0);

  // The menu says what each choice means in German and marks the current one.
  await translation.getByRole("button", { name: "Formality", exact: true }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText([
    /^Automatic\s*Follows the original text$/,
    /^Formal\s*Addresses the reader as “Sie”$/,
    /^Informal\s*Addresses the reader as “du”$/,
  ]);
  await expect(menu.locator(".font-semibold")).toHaveText("Automatic");
  await menu.getByRole("menuitem", { name: /^Formal/ }).click();
  await expect(translation.getByText("Wie geht es Ihnen?", { exact: true })).toBeVisible();
  expect(await rewrites()).toEqual([[expect.stringContaining("address the reader as “Sie” throughout")]]);
  // The button now shows the choice instead of the setting's name.
  const formal = translation.getByRole("button", { name: "Formal", exact: true });
  await expect(formal).toBeVisible();
  await formal.click();
  await expect(menu.locator(".font-semibold")).toHaveText("Formal");
  await page.keyboard.press("Escape");

  await translation.getByRole("button", { name: "Style", exact: true }).click();
  await expect(menu.getByRole("menuitem")).toHaveText([
    /^Automatic\s*Keeps the style of the original$/,
    /^Simple\s*Short sentences and everyday words$/,
    /^Business\s*Polished and professional$/,
    /^Academic\s*Objective and precise$/,
    /^Casual\s*Relaxed and conversational$/,
  ]);
  await page.keyboard.press("Escape");

  // English has no formal and informal address: the control goes away and nothing is rewritten.
  await translation.getByRole("button", { name: "Target language" }).click();
  await page.getByRole("option", { name: /^English/ }).click();
  await expect(translation.getByText("Wie geht es dir?", { exact: true })).toBeVisible();
  await expect(translation.getByRole("button", { name: "Style", exact: true })).toBeVisible();
  await expect(formal).toHaveCount(0);
  await expect(translation.getByRole("button", { name: "Formality", exact: true })).toHaveCount(0);
  expect(await rewrites()).toHaveLength(1);

  // Back in German the choice is still there, and it is kept for the next visit.
  await translation.getByRole("button", { name: "Target language" }).click();
  await page.getByRole("option", { name: /^German/ }).click();
  await expect(translation.getByText("Wie geht es Ihnen?", { exact: true })).toBeVisible();
  await expect(formal).toBeVisible();
  expect(await rewrites()).toHaveLength(2);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("translate_preferences") ?? "{}"))).toMatchObject({
    targetLang: "de",
    formality: "formal",
  });
});
