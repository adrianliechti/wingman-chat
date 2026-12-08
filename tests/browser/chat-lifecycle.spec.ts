import { expect, test, type Page } from "@playwright/test";

async function open(page: Page, query = "") {
  await page.route("**/config.json", (route) => route.fulfill({ json: { models: [] } }));
  await page.goto(`/tests/browser/fixtures/chat-lifecycle.html${query}`);
  await page.waitForFunction(() => window.chatE2E?.state().ready);
}

test("a gateway rate limit retains its advertised delay through native chat and OPFS reload", async ({ page }) => {
  let requests = 0;
  await page.route("**/api/v1/responses", (route) => {
    requests++;
    return route.fulfill({
      status: 429,
      headers: { "retry-after-ms": "1250" },
      json: { error: { code: "rate_limit_exceeded", message: "Throttled" } },
    });
  });
  await open(page, "?gateway");
  await page.evaluate(() => window.chatE2E.send("Try this request"));
  const error = { code: "RATE_LIMIT_ERROR", message: "Rate limit exceeded. Try again in 2 seconds." };
  await expect.poll(() => page.evaluate(() => window.chatE2E.state().messages.at(-1)?.metadata?.error)).toEqual(error);
  // The existing provider SDK already retries HTTP rate limits twice.
  expect(requests).toBe(3);
  const id = await page.evaluate(() => window.chatE2E.state().chatId!);
  await page.evaluate(() => window.chatE2E.flush());
  await page.reload();
  await page.waitForFunction(() => window.chatE2E?.state().ready);
  await page.evaluate((id) => window.chatE2E.select(id), id);
  await expect.poll(() => page.evaluate(() => window.chatE2E.state().messages.at(-1)?.metadata?.error)).toEqual(error);
  expect(requests).toBe(3);
});

test("a native question survives reload and resumes from the saved tool call", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.chatE2E.send("Help me choose"));
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 1);
  await page.evaluate(() =>
    window.chatE2E.callTool(0, "ask_questions", {
      questions: [{ id: "destination", label: "Which destination?", type: "text", required: true }],
    }),
  );
  await expect(page.getByLabel("Which destination?", { exact: false })).toBeVisible();
  const id = await page.evaluate(() => window.chatE2E.state().chatId!);
  // Switching views disposes the old native client. Its cleanup must retain
  // the saved interrupt until the user answers it or explicitly presses Stop.
  await page.evaluate(() => window.chatE2E.select(null));
  await expect(page.getByLabel("Agent requests")).toHaveCount(0);
  await page.evaluate((id) => window.chatE2E.select(id), id);
  await expect(page.getByLabel("Which destination?", { exact: false })).toBeVisible();
  await page.evaluate(() => window.chatE2E.flush());
  await page.reload();
  await page.waitForFunction(() => window.chatE2E?.state().ready);
  await page.evaluate((id) => window.chatE2E.select(id), id);
  await expect(page.getByLabel("Which destination?", { exact: false })).toBeVisible();
  expect(await page.evaluate(() => window.chatE2E.state().calls.length)).toBe(0);
  await page.getByLabel("Which destination?", { exact: false }).fill("Vaduz");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 1);
  expect(await page.evaluate(() => JSON.stringify(window.chatE2E.state().calls[0].input))).toContain("Vaduz");
  await page.evaluate(() => window.chatE2E.finish(0, "Destination selected"));
  await expect(page.getByTestId("messages")).toContainText("Destination selected");
  await expect(page.getByLabel("Agent requests")).toHaveCount(0);
});

test("native skill middleware loads browser resources and persists results across chat runs", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.setChatSkills(true));
  await page.evaluate(() => window.chatE2E.send("Build a report"));
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 1);
  const request = await page.evaluate(() => window.chatE2E.state().calls[0]);
  expect(request.instructions).toContain("fixture:reports");
  expect(request.tools).toContain("load_skill");
  expect(request.tools).toContain("read_skill_resource");
  await page.evaluate(() => window.chatE2E.callTool(0, "load_skill", { name: "fixture:reports" }));
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 2);
  expect(await page.evaluate(() => JSON.stringify(window.chatE2E.state().calls[1].input))).toContain(
    "Verify every report",
  );
  await page.evaluate(() =>
    window.chatE2E.callTool(1, "read_skill_resource", { skill: "fixture:reports", path: "scripts/check.py" }),
  );
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 3);
  expect(await page.evaluate(() => JSON.stringify(window.chatE2E.state().calls[2].input))).toContain(
    "print('verified')",
  );
  await page.evaluate(() => window.chatE2E.callTool(2, "load_skill", { name: "fixture:reports" }));
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 4);
  expect(await page.evaluate(() => JSON.stringify(window.chatE2E.state().calls[3].input))).toContain("already loaded");
  await page.evaluate(() => window.chatE2E.finish(3, "Verified report"));
  await expect(page.getByTestId("messages")).toContainText("Verified report");
  await page.evaluate(() => window.chatE2E.flush());
  const id = await page.evaluate(() => window.chatE2E.state().chatId!);
  expect(await page.evaluate(async (id) => JSON.stringify((await window.chatE2E.load(id)).messages), id)).toContain(
    "Verify every report",
  );

  await page.evaluate(() => window.chatE2E.send("Make another report"));
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 5);
  await page.evaluate(() => window.chatE2E.callTool(4, "load_skill", { name: "fixture:reports" }));
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 6);
  expect(await page.evaluate(() => JSON.stringify(window.chatE2E.state().calls[5].input.at(-1)))).toContain(
    "Verify every report",
  );
  await page.evaluate(() => window.chatE2E.finish(5, "Another verified report"));
  await expect(page.getByTestId("messages")).toContainText("Another verified report");
});

for (const existingChat of [false, true]) {
  test(`agent settings survive a missing catalog in ${existingChat ? "an existing" : "a new"} chat`, async ({
    page,
  }) => {
    await open(page);
    await page.evaluate(() =>
      window.chatE2E.setModel({
        id: "fixture",
        name: "Fixture",
        effort: "low",
        verbosity: "low",
        supportedEfforts: ["low", "high"],
      }),
    );
    await expect.poll(() => page.evaluate(() => window.chatE2E.state().model?.effort)).toBe("low");
    if (existingChat) {
      await page.evaluate(() => window.chatE2E.send("Before selecting the agent"));
      await page.waitForFunction(() => window.chatE2E.state().calls.length === 1);
      await page.evaluate(() => window.chatE2E.finish(0, "Draft updated. First answer"));
      await expect(page.getByTestId("messages")).toContainText("First answer");
    }
    await page.evaluate(() =>
      window.setChatAgent({
        id: "agent",
        name: "Agent",
        model: "fixture",
        effort: "high",
        verbosity: "high",
        skills: [],
        plugins: [],
        tools: [],
      }),
    );
    await expect
      .poll(() => page.evaluate(() => window.chatE2E.state().model))
      .toMatchObject({
        id: "fixture",
        effort: "high",
        verbosity: "high",
      });
    await page.evaluate(() => window.chatE2E.refreshModels([]));
    await expect
      .poll(() => page.evaluate(() => window.chatE2E.state().model))
      .toMatchObject({
        id: "fixture",
        effort: "high",
        verbosity: "high",
      });
    await page.evaluate(() => window.chatE2E.send("Use the agent settings"));
    const requestIndex = existingChat ? 1 : 0;
    await page.waitForFunction((index) => window.chatE2E.state().calls.length === index + 1, requestIndex);
    expect(await page.evaluate((index) => window.chatE2E.state().calls[index], requestIndex)).toMatchObject({
      model: "fixture",
      effort: "high",
      verbosity: "high",
    });
    await page.evaluate((index) => window.chatE2E.finish(index, "Agent answer"), requestIndex);
    await expect(page.getByTestId("messages")).toContainText("Agent answer");
    if (existingChat) {
      await page.evaluate(() => window.setChatAgent(null));
      await expect
        .poll(() => page.evaluate(() => window.chatE2E.state().model))
        .toMatchObject({
          effort: "low",
          verbosity: "low",
        });
    }
  });
}

test("an unavailable agent model does not apply its settings to a different cached model", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.chatE2E.setModel({ id: "fixture", name: "Fixture", effort: "low" }));
  await page.evaluate(() => window.chatE2E.refreshModels([]));
  await page.evaluate(() =>
    window.setChatAgent({
      id: "agent",
      name: "Agent",
      model: "other",
      effort: "high",
      skills: [],
      plugins: [],
      tools: [],
    }),
  );
  await expect
    .poll(() => page.evaluate(() => window.chatE2E.state().model))
    .toMatchObject({
      id: "fixture",
      effort: "low",
    });
});

test("streaming leaves list, action, and composer subscribers unchanged; queued sends retain fresh history", async ({
  page,
}) => {
  await open(page);
  await page.evaluate(() => window.chatE2E.send("First"));
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 1);
  await page.evaluate(() => window.chatE2E.stream(0, "Draft"));
  await expect(page.getByTestId("messages")).toContainText("Draft");
  const before = await page.evaluate(() => window.chatE2E.state().renders);
  await page.evaluate(() => window.chatE2E.stream(0, "Draft updated"));
  await expect(page.getByTestId("messages")).toContainText("Draft updated");
  expect(await page.evaluate(() => window.chatE2E.state().renders)).toEqual(before);
  await page.evaluate(() => {
    window.chatE2E.send("Second");
    window.chatE2E.send("Third");
  });
  await page.waitForFunction(() => window.chatE2E.state().queue.length === 2);
  await page.evaluate(() => window.chatE2E.finish(0, "Draft updated. First answer"));
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 2);
  const input = await page.evaluate(() => JSON.stringify(window.chatE2E.state().calls[1].input));
  expect(input).toContain("First answer");
  expect(input).toContain("Second");
  expect(input).toContain("Third");
  await page.evaluate(() => window.chatE2E.finish(1, "Done"));
  await expect(page.getByTestId("messages")).toContainText("Done");
});

test("stop discards queued sends, and late callbacks cannot overwrite a restarted run", async ({ page }) => {
  await open(page);
  await page.evaluate(() => window.chatE2E.send("First"));
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 1);
  await page.evaluate(() => window.chatE2E.stream(0, "Partial"));
  await expect(page.getByTestId("messages")).toContainText("Partial");
  await page.evaluate(() => window.chatE2E.send("Queued"));
  await page.waitForFunction(() => window.chatE2E.state().queue.length === 1);
  await page.evaluate(() => window.chatE2E.stop());
  expect(await page.evaluate(() => window.chatE2E.state().queue)).toEqual([]);
  await page.evaluate(() => window.chatE2E.send("New request"));
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 2);
  await page.evaluate(() => {
    window.chatE2E.stream(0, "Stale draft");
    window.chatE2E.finish(0, "Stale answer");
    window.chatE2E.finish(1, "Current answer");
  });
  await expect(page.getByTestId("messages")).toContainText("Current answer");
  await expect(page.getByTestId("messages")).not.toContainText("Stale");
  expect(await page.evaluate(() => window.chatE2E.state().calls[0].aborted)).toBe(true);
});

test("startup reads entries only, selection is race safe, and media stays deferred until visible", async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    await window.chatE2E.seed("first", [
      { type: "text", content: "search needle" },
      { type: "image", source: { type: "data", value: "YWJj", mimeType: "image/jpeg" } },
    ]);
    await window.chatE2E.seed("second", [{ type: "text", content: "Other chat" }]);
  });
  await page.reload();
  await page.waitForFunction(() => window.chatE2E?.state().ready);
  expect(await page.evaluate(() => window.chatE2E.state().reads.filter((path) => path.startsWith("chats/")))).toEqual([
    "chats/index.json",
  ]);
  expect(await page.evaluate(() => window.chatE2E.search("needle"))).toEqual(["first"]);
  expect(await page.evaluate(() => window.chatE2E.state().reads.some((path) => path.includes("/blobs/")))).toBe(false);
  await page.evaluate(() => {
    window.chatE2E.holdRead("first");
    window.chatE2E.select("first");
  });
  await page.waitForFunction(() => window.chatE2E.readHeld());
  expect(await page.evaluate(() => window.chatE2E.state().loading)).toBe(true);
  await page.evaluate(() => window.chatE2E.select("second"));
  await page.waitForFunction(() => window.chatE2E.state().loadedId === "second");
  await page.evaluate(() => window.chatE2E.releaseRead());
  await expect(page.getByTestId("messages")).toHaveText("Other chat");
  await page.evaluate(() => window.chatE2E.select("first"));
  await expect(page.getByTestId("messages")).toContainText("search needle");
  expect(await page.evaluate(() => window.chatE2E.state().reads.some((path) => path.includes("/blobs/")))).toBe(false);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect(page.getByTestId("attachment")).toBeVisible();
  expect(JSON.parse((await page.getByTestId("attachment").textContent())!)).toContainEqual(
    expect.objectContaining({ type: "image", source: { type: "data", value: "YWJj", mimeType: "image/jpeg" } }),
  );
  expect(await page.evaluate(() => JSON.stringify(window.chatE2E.state().messages))).toContain("blob:sha256-");
});

test("replacing or unmounting elicitation settles every pending promise", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    window.chatE2E.ask("first");
    window.chatE2E.ask("second");
  });
  await page.waitForFunction(() => window.chatE2E.state().results.length === 1);
  expect(await page.evaluate(() => window.chatE2E.state().results[0])).toEqual({
    id: "first",
    result: { action: "cancel" },
  });
  await page.evaluate(() => window.chatE2E.answer({ action: "accept", content: {} }));
  await page.waitForFunction(() => window.chatE2E.state().results.length === 2);
  await page.evaluate(() => window.chatE2E.ask("third"));
  await page.waitForFunction(() => window.chatE2E.state().pending === "third");
  await page.evaluate(() => window.chatE2E.unmount());
  expect(await page.evaluate(() => window.chatE2E.state().results.at(-1))).toEqual({
    id: "third",
    result: { action: "cancel" },
  });
});

test("a send delayed by loading is discarded if the user navigates to another chat", async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    await window.chatE2E.seed("first", [{ type: "text", content: "First history" }]);
    await window.chatE2E.seed("second", [{ type: "text", content: "Second history" }]);
  });
  await page.reload();
  await page.waitForFunction(() => window.chatE2E?.state().ready);
  await page.evaluate(() => {
    window.chatE2E.holdRead("first");
    window.chatE2E.select("first");
    window.chatE2E.send("Wait for me");
  });
  await page.waitForFunction(() => window.chatE2E.readHeld());
  await page.evaluate(() => window.chatE2E.select("second"));
  await page.waitForFunction(() => window.chatE2E.state().loadedId === "second");
  await page.evaluate(async () => {
    window.chatE2E.releaseRead();
    await window.chatE2E.load("first");
  });
  await page.evaluate(() => window.chatE2E.select("first"));
  await page.waitForFunction(() => window.chatE2E.state().loadedId === "first");
  const state = await page.evaluate(() => window.chatE2E.state());
  expect(state.queue).toEqual([]);
  expect(state.calls).toHaveLength(0);
});

for (const ending of ["finish", "stop", "error"] as const) {
  test(`server backup waits for streaming to ${ending} while local saves continue`, async ({ page }) => {
    let key: object | null = null;
    let revision = 0;
    let appends = 0;
    await page.route("**/config.json", (route) =>
      route.fulfill({ json: { models: [], backup: { provider: "onedrive" } } }),
    );
    await page.route(/\/api\/v1\/|\/me$/, (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/me")) return route.fulfill({ json: { id: "alice" } });
      if (path.endsWith("/keystore")) {
        if (request.method() === "GET")
          return key
            ? route.fulfill({ json: key, headers: { ETag: `"${revision}"` } })
            : route.fulfill({ status: 404 });
        key = request.postDataJSON();
        revision++;
        return route.fulfill({ status: 204, headers: { ETag: `"${revision}"` } });
      }
      if (path.endsWith("/events") && request.method() === "POST") {
        appends++;
        const frames = request.postData()!.split("\n").filter(Boolean);
        return route.fulfill({ json: { newSeq: Number(request.headers()["x-expected-seq"]) + frames.length } });
      }
      if (request.method() === "PUT" || request.method() === "DELETE")
        return route.fulfill({ status: 204, headers: { ETag: '"file"' } });
      return route.fulfill({ json: [] });
    });
    await page.goto("/tests/browser/fixtures/chat-lifecycle.html");
    await page.waitForFunction(() => window.chatE2E?.state().ready);
    await page.evaluate(() => window.chatE2E.enableBackups());
    await page.evaluate(() => window.chatE2E.send("Stream this response"));
    await page.waitForFunction(
      () =>
        window.chatE2E.state().calls.length > 0 ||
        window.chatE2E.state().messages.some((message) => message.metadata?.error),
    );
    const started = await page.evaluate(() => window.chatE2E.state());
    expect(started.messages.map((message) => message.metadata?.error)).toEqual(
      expect.not.arrayContaining([expect.any(Object)]),
    );
    expect(started.calls).toHaveLength(1);
    for (const text of ["First ", "First second ", "First second third "]) {
      await page.evaluate((text) => window.chatE2E.stream(0, text), text);
      await expect(page.getByTestId("messages")).toContainText(text.trim());
      await page.evaluate(() => window.chatE2E.flush());
      expect(appends).toBe(0);
    }
    if (ending === "finish") {
      await page.evaluate(() => window.chatE2E.finish(0, "First second third final answer"));
      await expect(page.getByTestId("messages")).toContainText("final answer");
    } else if (ending === "error") {
      await page.evaluate(() => window.chatE2E.fail(0, "stream failed"));
    } else {
      await page.evaluate(() => window.chatE2E.stop());
    }
    await expect.poll(() => appends).toBe(1);
    await page.evaluate(() => window.chatE2E.flush());
    expect(appends).toBe(1);
  });
}

test("a prompt sent while a backup pull lists the server stays visible during its run", async ({ page }) => {
  let key: object | null = null;
  let revision = 0;
  let releaseListing: (() => void) | undefined;
  let holdListing = true;
  await page.route("**/config.json", (route) =>
    route.fulfill({ json: { models: [], backup: { provider: "onedrive" } } }),
  );
  await page.route(/\/api\/v1\/|\/me$/, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/me")) return route.fulfill({ json: { id: "alice" } });
    if (path.endsWith("/keystore")) {
      if (request.method() === "GET")
        return key ? route.fulfill({ json: key, headers: { ETag: `"${revision}"` } }) : route.fulfill({ status: 404 });
      key = request.postDataJSON();
      revision++;
      return route.fulfill({ status: 204, headers: { ETag: `"${revision}"` } });
    }
    if (path.endsWith("/chats") && request.method() === "GET" && holdListing) {
      holdListing = false;
      await new Promise<void>((resolve) => (releaseListing = resolve));
      return route.fulfill({ json: [] });
    }
    if (path.endsWith("/events") && request.method() === "POST") {
      const frames = request.postData()!.split("\n").filter(Boolean);
      return route.fulfill({ json: { newSeq: Number(request.headers()["x-expected-seq"]) + frames.length } });
    }
    if (request.method() === "PUT" || request.method() === "DELETE")
      return route.fulfill({ status: 204, headers: { ETag: '"file"' } });
    return route.fulfill({ json: [] });
  });
  await page.goto("/tests/browser/fixtures/chat-lifecycle.html");
  await page.waitForFunction(() => window.chatE2E?.state().ready);
  await page.evaluate(() => window.chatE2E.enableBackups());
  await expect.poll(() => !!releaseListing).toBe(true);
  await page.evaluate(() => window.chatE2E.send("Keep my prompt"));
  await page.waitForFunction(() => window.chatE2E.state().calls.length === 1);
  await page.evaluate(() => window.chatE2E.flush());
  await expect(page.getByTestId("messages")).toContainText("Keep my prompt");
  const pulled = page.evaluate(() => window.chatE2E.pull());
  releaseListing!();
  await pulled;
  await page.evaluate(() => window.chatE2E.stream(0, "Streaming answer"));
  await expect(page.getByTestId("messages")).toContainText("Streaming answer");
  const state = await page.evaluate(() => window.chatE2E.state());
  expect(state.loadedId).toBe(state.chatId);
  expect(state.chats.map((chat) => chat.id)).toContain(state.chatId);
  await expect(page.getByTestId("messages")).toContainText("Keep my prompt");
});
