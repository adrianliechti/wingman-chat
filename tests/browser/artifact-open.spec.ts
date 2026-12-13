import { expect, test } from "@playwright/test";

for (const mobile of [false, true]) {
  test(`explicit opening displays the note and existing edits refresh it (mobile=${mobile})`, async ({ page }) => {
    if (mobile) await page.setViewportSize({ width: 390, height: 844 });
    await page.route("**/config.json", (route) => route.fulfill({ json: { artifacts: {}, models: [] } }));
    await page.goto("/tests/browser/fixtures/artifacts.html");
    await page.waitForFunction(() => window.artifactsE2E?.state().ready);
    const id = await page.evaluate(() => window.artifactsE2E.ensureChat());
    await expect.poll(() => page.evaluate(() => window.artifactsE2E.state().fsChatId)).toBe(id);
    await page.evaluate(
      (id) =>
        window.artifactsE2E.tool(
          "artifacts_edit",
          {
            edits: [{ path: "/note.md", old_string: "", new_string: "# Meeting note\n\nOriginal sentence.\n" }],
          },
          id,
        ),
      id,
    );
    await expect.poll(() => page.evaluate(() => window.artifactsE2E.state().drawer)).toBe(false);
    expect(
      await page.evaluate((id) => window.artifactsE2E.tool("artifacts_open", { path: "/note.md" }, id), id),
    ).toEqual([{ type: "text", content: "Opened artifact: /home/user/note.md." }]);
    const panel = page.getByRole("region", { name: "Artifact panel" });
    await expect(panel.getByRole("heading", { name: "Meeting note", exact: true })).toBeVisible();
    await expect(panel.getByText("Original sentence.", { exact: true })).toBeVisible();
    await page.evaluate(
      (id) =>
        window.artifactsE2E.tool(
          "artifacts_edit",
          {
            edits: [{ path: "/note.md", old_string: "Original sentence.", new_string: "Revised sentence." }],
          },
          id,
        ),
      id,
    );
    await expect(panel.getByText("Revised sentence.", { exact: true })).toBeVisible();
    await expect(panel.getByText("Original sentence.", { exact: true })).toHaveCount(0);
    if (mobile) {
      await panel.getByRole("button", { name: "Back to files" }).click();
      await expect(panel.getByRole("heading", { name: "Meeting note", exact: true })).toBeHidden();
      await page.evaluate((id) => window.artifactsE2E.tool("artifacts_open", { path: "/note.md" }, id), id);
      await expect(panel.getByText("Revised sentence.", { exact: true })).toBeVisible();
    }
    await page.getByRole("button", { name: "Toggle artifacts" }).click();
    await expect.poll(() => page.evaluate(() => window.artifactsE2E.state().drawer)).toBe(false);
  });
}
