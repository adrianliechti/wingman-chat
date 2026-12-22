// WindowClient.url can still be the URL from the initial page load after
// in-app navigation. Ask each tab for its live route, including message links.
function currentPath(client) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const finish = (path) => {
      clearTimeout(timer);
      port1.close();
      port2.close();
      resolve(path);
    };
    // Frozen tabs and older app versions may never answer.
    const timer = setTimeout(() => finish(null), 750);
    port1.onmessage = (event) => finish(typeof event.data === "string" ? event.data : null);
    port1.onmessageerror = () => finish(null);
    try {
      client.postMessage({ type: "reply-notifications/current-path" }, [port2]);
    } catch {
      finish(null);
    }
  });
}

async function openReply(chatId) {
  const path = `/chat/${encodeURIComponent(chatId)}`;
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const tabs = windows.filter((client) => client.frameType !== "nested");
  try {
    const chat = await Promise.any(
      tabs.map(async (client) => {
        const current = await currentPath(client);
        if (current !== path && !current?.startsWith(`${path}/`)) throw new Error("Chat not open in this tab");
        return client;
      }),
    );
    return await chat.focus();
  } catch {
    // No matching tab responded, or it closed before we could focus it.
    return self.clients.openWindow(new URL(path, self.location.origin).href);
  }
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openReply(event.notification.data.chatId));
});
