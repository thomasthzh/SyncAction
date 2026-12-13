import { defineConfig } from "wxt";

const DEFAULT_SERVER_ORIGIN = "https://syncaction.thomasthzh.top";
const serverOrigin = process.env.WXT_PUBLIC_SERVER_URL ?? DEFAULT_SERVER_ORIGIN;

export default defineConfig({
  imports: false,
  manifestVersion: 3,
  outDirTemplate: "{{browser}}-mv{{manifestVersion}}{{modeSuffix}}",
  manifest: {
    name: "SyncAction Slim",
    description: "Lightweight multiplayer co-watch workspace for Chrome and Edge.",
    minimum_chrome_version: "116",
    permissions: ["alarms", "scripting", "storage", "tabs", "tabGroups", "sidePanel"],
    host_permissions: [`${new URL(serverOrigin).origin}/*`],
    optional_host_permissions: ["http://*/*", "https://*/*"],
    icons: {
      16: "icon-16.png",
      32: "icon-32.png",
      48: "icon-48.png",
      128: "icon-128.png",
    },
    action: {
      default_title: "SyncAction Slim",
      default_icon: {
        16: "icon-16.png",
        32: "icon-32.png",
        48: "icon-48.png",
        128: "icon-128.png",
      },
    },
    commands: {
      "toggle-danmaku-input": {
        suggested_key: { default: "Alt+T" },
        description: "Toggle danmaku input overlay",
      },
      "toggle-page-pen": {
        suggested_key: { default: "Alt+P" },
        description: "Toggle lightweight page pen overlay",
      },
    },
  },
});
