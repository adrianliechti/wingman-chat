// This worker only handles clicks on notifications from an open Wingman tab.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(`/chat/${encodeURIComponent(event.notification.data.chatId)}`, self.location.origin);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const chat = windows.find((client) => new URL(client.url).pathname === url.pathname);
      return chat ? chat.focus() : self.clients.openWindow(url.href);
    }),
  );
});
