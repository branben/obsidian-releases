import { App, PluginSettingTab, Setting, Notice } from "obsidian";
import OmnirouteSyncPlugin from "./main";
import { DEFAULT_FILTER_CONFIG, FilterConfig } from "./filter";
import { DEFAULT_DEBUG_CONFIG, DebugConfig } from "./logger";

export interface OmnirouteSyncSettings {
  port: number;
  desktopTailscaleIP: string;
  autoDiscovery: boolean;
  autoStart: boolean;
  authToken: string;
  syncOnSave: boolean;
  connectionTimeout: number;
  syncIntervalSeconds: number;
  filterConfig: FilterConfig;
  debugConfig: DebugConfig;
}

export const DEFAULT_SETTINGS: OmnirouteSyncSettings = {
  port: 27781,
  desktopTailscaleIP: "",
  autoDiscovery: true,
  autoStart: true,
  authToken: "",
  syncOnSave: true,
  connectionTimeout: 5000,
  syncIntervalSeconds: 30,
  filterConfig: DEFAULT_FILTER_CONFIG,
  debugConfig: DEFAULT_DEBUG_CONFIG,
};

export class OmnirouteSyncSettingTab extends PluginSettingTab {
  plugin: OmnirouteSyncPlugin;

  constructor(app: App, plugin: OmnirouteSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "OmniRoute Sync Settings" });

    containerEl.createEl("h3", { text: "Server (Desktop)" });

    new Setting(containerEl)
      .setName("Server Port")
      .setDesc("Port for the vault HTTP API server (requires restart)")
      .addText((text) =>
        text
          .setPlaceholder("27781")
          .setValue(String(this.plugin.settings.port))
          .onChange(async (value) => {
            const port = parseInt(value, 10);
            if (!isNaN(port) && port > 0 && port <= 65535) {
              this.plugin.settings.port = port;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Auto-start server")
      .setDesc("Automatically start the HTTP server on plugin load (desktop only)")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoStart)
          .onChange(async (value) => {
            this.plugin.settings.autoStart = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Auth Token")
      .setDesc("Optional bearer token for API authentication (leave empty to disable)")
      .addText((text) =>
        text
          .setPlaceholder("optional-secret-token")
          .setValue(this.plugin.settings.authToken)
          .onChange(async (value) => {
            this.plugin.settings.authToken = value.trim();
            await this.plugin.saveSettings();
          })
      );

    containerEl.createEl("h3", { text: "Client (Mobile)" });

    new Setting(containerEl)
      .setName("Desktop address")
      .setDesc("Tailscale MagicDNS name, IP (100.x.y.z), or URL of your desktop")
      .addText((text) =>
        text
          .setPlaceholder("my-macbook.ts.net or 100.x.y.z")
          .setValue(this.plugin.settings.desktopTailscaleIP)
          .onChange(async (value) => {
            this.plugin.settings.desktopTailscaleIP = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Auto-discovery")
      .setDesc("Automatically find your desktop on Tailscale by device name or URL")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoDiscovery)
          .onChange(async (value) => {
            this.plugin.settings.autoDiscovery = value;
            await this.plugin.saveSettings();
          })
      );

    if (this.plugin.isMobilePlatform()) {
      new Setting(containerEl)
        .setName("Discover now")
        .setDesc("Search for your desktop on the Tailscale network")
        .addButton((btn) =>
          btn
            .setButtonText("🔍 Discover")
            .setCta()
            .onClick(async () => {
              btn.setButtonText("Searching...");
              btn.setDisabled(true);
              await this.plugin.discoverDesktop();
              this.display();
            })
        );
    }

    new Setting(containerEl)
      .setName("Connection timeout (ms)")
      .setDesc("Timeout for requests to the desktop server")
      .addText((text) =>
        text
          .setPlaceholder("5000")
          .setValue(String(this.plugin.settings.connectionTimeout))
          .onChange(async (value) => {
            const timeout = parseInt(value, 10);
            if (!isNaN(timeout) && timeout > 0) {
              this.plugin.settings.connectionTimeout = timeout;
              await this.plugin.saveSettings();
            }
          })
      );

    containerEl.createEl("h3", { text: "Sync" });

    new Setting(containerEl)
      .setName("Sync on save")
      .setDesc("Automatically push files when saved locally (mobile only)")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.syncOnSave)
          .onChange(async (value) => {
            this.plugin.settings.syncOnSave = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Background sync interval (seconds)")
      .setDesc("How often to sync on mobile. Set to 0 to disable background sync")
      .addText((text) =>
        text
          .setPlaceholder("30")
          .setValue(String(this.plugin.settings.syncIntervalSeconds))
          .onChange(async (value) => {
            const seconds = parseInt(value, 10);
            if (!isNaN(seconds) && seconds >= 0) {
              this.plugin.settings.syncIntervalSeconds = seconds;
              await this.plugin.saveSettings();
            }
          })
      );

    containerEl.createEl("h3", { text: "Filter" });

    new Setting(containerEl)
      .setName("Exclude tags")
      .setDesc("Comma-separated tags to exclude from sync (e.g. private,personal,draft)")
      .addText((text) =>
        text
          .setPlaceholder("private,personal,draft")
          .setValue(this.plugin.settings.filterConfig.excludeTags.join(", "))
          .onChange(async (value) => {
            this.plugin.settings.filterConfig.excludeTags = value.split(",").map((s) => s.trim()).filter(Boolean);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Minimum backlinks")
      .setDesc("Only sync notes with at least this many inbound [[links]] (0 = sync all)")
      .addText((text) =>
        text
          .setPlaceholder("0")
          .setValue(String(this.plugin.settings.filterConfig.minBacklinks))
          .onChange(async (value) => {
            const n = parseInt(value, 10);
            if (!isNaN(n) && n >= 0) {
              this.plugin.settings.filterConfig.minBacklinks = n;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Include private notes")
      .setDesc("Sync notes tagged private or with private: true in frontmatter")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.filterConfig.includePrivate)
          .onChange(async (value) => {
            this.plugin.settings.filterConfig.includePrivate = value;
            await this.plugin.saveSettings();
          })
      );

    const conflicts = this.plugin.getConflicts();
    if (conflicts.length > 0) {
      containerEl.createEl("h3", { text: `Conflicts (${conflicts.length})` });
      containerEl.createEl("p", {
        text: "These files have conflicting edits on both devices. Choose which version to keep.",
      });

      for (const conflict of conflicts) {
        const conflictSetting = new Setting(containerEl)
          .setName(conflict.path)
          .setDesc(`Conflict: ${conflict.conflictPath}`);

        conflictSetting.addButton((btn) =>
          btn
            .setButtonText("Keep local")
            .onClick(async () => {
              await this.plugin.resolveConflict(conflict.conflictPath, "local");
              this.display();
            })
        );

        conflictSetting.addButton((btn) =>
          btn
            .setButtonText("Keep remote")
            .onClick(async () => {
              await this.plugin.resolveConflict(conflict.conflictPath, "remote");
              this.display();
            })
        );

        conflictSetting.addButton((btn) =>
          btn
            .setButtonText("Keep both")
            .onClick(async () => {
              await this.plugin.resolveConflict(conflict.conflictPath, "keep-both");
              this.display();
            })
        );
      }
    }

    containerEl.createEl("h3", { text: "Status" });

    const statusEl = containerEl.createDiv({ cls: "omniroute-status" });
    const isServerRunning = this.plugin.isServerRunning();
    const isMobile = this.plugin.isMobilePlatform();

    statusEl.createEl("p", {
      text: `Platform: ${isMobile ? "Mobile" : "Desktop"}`,
    });

    if (!isMobile) {
      statusEl.createEl("p", {
        text: `Server: ${isServerRunning ? "Running" : "Stopped"}`,
      });
      if (isServerRunning) {
        statusEl.createEl("p", {
          text: `Listening on port ${this.plugin.settings.port}`,
        });
      }
    } else {
      statusEl.createEl("p", {
        text: `Desktop: ${this.plugin.settings.desktopTailscaleIP || "Not configured"}`,
      });
      statusEl.createEl("p", {
        text: `Background sync: ${this.plugin.settings.syncIntervalSeconds > 0 ? `every ${this.plugin.settings.syncIntervalSeconds}s` : "disabled"}`,
      });
      if (conflicts.length > 0) {
        statusEl.createEl("p", {
          text: `⚠️ ${conflicts.length} unresolved conflict${conflicts.length > 1 ? "s" : ""}`,
        });
      }
    }

    const syncStatus = this.plugin.getLastSyncStatus();
    if (syncStatus) {
      statusEl.createEl("p", {
        text: `Last sync: ${syncStatus}`,
      });
    }

    containerEl.createEl("h3", { text: "Debug" });

    new Setting(containerEl)
      .setName("Debug mode")
      .setDesc("Enable detailed logging and conflict file creation")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.debugConfig.enabled)
          .onChange(async (value) => {
            this.plugin.settings.debugConfig.enabled = value;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (this.plugin.settings.debugConfig.enabled) {
      new Setting(containerEl)
        .setName("Log sync operations")
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.debugConfig.logSync)
            .onChange(async (value) => {
              this.plugin.settings.debugConfig.logSync = value;
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Log push operations")
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.debugConfig.logPush)
            .onChange(async (value) => {
              this.plugin.settings.debugConfig.logPush = value;
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Log pull operations")
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.debugConfig.logPull)
            .onChange(async (value) => {
              this.plugin.settings.debugConfig.logPull = value;
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Log conflicts")
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.debugConfig.logConflicts)
            .onChange(async (value) => {
              this.plugin.settings.debugConfig.logConflicts = value;
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Log filter decisions")
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.debugConfig.logFilter)
            .onChange(async (value) => {
              this.plugin.settings.debugConfig.logFilter = value;
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Create conflict files")
        .setDesc("Save .conflict.md files when same-mtime edits detected")
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.settings.debugConfig.createConflictFiles)
            .onChange(async (value) => {
              this.plugin.settings.debugConfig.createConflictFiles = value;
              await this.plugin.saveSettings();
            })
        );

      const logEl = containerEl.createDiv({ cls: "omniroute-log-viewer" });
      logEl.createEl("h4", { text: "Recent Log Entries" });
      const logText = logEl.createEl("pre", {
        cls: "omniroute-log-text",
        text: "No log entries yet. Run a sync to see activity.",
      });
      logEl.createEl("button", { text: "Refresh" }).addEventListener("click", () => {
        const entries = this.plugin.getLogger().getFormatted(undefined, 30);
        logText.setText(entries.length > 0 ? entries.join("\n") : "No log entries.");
      });
      logEl.createEl("button", { text: "Clear" }).addEventListener("click", () => {
        this.plugin.getLogger().clear();
        logText.setText("Log cleared.");
      });
      logEl.createEl("button", { text: "Export" }).addEventListener("click", () => {
        const exportData = this.plugin.getLogger().export();
        navigator.clipboard.writeText(exportData);
        new Notice("Log copied to clipboard");
      });
    }
  }
}
