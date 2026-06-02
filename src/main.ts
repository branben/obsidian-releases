import { Plugin, Notice, TFile, TFolder, normalizePath } from "obsidian";
import { OmnirouteSyncSettings, DEFAULT_SETTINGS, OmnirouteSyncSettingTab } from "./settings";
import { VaultServer } from "./server";
import { VaultClient } from "./client";
import { computeSyncPriority, shouldSync, ensureParentFolders, parseFrontmatter } from "./filter";
import { PluginLogger, logger } from "./logger";

interface SyncManifestEntry {
  path: string;
  mtime: number;
  size: number;
}

interface ConflictInfo {
  path: string;
  conflictPath: string;
  detectedAt: number;
}

export default class OmnirouteSyncPlugin extends Plugin {
  declare settings: OmnirouteSyncSettings;
  private server: VaultServer | null = null;
  private client: VaultClient | null = null;
  private statusBarItem: HTMLElement | null = null;
  private isMobile = false;
  private syncInterval: ReturnType<typeof setInterval> | null = null;
  private localManifest: Map<string, SyncManifestEntry> = new Map();
  private syncInProgress = false;
  private lastSyncTime = 0;
  private lastSyncStatus = "";
  private conflicts: ConflictInfo[] = [];
  private syncIgnore = false;
  private saveDebounce: ReturnType<typeof setTimeout> | null = null;
  private discoverInterval: ReturnType<typeof setInterval> | null = null;
  private pluginLogger: PluginLogger = logger;
  private lastSyncResult = { ok: true, pulled: 0, pushed: 0, deleted: 0, conflicts: 0 };

  async onload(): Promise<void> {
    this.isMobile = (this.app as any).isMobile === true;
    await this.loadSettings();
    this.addSettingTab(new OmnirouteSyncSettingTab(this.app, this));
    this.statusBarItem = this.addStatusBarItem();
    this.updateStatusBar("loaded");
    if (this.isMobile) {
      this.setupMobile();
    } else {
      this.setupDesktop();
    }
    this.addCommand({ id: "omniroute-toggle-server", name: this.isMobile ? "Toggle connection" : "Toggle server", callback: () => this.toggleServer() });
    this.addCommand({ id: "omniroute-browse-remote", name: "Browse remote vault", callback: () => this.browseRemoteVault() });
    this.addCommand({ id: "omniroute-search-remote", name: "Search remote vault", callback: () => this.searchRemoteVault() });
    this.addCommand({ id: "omniroute-pull-file", name: "Pull file from remote", callback: () => this.pullFile() });
    this.addCommand({ id: "omniroute-push-file", name: "Push current file to remote", callback: () => this.pushCurrentFile() });
    this.addCommand({ id: "omniroute-test-connection", name: "Test connection to desktop", callback: () => this.testConnection() });
    this.addCommand({ id: "omniroute-sync-now", name: "Sync now", callback: () => this.syncNow() });
    this.addCommand({ id: "omniroute-discover", name: "Discover desktop on Tailscale", callback: () => this.discoverDesktop() });
    this.registerVaultEvents();
    (this.app.workspace as any).onLayoutReady(() => {
      if (this.isMobile) {
        this.buildLocalManifest().then(() => {
          if (this.settings.autoDiscovery && !this.settings.desktopTailscaleIP) {
            this.startAutoDiscovery();
          } else if (this.client) {
            this.startBackgroundSync();
          }
        });
      } else if (!this.isMobile) {
        this.buildLocalManifest();
      }
    });
  }

  onunload(): void {
    this.stopBackgroundSync();
    this.stopAutoDiscovery();
    if (this.server) { this.server.stop(); this.server = null; }
    this.client = null;
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.pluginLogger.setConfig(this.settings.debugConfig);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.pluginLogger.setConfig(this.settings.debugConfig);
  }

  isServerRunning(): boolean { return this.server?.isRunning() ?? false; }
  isMobilePlatform(): boolean { return this.isMobile; }
  getSyncInProgress(): boolean { return this.syncInProgress; }
  getLastSyncStatus(): string { return this.lastSyncStatus; }
  getConflicts(): ConflictInfo[] { return [...this.conflicts]; }
  getLogger(): PluginLogger { return this.pluginLogger; }

  private setupDesktop(): void { if (this.settings.autoStart) this.startServer(); }

  private setupMobile(): void {
    if (this.settings.desktopTailscaleIP) {
      this.initClient();
    } else if (this.settings.autoDiscovery) {
      new Notice("OmniRoute: Searching for desktop on Tailscale...");
      this.startAutoDiscovery();
    } else {
      new Notice("OmniRoute: Configure your desktop Tailscale IP in settings");
    }
  }

  private async startServer(): Promise<void> {
    if (this.server?.isRunning()) { new Notice("OmniRoute server is already running"); return; }
    const dataDir = (this.app.vault as any).configDir || "";
    this.server = new VaultServer({
      vault: this.app.vault, port: this.settings.port,
      authToken: this.settings.authToken,
      onLog: (msg: string) => console.log(`[OmniRoute Server] ${msg}`),
      dataDir,
      onSyncStatus: () => ({
        running: this.server !== null,
        uptime: this.server ? Date.now() - this.server["startTime"] : 0,
        port: this.settings.port,
        vaultName: this.app.vault.getName(),
        lastSync: this.lastSyncResult,
      }),
      onSyncTrigger: async () => { await this.syncNow(); return this.lastSyncResult; },
      onGetConflicts: () => this.conflicts,
    });
    try {
      await this.server.start();
      new Notice(`OmniRoute server started on port ${this.settings.port}`);
      this.updateStatusBar(`server :${this.settings.port}`);
    } catch (err: any) {
      new Notice(`OmniRoute server failed to start: ${err.message}`);
      this.updateStatusBar("server error");
    }
  }

  private async stopServer(): Promise<void> {
    if (!this.server) return;
    await this.server.stop();
    this.server = null;
    new Notice("OmniRoute server stopped");
    this.updateStatusBar("server stopped");
  }

  private toggleServer(): void {
    if (this.isMobile) {
      if (this.client) {
        this.client = null; this.stopBackgroundSync(); this.stopAutoDiscovery();
        new Notice("OmniRoute: disconnected from desktop"); this.updateStatusBar("disconnected");
      } else { this.setupMobile(); }
    } else {
      if (this.server?.isRunning()) { this.stopServer(); } else { this.startServer(); }
    }
  }

  private initClient(): void {
    const host = this.settings.desktopTailscaleIP;
    if (!host) { new Notice("OmniRoute: No desktop Tailscale IP configured"); return; }
    const baseUrl = host.includes("://") ? host : `http://${host}:${this.settings.port}`;
    this.client = new VaultClient({ baseUrl, authToken: this.settings.authToken, timeout: this.settings.connectionTimeout, onLog: (msg: string) => console.log(`[OmniRoute Client] ${msg}`) });
    this.client.testConnection().then((ok) => {
      if (ok) { new Notice("OmniRoute: connected to desktop"); this.updateStatusBar(`connected ${host}`); this.stopAutoDiscovery(); this.buildLocalManifest().then(() => this.startBackgroundSync()); }
      else { new Notice("OmniRoute: could not connect to desktop"); this.updateStatusBar("connection failed"); }
    }).catch((err: Error) => { new Notice(`OmniRoute: connection error - ${err.message}`); this.updateStatusBar("connection error"); });
  }

  private startAutoDiscovery(): void {
    if (!this.isMobile || this.discoverInterval) return;
    this.discoverDesktop();
    this.discoverInterval = setInterval(() => { if (this.client) { this.stopAutoDiscovery(); return; } this.discoverDesktop(); }, 10000);
  }

  private stopAutoDiscovery(): void { if (this.discoverInterval) { clearInterval(this.discoverInterval); this.discoverInterval = null; } }

  async discoverDesktop(): Promise<void> {
    if (!this.isMobile) return;
    const candidates = this.buildDiscoveryCandidates();
    if (candidates.length === 0) { new Notice("OmniRoute: Enter a device name or Tailscale IP in settings first"); return; }
    for (const url of candidates) {
      this.pluginLogger.debug("network", `Trying ${url}`);
      try {
        const client = new VaultClient({ baseUrl: url, authToken: this.settings.authToken, timeout: 3000, onLog: () => {} });
        const info = await client.discover(3000);
        if (info.service === "omniroute-sync") {
          this.settings.desktopTailscaleIP = url.replace(/^https?:\/\//, "").replace(/:\d+$/, "");
          await this.saveSettings();
          this.pluginLogger.info("network", `Discovered desktop at ${this.settings.desktopTailscaleIP}`);
          new Notice(`OmniRoute: Found "${info.vaultName}" at ${this.settings.desktopTailscaleIP}`);
          this.stopAutoDiscovery(); this.initClient(); return;
        }
      } catch { continue; }
    }
  }

  private buildDiscoveryCandidates(): string[] {
    const port = this.settings.port; const candidates: string[] = [];
    const host = this.settings.desktopTailscaleIP.trim();
    if (host) {
      if (host.includes("://")) { candidates.push(host); }
      else if (host.includes(".") && !host.startsWith("100.")) { candidates.push(`http://${host}:${port}`); candidates.push(`http://${host}.ts.net:${port}`); }
      else { candidates.push(`http://${host}:${port}`); }
    }
    return candidates;
  }

  private registerVaultEvents(): void {
    this.registerEvent(this.app.vault.on("modify", (file) => {
      if (file instanceof TFile) {
        this.updateLocalManifest(file);
        if (this.settings.syncOnSave && this.isMobile && this.client) {
          if (this.syncIgnore) return;
          if (this.saveDebounce) clearTimeout(this.saveDebounce);
          this.saveDebounce = setTimeout(() => { this.pushFile(file).catch((err: Error) => { this.pluginLogger.warn("push", `Push on save failed: ${err.message}`); }); }, 2000);
        } else if (this.settings.syncOnSave && !this.isMobile) { this.updateLocalManifest(file); }
      }
    }));
    this.registerEvent(this.app.vault.on("create", (file) => {
      if (file instanceof TFile) {
        this.updateLocalManifest(file);
        if (this.settings.syncOnSave && this.isMobile && this.client) {
          if (this.syncIgnore) return;
          this.pushFile(file).catch((err: Error) => { this.pluginLogger.warn("push", `Push on save failed: ${err.message}`); });
        } else if (this.settings.syncOnSave && !this.isMobile) { this.updateLocalManifest(file); }
      }
    }));
    this.registerEvent(this.app.vault.on("delete", (file) => { this.removeLocalManifest(file.path); if (!this.isMobile && this.server) this.server.addTombstone(file.path, this.getDeviceId()); }));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      this.removeLocalManifest(oldPath);
      if (file instanceof TFile) this.updateLocalManifest(file);
      if (!this.isMobile && this.server) this.server.addTombstone(oldPath, this.getDeviceId());
    }));
  }

  private async buildLocalManifest(): Promise<void> {
    const files = this.app.vault.getFiles();
    this.localManifest.clear();
    for (const file of files) { this.localManifest.set(file.path, { path: file.path, mtime: file.stat.mtime, size: file.stat.size }); }
  }

  private updateLocalManifest(file: TFile): void { this.localManifest.set(file.path, { path: file.path, mtime: file.stat.mtime, size: file.stat.size }); }
  private removeLocalManifest(path: string): void { this.localManifest.delete(path); }
  private getDeviceId(): string { return this.isMobile ? "mobile" : "desktop"; }

  private startBackgroundSync(): void {
    if (!this.isMobile || !this.client) return;
    this.stopBackgroundSync();
    const intervalMs = this.settings.syncIntervalSeconds * 1000;
    if (intervalMs <= 0) return;
    this.syncInterval = setInterval(() => { this.syncNow(); }, intervalMs);
    this.pluginLogger.info("sync", `Background sync every ${this.settings.syncIntervalSeconds}s`);
  }

  private stopBackgroundSync(): void { if (this.syncInterval) { clearInterval(this.syncInterval); this.syncInterval = null; } }

  async syncNow(): Promise<void> {
    if (!this.client || this.syncInProgress) return;
    this.syncInProgress = true;
    this.syncIgnore = true;
    this.updateStatusBar("syncing...");
    try {
      const config = this.settings.filterConfig;
      let wantedPaths: string[] = [];
      let totalServerFiles = 0;
      try {
        const metaResp = await this.client.getSyncMetadata();
        totalServerFiles = metaResp.files.length;
        this.pluginLogger.debug("filter", `Fetched metadata for ${metaResp.files.length} files`);
        const serverPaths = new Set(metaResp.files.map((f: any) => f.path));
        const scored = metaResp.files.map((f: any) => {
          const fm = f.tags?.length ? { tags: f.tags, private: f.tags.includes("private"), draft: f.tags.includes("draft") } : null;
          return { ...f, frontmatter: fm, syncPriority: computeSyncPriority(f.path, fm, f.wikilinks.length, f.backlinkCount) };
        });
        const serverFiltered = scored.filter((f: any) => shouldSync(f.frontmatter, f.backlinkCount, config));
        this.pluginLogger.info("filter", `Filter: ${serverFiltered.length} of ${metaResp.files.length} files pass`, { excludeTags: config.excludeTags });
        wantedPaths = serverFiltered.map((f: any) => f.path);
        for (const localPath of this.localManifest.keys()) {
          if (!serverPaths.has(localPath)) {
            const file = this.app.vault.getAbstractFileByPath(localPath);
            if (file instanceof TFile) {
              const content = await this.app.vault.read(file);
              const fm = parseFrontmatter(content);
              const tags = fm?.tags || [];
              const fmForCheck = tags.length ? { tags, private: tags.includes("private"), draft: tags.includes("draft") } : null;
              if (shouldSync(fmForCheck, 0, config)) wantedPaths.push(localPath);
            }
          }
        }
      } catch { wantedPaths = []; }
      const wantedPathsArr = wantedPaths.length > 0 ? wantedPaths : undefined;
      const localManifestArr = Array.from(this.localManifest.values());
      const pullResult = await this.client.syncPull(this.lastSyncTime, localManifestArr, wantedPathsArr);
      let pulled = 0, deleted = 0, newConflicts = 0;
      for (const ts of pullResult.deleted) {
        const local = this.app.vault.getAbstractFileByPath(ts.path);
        if (local) { await this.app.vault.delete(local); this.removeLocalManifest(ts.path); deleted++; }
      }
      for (const file of pullResult.files) {
        await ensureParentFolders(this.app.vault, file.path);
        const existing = this.app.vault.getAbstractFileByPath(file.path);
        if (existing instanceof TFile) { await this.app.vault.modify(existing, file.content); }
        else if (!(existing instanceof TFolder)) { await this.app.vault.create(file.path, file.content); }
        this.updateLocalManifest({ path: file.path, stat: { mtime: file.mtime, size: file.content.length, ctime: file.mtime }, basename: file.path.split("/").pop() || "", extension: file.path.split(".").pop() || "" } as TFile);
        pulled++;
      }
      this.pluginLogger.info("pull", `Pulled ${pulled} files, deleted ${deleted}`);
      // Push phase — merge pulled server mtimes into local manifest instead of re-scanning
      for (const file of pullResult.files) {
        this.localManifest.set(file.path, { path: file.path, mtime: file.mtime, size: file.content.length });
      }
      const prePushRemoteManifest = await this.client.getSyncManifest();
      const remoteMap = new Map(prePushRemoteManifest.files.filter((f: any) => !f.isFolder).map((f: any) => [f.path, f]));
      const pushFilter = wantedPathsArr ? new Set(wantedPathsArr) : null;
      const pushedFiles: Array<{ path: string; expectedMtime: number }> = [];
      for (const [localPath, local] of this.localManifest) {
        if (pushFilter && !pushFilter.has(localPath)) continue;
        const remote = remoteMap.get(localPath);
        if (!remote || local.mtime > remote.mtime) {
          const file = this.app.vault.getAbstractFileByPath(localPath);
          if (file instanceof TFile) {
            const content = await this.app.vault.read(file);
            const pushResult = await this.client.syncPush({ path: localPath, content, mtime: local.mtime, createConflictFiles: this.settings.debugConfig.enabled });
            if (pushResult.conflict) {
              newConflicts++;
              if (pushResult.conflictPath) this.conflicts.push({ path: localPath, conflictPath: pushResult.conflictPath, detectedAt: Date.now() });
              new Notice(`OmniRoute: conflict on ${localPath}`);
            } else if (pushResult.ok) {
              pushedFiles.push({ path: localPath, expectedMtime: pushResult.mtime });
            }
          }
        }
      }
      // Verify pushes
      let confirmed = 0, unconfirmed = 0;
      if (pushedFiles.length > 0) {
        try {
          const postPushManifest = await this.client.getSyncManifest();
          const postMap = new Map(postPushManifest.files.filter((f: any) => !f.isFolder).map((f: any) => [f.path, f]));
          for (const pf of pushedFiles) {
            const remote = postMap.get(pf.path);
            if (remote && remote.mtime === pf.expectedMtime) { confirmed++; }
            else {
              unconfirmed++;
              this.pluginLogger.warn("push", `Push unconfirmed: ${pf.path}`, { expectedMtime: pf.expectedMtime, remoteMtime: remote?.mtime ?? "missing" });
            }
          }
        } catch (err: any) {
          this.pluginLogger.warn("push", `Push verification failed: ${err.message}`);
          unconfirmed = pushedFiles.length;
        }
      }
      const pushed = confirmed;
      this.pluginLogger.info("push", `Push verified: ${confirmed} confirmed, ${unconfirmed} unconfirmed`);
      this.lastSyncResult = { ok: true, pulled, pushed: confirmed, deleted, conflicts: newConflicts };
      const totalChanges = pulled + pushed + deleted;
      if (totalChanges > 0 || newConflicts > 0 || unconfirmed > 0) {
        const parts: string[] = [];
        if (pulled > 0) parts.push(`↓${pulled}`);
        if (pushed > 0) parts.push(`↑${pushed}`);
        if (deleted > 0) parts.push(`✕${deleted}`);
        if (newConflicts > 0) parts.push(`!${newConflicts}`);
        if (unconfirmed > 0) parts.push(`⚠${unconfirmed}`);
        const verifyTag = unconfirmed > 0 ? " (unconfirmed)" : (pushed > 0 ? " ✓" : "");
        new Notice(`OmniRoute sync: ${parts.join(" ")}${verifyTag}`);
      } else {
        new Notice("OmniRoute: already up to date ✓");
      }
      this.lastSyncTime = Date.now();
      const verifyTag = unconfirmed > 0 ? " ⚠" : (pushed > 0 ? " ✓" : "");
      this.lastSyncStatus = `${new Date(this.lastSyncTime).toLocaleTimeString()} ↓${pulled} ↑${pushed} ✕${deleted}${verifyTag}`;
      this.updateStatusBar(`synced ${this.lastSyncStatus}`);
    } catch (err: any) {
      this.pluginLogger.error("sync", `Sync failed: ${err.message}`);
      this.lastSyncStatus = `error: ${err.message}`;
      this.updateStatusBar("sync error");
    } finally {
      this.syncIgnore = false;
      this.syncInProgress = false;
    }
  }

  async resolveConflict(conflictPath: string, strategy: "local" | "remote" | "keep-both"): Promise<void> {
    if (!this.client) return;
    const originalPath = conflictPath.replace(/\.conflict-\d+\.md$/, ".md");
    try {
      const result = await this.client.resolveConflict({ path: originalPath, resolution: strategy });
      if (result.ok) {
        if (strategy === "local") {
          const conflictFile = this.app.vault.getAbstractFileByPath(conflictPath);
          if (conflictFile instanceof TFile) {
            const content = await this.app.vault.read(conflictFile);
            const existing = this.app.vault.getAbstractFileByPath(originalPath);
            if (existing instanceof TFile) { await this.app.vault.modify(existing, content); }
            else { await this.app.vault.create(originalPath, content); }
            await this.app.vault.delete(conflictFile);
          }
        } else if (strategy === "remote") {
          const conflictFile = this.app.vault.getAbstractFileByPath(conflictPath);
          if (conflictFile) await this.app.vault.delete(conflictFile);
        }
        this.conflicts = this.conflicts.filter((c) => c.conflictPath !== conflictPath);
        this.pluginLogger.info("conflict", `Resolved ${originalPath}`, { strategy, action: result.action });
        new Notice(`OmniRoute: resolved ${originalPath} (${result.action})`);
      }
    } catch (err: any) { new Notice(`OmniRoute: resolve failed - ${err.message}`); }
  }

  private async pushFile(file: TFile): Promise<void> {
    if (!this.client) return;
    const content = await this.app.vault.read(file);
    const result = await this.client.syncPush({ path: file.path, content, mtime: file.stat.mtime, createConflictFiles: this.settings.debugConfig.enabled });
    if (result.conflict) {
      if (result.conflictPath) this.conflicts.push({ path: file.path, conflictPath: result.conflictPath, detectedAt: Date.now() });
      new Notice(`OmniRoute: conflict on ${file.path}`);
    } else if (result.ok) {
      this.pluginLogger.info("push", `Pushed ${file.path}`, { mtime: result.mtime });
    }
  }

  private async browseRemoteVault(): Promise<void> {
    if (!(await this.ensureClient())) return;
    try {
      const result = await this.client!.listFiles("");
      new Notice(`Remote vault: ${result.files.length} items`);
    } catch (err: any) { new Notice(`OmniRoute: ${err.message}`); }
  }

  private async searchRemoteVault(): Promise<void> {
    if (!(await this.ensureClient())) return;
    const query = prompt("Search remote vault:");
    if (!query) return;
    try {
      const result = await this.client!.searchFiles(query);
      const totalMatches = result.results.reduce((sum, r) => sum + r.matches.length, 0);
      new Notice(`Found ${totalMatches} matches in ${result.results.length} files for "${query}"`);
    } catch (err: any) { new Notice(`OmniRoute: ${err.message}`); }
  }

  private async pullFile(): Promise<void> {
    if (!(await this.ensureClient())) return;
    const remotePath = prompt("Remote file path to pull:");
    if (!remotePath) return;
    try {
      const result = await this.client!.readFile(remotePath);
      const localPath = normalizePath(remotePath);
      const existing = this.app.vault.getAbstractFileByPath(localPath);
      if (existing instanceof TFile) { await this.app.vault.modify(existing, result.content); new Notice(`Updated ${localPath} from remote`); }
      else {
        const lastSlash = localPath.lastIndexOf("/");
        if (lastSlash > 0) { const parentPath = localPath.substring(0, lastSlash); const parent = this.app.vault.getAbstractFileByPath(parentPath); if (!parent) await this.app.vault.createFolder(parentPath); }
        await this.app.vault.create(localPath, result.content);
        new Notice(`Pulled ${localPath} from remote`);
      }
      const file = this.app.vault.getAbstractFileByPath(localPath);
      if (file instanceof TFile) this.updateLocalManifest(file);
    } catch (err: any) { new Notice(`OmniRoute: ${err.message}`); }
  }

  private async pushCurrentFile(): Promise<void> {
    if (!(await this.ensureClient())) return;
    const activeFile = this.app.workspace.getActiveFile();
    if (!activeFile) { new Notice("No active file to push"); return; }
    try {
      const content = await this.app.vault.read(activeFile);
      const result = await this.client!.syncPush({ path: activeFile.path, content, mtime: activeFile.stat.mtime, createConflictFiles: this.settings.debugConfig.enabled });
      if (result.conflict) {
        if (result.conflictPath) this.conflicts.push({ path: activeFile.path, conflictPath: result.conflictPath, detectedAt: Date.now() });
        new Notice(`OmniRoute: conflict on ${activeFile.path}`);
      } else { new Notice(`Pushed ${activeFile.path} to remote`); }
    } catch (err: any) { new Notice(`OmniRoute: ${err.message}`); }
  }

  private async testConnection(): Promise<void> {
    if (!(await this.ensureClient())) return;
    try {
      const status = await this.client!.checkStatus();
      new Notice(`Connected to "${status.vaultName}" — ${status.fileCount} files, ${status.folderCount} folders`);
      this.updateStatusBar(`connected ${this.settings.desktopTailscaleIP}`);
    } catch (err: any) { new Notice(`Connection failed: ${err.message}`); this.updateStatusBar("connection failed"); }
  }

  private async ensureClient(): Promise<boolean> {
    if (!this.client) {
      if (!this.settings.desktopTailscaleIP) { new Notice("OmniRoute: Configure desktop Tailscale IP in settings first"); return false; }
      new Notice("OmniRoute: Reconnecting to desktop...");
      await this.initClientAndWait();
      return this.client !== null;
    }
    return true;
  }

  private initClientAndWait(): Promise<void> {
    return new Promise((resolve) => {
      const host = this.settings.desktopTailscaleIP;
      const baseUrl = host.includes("://") ? host : `http://${host}:${this.settings.port}`;
      this.client = new VaultClient({ baseUrl, authToken: this.settings.authToken, timeout: this.settings.connectionTimeout, onLog: (msg: string) => console.log(`[OmniRoute Client] ${msg}`) });
      this.client.testConnection().then((ok) => {
        if (ok) { new Notice("OmniRoute: connected to desktop"); this.updateStatusBar(`connected ${host}`); this.stopAutoDiscovery(); this.buildLocalManifest().then(() => this.startBackgroundSync()); }
        else { new Notice("OmniRoute: could not connect to desktop"); this.updateStatusBar("connection failed"); this.client = null; }
        resolve();
      }).catch((err: Error) => { new Notice(`OmniRoute: connection error - ${err.message}`); this.updateStatusBar("connection error"); this.client = null; resolve(); });
    });
  }

  private updateStatusBar(text: string): void { if (this.statusBarItem) this.statusBarItem.setText(`OmniRoute: ${text}`); }
}
