# system toast

A Herdr app `toast` replacement mod that routes Herdr notifications (agent alerts and mod `notify()` calls) to native OS notifications instead of in-app toast cards.

## How it works

- **macOS:** sends a native Notification Center banner via `/usr/bin/osascript` (`display notification`), using positional `argv` arguments to avoid shell or AppleScript interpolation. If `terminal-notifier` is installed (`brew install terminal-notifier`), it uses `terminal-notifier` automatically so clicking a notification activates Herdr and runs the notification's action (such as focusing the finished or blocked agent).
- **Linux:** sends a desktop notification via `notify-send`.
- **Audio:** leaves sounds to Herdr's own `settings.json` (`sounds.enabled`) so attention alerts do not double-play.
- Closes its Herdr toast overlay immediately so no in-app toast lingers.

## Check and install

```sh
herdr-app check mods/system-toast
cp -R mods/system-toast ~/.config/herdr-app/mods/system-toast
```

Then set `"toast": "system-toast"` at the root of your custom Herdr layout JSON (for example `~/.config/herdr-app/layouts/<name>.json`).

> Note: on macOS, the first notification sent via `osascript` may prompt you to allow notifications for **Script Editor** in System Settings → Notifications (or for **terminal-notifier** if installed).
