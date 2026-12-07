// Makes the app shell available offline. Network first, so a new build is
// picked up as soon as there is a connection. Nothing from the keykeeper is
// cached: this only handles same-origin GETs.

const CACHE = "djinn-shell-v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE).then((cache) => cache.put(event.request, copy)));
        }
        return response;
      })
      .catch(() => caches.match(event.request).then((hit) => hit ?? Response.error())),
  );
});

// A ping from the keykeeper: the Djinni has written. It carries nothing, so
// the line shown is fixed; the message is read by opening the app.
self.addEventListener("push", (event) => {
  event.waitUntil(self.registration.showNotification("Djinn", { body: "Your Djinni has something for you.", tag: "djinn", icon: "/icon.svg" }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((open) => (open.length ? open[0].focus() : self.clients.openWindow("/"))),
  );
});
