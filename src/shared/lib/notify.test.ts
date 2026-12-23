import { beforeEach, expect, it, vi } from "vitest";

const { toast } = vi.hoisted(() => ({ toast: { error: vi.fn(), dismiss: vi.fn(), loading: vi.fn() } }));
vi.mock("sonner", () => ({ toast }));

import { notify } from "./notify";

beforeEach(() => toast.error.mockClear());

it("keeps the failed operation in the error for a read or write outside the queue", () => {
  const broken = new DOMException("State changed", "InvalidStateError");
  notify.error("Couldn't export data", broken);
  expect(toast.error).toHaveBeenCalledWith("Couldn't export data", { description: "State changed" });
});

it("keeps one save notice through the retry and dismisses it after recovery", () => {
  const retry = vi.fn();
  notify.pendingSaves(retry);
  const [, options] = toast.error.mock.calls[0];
  expect(options).toMatchObject({ duration: Infinity, action: { label: "Retry saving" } });
  const event = { preventDefault: vi.fn() };
  options.action.onClick(event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(retry).toHaveBeenCalledOnce();

  notify.retryingSaves();
  expect(toast.loading).toHaveBeenCalledWith("Retrying saves…", expect.objectContaining({ id: options.id }));
  notify.dismissSaveNotice();
  expect(toast.dismiss).toHaveBeenCalledWith(options.id);
});
