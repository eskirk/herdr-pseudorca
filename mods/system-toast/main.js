// forwards Herdr notifications to native OS notifications and closes the toast overlay

import { View, div } from "gpui-kit";
import { appHome, checking, closeOverlay, exec, home, props, window } from "herdr";
import { buildSystemNotificationCommand } from "./model.js";

export default class SystemToast extends View {
  init(_cx) {
    if (checking() || this.sent) return;
    this.sent = true;
    const p = props() ?? {};
    const spec = buildSystemNotificationCommand(p, {
      platform: window()?.platform ?? "macos",
      appHomeDir: appHome() ?? "",
      homeDir: home() ?? "",
    });
    if (spec) {
      // exec spawns its OS thread immediately so it completes even after closeOverlay drops this view
      exec(spec.command, spec.args).catch(() => {});
    }
    if (p.overlay) closeOverlay(p.overlay);
  }

  render() {
    return div().size(0);
  }
}
