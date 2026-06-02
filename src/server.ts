import { TFile, TFolder, Vault, normalizePath } from "obsidian";
import { parseFrontmatter, extractWikilinks } from "./filter";

type AnyFile = TFile & { stat: { mtime: number; size: number; ctime: number } };
function isFile(f: any): f is AnyFile { return f && "stat" in f; }
function isFolder(f: any): f is TFolder & { children: any[] } { return f && "children" in f; }

export interface VaultListResponse {
  path: string;
  files: Array<{ name: string; isFolder: boolean; size?: number; mtime?: number }>;
}

export interface VaultReadResponse {
  path: string;
  content: string;
  mtime: number;
}

export interface VaultWriteRequest {
  path: string;
  content: string;
}

export interface VaultSearchRequest {
  query: string;
}

export interface VaultSearchResponse {
  query: string;
  results: Array<{ path: string; matches: Array<{ line: number; text: string }> }>;
}

export interface VaultStatusResponse {
  status: "ok";
  vaultName: string;
  fileCount: number;
  folderCount: number;
  uptime: number;
}

export interface VaultDiscoverResponse {
  service: "omniroute-sync";
  vaultName: string;
  port: number;
  version: string;
}

export interface SyncManifestEntry {
  path: string;
  size: number;
  mtime: number;
  isFolder: boolean;
}

export interface SyncManifestResponse {
  vaultName: string;
  generatedAt: number;
  files: SyncManifestEntry[];
}

export interface SyncPushRequest {
  path: string;
  content: string;
  mtime: number;
  createConflictFiles?: boolean;
}

export interface SyncPushResponse {
  ok: boolean;
  path: string;
  mtime: number;
  conflict: boolean;
  conflictPath?: string;
}

export interface TombstoneEntry {
  path: string;
  deletedAt: number;
  deletedBy: string;
}

export interface SyncPullRequest {
  since: number;
  localManifest: Array<{ path: string; mtime: number; size: number }>;
  wantedPaths?: string[];
}

export interface SyncPullResponse {
  files: Array<{ path: string; content: string; mtime: number }>;
  deleted: TombstoneEntry[];
  folders: string[];
}

export interface SyncResolveRequest {
  path: string;
  resolution: "local" | "remote" | "keep-both";
  content?: string;
}

export interface ServerOptions {
  vault: Vault;
  port: number;
  authToken: string;
  onLog: (msg: string) => void;
  dataDir?: string;
  onSyncStatus?: () => { running: boolean; uptime: number; port: number; vaultName: string };
  onSyncTrigger?: () => Promise<{ ok: boolean; pulled: number; pushed: number; deleted: number; conflicts: number }>;
  onGetConflicts?: () => Array<{ path: string; conflictPath: string; detectedAt: number }>;
}

const MAX_BODY_SIZE = 10 * 1024 * 1024; // 10MB
const MAX_TOMBSTONES = 1000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 120;

const rateLimitMap = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return true;
  }
  entry.count++;
  return entry.count <= RATE_LIMIT_MAX_REQUESTS;
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap) {
    if (now > entry.resetAt) rateLimitMap.delete(ip);
  }
}, RATE_LIMIT_WINDOW_MS);

export class VaultServer {
  private vault: Vault;
  private port: number;
  private authToken: string;
  private onLog: (msg: string) => void;
  private dataDir: string;
  private server: any;
  private startTime: number;
  private tombstones: TombstoneEntry[] = [];
  private onSyncStatus?: () => { running: boolean; uptime: number; port: number; vaultName: string };
  private onSyncTrigger?: () => Promise<{ ok: boolean; pulled: number; pushed: number; deleted: number; conflicts: number }>;
  private onGetConflicts?: () => Array<{ path: string; conflictPath: string; detectedAt: number }>;

  constructor(options: ServerOptions) {
     this.vault = options.vault;
     this.port = options.port;
     this.authToken = options.authToken;
     this.onLog = options.onLog;
     this.dataDir = options.dataDir || "";
     this.onSyncStatus = options.onSyncStatus;
     this.onSyncTrigger = options.onSyncTrigger;
     this.onGetConflicts = options.onGetConflicts;
     this.startTime = Date.now();
   }

  async start(): Promise<void> {
    if (this.server) {
      this.onLog("Server already running");
      return;
    }

    this.loadTombstones();

    const http = require("http");
    const url = require("url");

    this.server = http.createServer((req: any, res: any) => {
      const parsedUrl = url.parse(req.url || "", true);
      const pathname = parsedUrl.pathname || "";

      res.setHeader("Content-Type", "application/json");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (pathname === "/vault/discover") {
        this.handleDiscover(res);
        return;
      }

      if (this.authToken) {
        const authHeader = req.headers["authorization"] || "";
        const token = authHeader.replace(/^Bearer\s+/i, "");
        if (token !== this.authToken) {
          res.writeHead(401);
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
      }

      const clientIp = (req.headers["x-forwarded-for"] as string || req.socket?.remoteAddress || "unknown").toString().split(",")[0].trim();
      if (!checkRateLimit(clientIp)) {
        res.writeHead(429);
        res.end(JSON.stringify({ error: "Rate limit exceeded. Max 120 requests per minute." }));
        return;
      }

      this.handleRequest(req.method || "GET", pathname, parsedUrl.query, req, res)
        .catch((err: Error) => {
          this.onLog(`Error: ${err.message}`);
          res.writeHead(500);
          res.end(JSON.stringify({ error: err.message }));
        });
    });

    return new Promise((resolve, reject) => {
      this.server.listen(this.port, "0.0.0.0", () => {
        this.onLog(`Vault server listening on port ${this.port}`);
        resolve();
      });
      this.server.on("error", (err: Error) => {
        this.onLog(`Server error: ${err.message}`);
        reject(err);
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    return new Promise((resolve) => {
      this.server.close(() => {
        this.server = null;
        this.onLog("Vault server stopped");
        resolve();
      });
    });
  }

  isRunning(): boolean {
    return this.server !== null;
  }

  getPort(): number {
    return this.port;
  }

  addTombstone(path: string, deviceId = "desktop"): void {
    this.tombstones.push({ path, deletedAt: Date.now(), deletedBy: deviceId });
    if (this.tombstones.length > MAX_TOMBSTONES) {
      this.tombstones = this.tombstones.slice(-MAX_TOMBSTONES);
    }
    this.saveTombstones();
  }

  getTombstones(): TombstoneEntry[] {
    return [...this.tombstones];
  }

  private loadTombstones(): void {
    if (!this.dataDir) return;
    try {
      const fs = require("fs");
      const path = require("path");
      const file = path.join(this.dataDir, "tombstones.json");
      if (fs.existsSync(file)) {
        const raw = fs.readFileSync(file, "utf8");
        this.tombstones = JSON.parse(raw) || [];
        this.onLog(`Loaded ${this.tombstones.length} tombstones`);
      }
    } catch (err: any) {
      this.onLog(`Failed to load tombstones: ${err.message}`);
      this.tombstones = [];
    }
  }

  private saveTombstones(): void {
    if (!this.dataDir) return;
    try {
      const fs = require("fs");
      const path = require("path");
      const file = path.join(this.dataDir, "tombstones.json");
      fs.writeFileSync(file, JSON.stringify(this.tombstones), "utf8");
    } catch (err: any) {
      this.onLog(`Failed to save tombstones: ${err.message}`);
    }
  }

  private handleDiscover(res: any): void {
    const response: VaultDiscoverResponse = {
      service: "omniroute-sync",
      vaultName: this.vault.getName(),
      port: this.port,
      version: "1.1.0",
    };
    res.writeHead(200);
    res.end(JSON.stringify(response));
  }

  private async handleRequest(
    method: string,
    pathname: string,
    query: Record<string, string | string[] | undefined>,
    req: any,
    res: any
  ): Promise<void> {
    switch (pathname) {
      case "/vault/list":
        if (method === "GET") { await this.handleList(query, res); return; }
        break;
      case "/vault/read":
        if (method === "GET") { await this.handleRead(query, res); return; }
        break;
      case "/vault/write":
        if (method === "POST") { await this.handleWrite(req, res); return; }
        break;
      case "/vault/search":
        if (method === "POST") { await this.handleSearch(req, res); return; }
        break;
      case "/vault/status":
        if (method === "GET") { await this.handleStatus(res); return; }
        break;
      case "/vault/sync/manifest":
        if (method === "GET") { await this.handleSyncManifest(res); return; }
        break;
      case "/vault/sync/metadata":
        if (method === "GET") { await this.handleSyncMetadata(res); return; }
        break;
      case "/vault/sync/status":
        if (method === "GET") { await this.handleSyncStatus(res); return; }
        break;
      case "/vault/sync/trigger":
        if (method === "POST") { await this.handleSyncTrigger(res); return; }
        break;
      case "/vault/sync/conflicts":
        if (method === "GET") { await this.handleSyncConflicts(res); return; }
        break;
      case "/vault/sync/pull":
        if (method === "POST") { await this.handleSyncPull(req, res); return; }
        break;
      case "/vault/sync/push":
        if (method === "POST") { await this.handleSyncPush(req, res); return; }
        break;
      case "/vault/sync/tombstones":
        if (method === "GET") { await this.handleSyncTombstones(query, res); return; }
        break;
      case "/vault/sync/resolve":
        if (method === "POST") { await this.handleSyncResolve(req, res); return; }
        break;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: "Not found" }));
  }

  private async handleList(
    query: Record<string, string | string[] | undefined>,
    res: any
  ): Promise<void> {
    const rawPath = Array.isArray(query.path) ? query.path[0] : (query.path as string) || "";
    const dirPath = normalizePath(rawPath);

    const abstractFile = this.vault.getAbstractFileByPath(dirPath);
    if (!abstractFile) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "Path not found" }));
      return;
    }

    if (!isFolder(abstractFile)) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Path is not a folder" }));
      return;
    }

    const files = abstractFile.children.map((child) => ({
      name: child.name,
      isFolder: isFolder(child),
      ...(isFile(child) ? { size: child.stat.size, mtime: child.stat.mtime } : {}),
    }));

    const response: VaultListResponse = { path: dirPath, files };
    res.writeHead(200);
    res.end(JSON.stringify(response));
  }

  private async handleRead(
    query: Record<string, string | string[] | undefined>,
    res: any
  ): Promise<void> {
    const rawPath = Array.isArray(query.path) ? query.path[0] : (query.path as string) || "";
    const filePath = normalizePath(rawPath);

    const file = this.vault.getAbstractFileByPath(filePath);
    if (!file) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "File not found" }));
      return;
    }

    if (!isFile(file)) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Path is not a file" }));
      return;
    }

    const content = await this.vault.read(file);
    const response: VaultReadResponse = {
      path: filePath,
      content,
      mtime: file.stat.mtime,
    };
    res.writeHead(200);
    res.end(JSON.stringify(response));
  }

  private async handleWrite(req: any, res: any): Promise<void> {
    const body = await this.readBody(req);
    let parsed: VaultWriteRequest;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
      return;
    }

    if (!parsed.path || parsed.content === undefined) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Missing path or content" }));
      return;
    }

    const filePath = normalizePath(parsed.path);
    const existing = this.vault.getAbstractFileByPath(filePath);

    try {
      if (isFile(existing)) {
        await this.vault.modify(existing, parsed.content);
      } else {
        const lastSlash = filePath.lastIndexOf("/");
        if (lastSlash > 0) {
          const parentPath = filePath.substring(0, lastSlash);
          const parent = this.vault.getAbstractFileByPath(parentPath);
          if (!parent) {
            await this.vault.createFolder(parentPath);
          }
        }
        await this.vault.create(filePath, parsed.content);
      }
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, path: filePath }));
    } catch (err: any) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message }));
    }
  }

  private async handleSearch(req: any, res: any): Promise<void> {
    const body = await this.readBody(req);
    let parsed: VaultSearchRequest;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
      return;
    }

    if (!parsed.query) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Missing query" }));
      return;
    }

    const results: VaultSearchResponse["results"] = [];
    const allFiles = this.vault.getFiles();
    const lowerQuery = parsed.query.toLowerCase();

    for (const file of allFiles) {
      const content = await this.vault.read(file);
      const lines = content.split("\n");
      const matches: Array<{ line: number; text: string }> = [];

      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(lowerQuery)) {
          matches.push({ line: i + 1, text: lines[i].trim() });
        }
      }

      if (matches.length > 0) {
        results.push({ path: file.path, matches });
      }
    }

    const response: VaultSearchResponse = { query: parsed.query, results };
    res.writeHead(200);
    res.end(JSON.stringify(response));
  }

  private async handleStatus(res: any): Promise<void> {
    const allFiles = this.vault.getFiles();
    const allFolders = this.vault.getAllLoadedFiles().filter(
      (f: any) => isFolder(f)
    );

    const response: VaultStatusResponse = {
      status: "ok",
      vaultName: this.vault.getName(),
      fileCount: allFiles.length,
      folderCount: allFolders.length,
      uptime: Date.now() - this.startTime,
    };
    res.writeHead(200);
    res.end(JSON.stringify(response));
  }

  private async handleSyncManifest(res: any): Promise<void> {
    const allFiles = this.vault.getFiles();
    const allFolders = this.vault.getAllLoadedFiles().filter(
      (f: any) => isFolder(f)
    );

    const files: SyncManifestEntry[] = [];

    for (const file of allFiles) {
      files.push({
        path: file.path,
        size: file.stat.size,
        mtime: file.stat.mtime,
        isFolder: false,
      });
    }

    for (const folder of allFolders) {
      files.push({
        path: folder.path,
        size: 0,
        mtime: 0,
        isFolder: true,
      });
    }

    const response: SyncManifestResponse = {
      vaultName: this.vault.getName(),
      generatedAt: Date.now(),
      files,
    };
    res.writeHead(200);
    res.end(JSON.stringify(response));
  }

  private async handleSyncMetadata(res: any): Promise<void> {
    const allFiles = this.vault.getFiles();
    const metadata: Array<{
      path: string; mtime: number; size: number;
      tags: string[]; wikilinks: string[]; backlinkCount: number;
    }> = [];

    const linkMap = new Map<string, string[]>();

    for (const file of allFiles) {
      const content = await this.vault.read(file);
      const fm = parseFrontmatter(content);
      const wikilinks = extractWikilinks(content);
      linkMap.set(file.path, wikilinks);
      metadata.push({
        path: file.path,
        mtime: file.stat.mtime,
        size: file.stat.size,
        tags: fm?.tags || [],
        wikilinks,
        backlinkCount: 0,
      });
    }

    const backlinkCounts = new Map<string, number>();
    for (const [, links] of linkMap) {
      for (const link of links) {
        backlinkCounts.set(link, (backlinkCounts.get(link) || 0) + 1);
      }
    }
    for (const entry of metadata) {
      entry.backlinkCount = backlinkCounts.get(entry.path) || 0;
    }

    res.writeHead(200);
    res.end(JSON.stringify({ files: metadata }));
  }

  private async handleSyncStatus(res: any): Promise<void> {
    if (this.onSyncStatus) {
      const status = this.onSyncStatus();
      res.writeHead(200);
      res.end(JSON.stringify(status));
    } else {
      res.writeHead(200);
      res.end(JSON.stringify({
        running: this.server !== null,
        uptime: Date.now() - this.startTime,
        port: this.port,
        vaultName: this.vault.getName(),
      }));
    }
  }

  private async handleSyncTrigger(res: any): Promise<void> {
    if (this.onSyncTrigger) {
      try {
        const result = await this.onSyncTrigger();
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, ...result }));
      } catch (err: any) {
        res.writeHead(500);
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    } else {
      res.writeHead(501);
      res.end(JSON.stringify({ ok: false, error: "Sync trigger not available — plugin not connected" }));
    }
  }

  private async handleSyncConflicts(res: any): Promise<void> {
    if (this.onGetConflicts) {
      const conflicts = this.onGetConflicts();
      res.writeHead(200);
      res.end(JSON.stringify({ conflicts }));
    } else {
      res.writeHead(200);
      res.end(JSON.stringify({ conflicts: [] }));
    }
  }

  private async handleSyncPull(req: any, res: any): Promise<void> {
    const body = await this.readBody(req);
    let parsed: SyncPullRequest;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
      return;
    }

    const since = parsed.since || 0;
    const localManifest = parsed.localManifest || [];
    const wantedPaths = parsed.wantedPaths || null;
    const localMap = new Map(localManifest.map((e) => [e.path, e]));

    const allFiles = this.vault.getFiles();
    const allFolders = this.vault.getAllLoadedFiles().filter(
      (f: any) => isFolder(f)
    );

    const filesToSync: Array<{ path: string; content: string; mtime: number }> = [];

    for (const file of allFiles) {
      if (wantedPaths && !wantedPaths.includes(file.path)) continue;
      const local = localMap.get(file.path);
      if (!local || file.stat.mtime > local.mtime || file.stat.size !== local.size) {
        const content = await this.vault.read(file);
        filesToSync.push({ path: file.path, content, mtime: file.stat.mtime });
      }
    }

    const folders = allFolders
      .filter((f: any) => {
        const local = localMap.get(f.path);
        return !local;
      })
      .map((f: any) => f.path);

    const relevantTombstones = this.tombstones.filter((t) => t.deletedAt > since);

    const response: SyncPullResponse = {
      files: filesToSync,
      deleted: relevantTombstones,
      folders,
    };
    res.writeHead(200);
    res.end(JSON.stringify(response));
  }

  private async handleSyncPush(req: any, res: any): Promise<void> {
    const body = await this.readBody(req);
    let parsed: SyncPushRequest;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
      return;
    }

    if (!parsed.path || parsed.content === undefined) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Missing path or content" }));
      return;
    }

    const filePath = normalizePath(parsed.path);
    const existing = this.vault.getAbstractFileByPath(filePath);

    if (isFile(existing) && (existing as any).stat.mtime >= parsed.mtime) {
      const conflictPath = `${filePath}.conflict-${Date.now()}.md`;
      if (parsed.createConflictFiles !== false) {
        const existingContent = await this.vault.read(existing);
        try {
          await this.vault.create(conflictPath, existingContent);
        } catch (conflictErr: any) {
          this.onLog(`Failed to save conflict file ${conflictPath}: ${conflictErr.message}`);
        }
        this.onLog(`Conflict detected for ${filePath}, saved existing to ${conflictPath}`);
      } else {
        this.onLog(`Conflict detected for ${filePath}, skipping conflict file creation (debug mode off)`);
      }
      res.writeHead(200);
      res.end(JSON.stringify({
        ok: false,
        path: filePath,
        mtime: existing.stat.mtime,
        conflict: true,
        conflictPath: parsed.createConflictFiles !== false ? conflictPath : undefined,
      }));
      return;
    }

    try {
      if (isFile(existing)) {
        await this.vault.modify(existing, parsed.content);
      } else {
        const lastSlash = filePath.lastIndexOf("/");
        if (lastSlash > 0) {
          const parentPath = filePath.substring(0, lastSlash);
          const parent = this.vault.getAbstractFileByPath(parentPath);
          if (!parent) {
            await this.vault.createFolder(parentPath);
          }
        }
        await this.vault.create(filePath, parsed.content);
      }
      const updated = this.vault.getAbstractFileByPath(filePath);
      const result: SyncPushResponse = {
        ok: true,
        path: filePath,
        mtime: isFile(updated) ? updated.stat.mtime : Date.now(),
        conflict: false,
      };
      res.writeHead(200);
      res.end(JSON.stringify(result));
    } catch (err: any) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message }));
    }
  }

  private async handleSyncTombstones(
    query: Record<string, string | string[] | undefined>,
    res: any
  ): Promise<void> {
    const rawSince = Array.isArray(query.since) ? query.since[0] : (query.since as string);
    const since = parseInt(rawSince || "0", 10);
    const filtered = this.tombstones.filter((t) => t.deletedAt > since);
    res.writeHead(200);
    res.end(JSON.stringify({ tombstones: filtered, now: Date.now() }));
  }

  private async handleSyncResolve(req: any, res: any): Promise<void> {
    const body = await this.readBody(req);
    let parsed: SyncResolveRequest;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Invalid JSON body" }));
      return;
    }

    if (!parsed.path || !parsed.resolution) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Missing path or resolution" }));
      return;
    }

    try {
      const conflictPattern = `${parsed.path}.conflict-`;
      const allFiles = this.vault.getFiles();
      const conflictFiles = allFiles.filter((f) => f.path.startsWith(conflictPattern));

      if (parsed.resolution === "remote") {
        for (const cf of conflictFiles) {
          await this.vault.delete(cf);
        }
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, path: parsed.path, action: "kept-remote" }));
      } else if (parsed.resolution === "local") {
        for (const cf of conflictFiles) {
          const content = await this.vault.read(cf);
          const existing = this.vault.getAbstractFileByPath(parsed.path);
          if (isFile(existing)) {
            await this.vault.modify(existing, content);
          } else {
            await this.vault.create(parsed.path, content);
          }
          await this.vault.delete(cf);
        }
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, path: parsed.path, action: "kept-local" }));
      } else {
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, path: parsed.path, action: "kept-both", conflictFiles: conflictFiles.map((f) => f.path) }));
      }
    } catch (err: any) {
      res.writeHead(500);
      res.end(JSON.stringify({ error: err.message }));
    }
  }

  private readBody(req: any): Promise<string> {
    return new Promise((resolve, reject) => {
      let data = "";
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_SIZE) {
          req.destroy();
          reject(new Error(`Body exceeds ${MAX_BODY_SIZE} bytes`));
          return;
        }
        data += chunk.toString();
      });
      req.on("end", () => resolve(data));
      req.on("error", reject);
    });
  }
}
