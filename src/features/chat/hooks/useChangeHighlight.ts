import { useEffect, useRef, useSyncExternalStore } from "react";
import { changedRanges } from "@/shared/lib/textChanges";

const HIGHLIGHT = "chat-change";
const FADING = "chat-change-fade";
const SETTLE_MS = 150;
const SETTLE_MAX_MS = 1500;
const FADE_AT_MS = 6000;
const CLEAR_AT_MS = 7500;

const changedMessages = new Set<string>();
const listeners = new Set<() => void>();
let timers: number[] = [];

const supported = () => typeof Highlight !== "undefined" && !!CSS.highlights;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function markChanged(messageId: string) {
  if (changedMessages.has(messageId)) return;
  changedMessages.add(messageId);
  listeners.forEach((listener) => listener());
}

function clearHighlight() {
  timers.forEach((timer) => window.clearTimeout(timer));
  timers = [];
  CSS.highlights?.delete(HIGHLIGHT);
  CSS.highlights?.delete(FADING);
}

function flash(ranges: Range[]) {
  clearHighlight();
  CSS.highlights.set(HIGHLIGHT, new Highlight(...ranges));
  timers.push(
    window.setTimeout(() => {
      CSS.highlights.delete(HIGHLIGHT);
      CSS.highlights.set(FADING, new Highlight(...ranges));
    }, FADE_AT_MS),
    window.setTimeout(() => CSS.highlights.delete(FADING), CLEAR_AT_MS),
  );
}

/** Whether the reply `messageId` revised earlier text in this session, so its changes can be shown again. */
export function useHasChanges(messageId: string | undefined) {
  return useSyncExternalStore(subscribe, () => !!messageId && changedMessages.has(messageId));
}

export function showChanges(messageId: string) {
  if (!supported()) return;
  const turn = findTurn(document, messageId);
  if (!turn) return;
  const ranges = turn.ranges();
  if (ranges.length) flash(ranges);
}

// Compare only rendered message text. Activity rows and usage counts also change between turns.
const textParts = (message: HTMLElement) => Array.from(message.querySelectorAll<HTMLElement>("[data-message-text]"));

/** A reply and the earlier text it may revise: the previous turn's replies and the prompt. */
function findTurn(container: ParentNode, messageId?: string) {
  const all = Array.from(
    container.querySelectorAll<HTMLElement>(
      '[data-message-id][data-role="user"], [data-message-id][data-role="assistant"]',
    ),
  );
  const end = messageId ? all.findIndex((element) => element.dataset.messageId === messageId) : all.length - 1;
  if (end < 0) return null;
  const messages = all.slice(0, end + 1);
  const target = messages.at(-1);
  if (target?.dataset.role !== "assistant") return null;
  const prompt = messages.findLastIndex((element) => element.dataset.role === "user");
  if (prompt < 0) return null;
  const previousPrompt = messages.slice(0, prompt).findLastIndex((element) => element.dataset.role === "user");
  return {
    target,
    ranges: () =>
      changedRanges(
        {
          previous: messages.slice(previousPrompt + 1, prompt).flatMap(textParts),
          prompt: textParts(messages[prompt]),
        },
        textParts(target),
      ),
  };
}

/** Briefly highlights the words a just-finished reply changed in the text it revises. */
export function useChangeHighlight(container: HTMLElement | null, isResponding: boolean, resetKey: string) {
  const respondingIn = useRef<string | null>(null);

  useEffect(() => {
    if (isResponding) {
      respondingIn.current = resetKey;
      return;
    }
    const finished = respondingIn.current === resetKey;
    respondingIn.current = null;
    if (!finished || !container || !supported()) return;
    const turn = findTurn(container);
    if (!turn) return;

    let settle: number | undefined;
    const observer = new MutationObserver(() => {
      window.clearTimeout(settle);
      settle = window.setTimeout(show, SETTLE_MS);
    });
    const stop = () => {
      observer.disconnect();
      window.clearTimeout(settle);
      window.clearTimeout(maxSettle);
    };
    const show = () => {
      stop();
      const ranges = turn.ranges();
      if (!ranges.length) return;
      if (turn.target.dataset.messageId) markChanged(turn.target.dataset.messageId);
      flash(ranges);
    };
    observer.observe(turn.target, { childList: true, characterData: true, subtree: true });
    settle = window.setTimeout(show, SETTLE_MS);
    const maxSettle = window.setTimeout(show, SETTLE_MAX_MS);

    return () => {
      stop();
      clearHighlight();
    };
  }, [container, isResponding, resetKey]);
}
