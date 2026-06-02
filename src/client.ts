import {
  VaultListResponse,
  VaultReadResponse,
  VaultWriteRequest,
  VaultSearchRequest,
  VaultSearchResponse,
  VaultStatusResponse,
  VaultDiscoverResponse,
  SyncManifestResponse,
  SyncPullRequest,
  SyncPullResponse,
  SyncPushRequest,
  SyncPushResponse,
  SyncResolveRequest,
} from "./server";

export interface VaultClientOptions {
  baseUrl: string;
  authToken: string;
  timeout: number;
  onLog: (msg: string) => void;
}

export interface SyncMetadataResponse {
  files: Array<{
    path: string;
    mtime: number;
    size: number;
    tags: string[];
    wikilinks: string[];
    backlinkCount: number;
  }>;
}

export class VaultClient {
  private baseUrl: string;
  private authToken: string;
  private timeout: number;
  private onLog: (msg: string) => void;

  constructor(options: VaultClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.authToken = options.authToken;
    this.timeout = options.timeout;
    this.onLog = options.onLog;
  }

  updateBaseUrl(url: string): void {
    this.baseUrl = url.replace(/\/+$/, "");
  }

  private async request<T>(path: string, options?: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...((options?.headers as Record<string, string>) || {}),
      };

      if (this.authToken) {
        headers["Authorization"] = `Bearer ${this.authToken}`;
      }

      const response = await fetch(`${this.baseUrl}${path}`, {
        ...options,
        headers,
        signal: controller.signal,
      });

      if (!response.ok) {
        const body = await response.text();
        throw new Error(`HTTP ${response.status}: ${body}`);
      }

      return (await response.json()) as T;
    } catch (err: any) {
      if (err.name === "AbortError") {
        throw new Error(`Request timed out after ${this.timeout}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async checkStatus(): Promise<VaultStatusResponse> {
    return this.request<VaultStatusResponse>("/vault/status");
  }

  async listFiles(dirPath = ""): Promise<VaultListResponse> {
    const query = dirPath ? `?path=${encodeURIComponent(dirPath)}` : "";
    return this.request<VaultListResponse>(`/vault/list${query}`);
  }

  async readFile(filePath: string): Promise<VaultReadResponse> {
    return this.request<VaultReadResponse>(
      `/vault/read?path=${encodeURIComponent(filePath)}`
    );
  }

  async writeFile(request: VaultWriteRequest): Promise<{ ok: boolean; path: string }> {
    return this.request<{ ok: boolean; path: string }>("/vault/write", {
      method: "POST",
      body: JSON.stringify(request),
    });
  }

  async searchFiles(query: string): Promise<VaultSearchResponse> {
    const body: VaultSearchRequest = { query };
    return this.request<VaultSearchResponse>("/vault/search", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async testConnection(): Promise<boolean> {
    try {
      await this.checkStatus();
      return true;
    } catch {
      return false;
    }
  }

  async discover(timeoutMs?: number): Promise<VaultDiscoverResponse> {
    const prevTimeout = this.timeout;
    if (timeoutMs) this.timeout = timeoutMs;
    try {
      return this.request<VaultDiscoverResponse>("/vault/discover");
    } finally {
      this.timeout = prevTimeout;
    }
  }

  async getSyncManifest(): Promise<SyncManifestResponse> {
    return this.request<SyncManifestResponse>("/vault/sync/manifest");
  }

  async getSyncMetadata(): Promise<SyncMetadataResponse> {
    return this.request<SyncMetadataResponse>("/vault/sync/metadata");
  }

  async syncPull(
    since: number,
    localManifest: SyncPullRequest["localManifest"],
    wantedPaths?: string[]
  ): Promise<SyncPullResponse> {
    const body: SyncPullRequest = { since, localManifest, wantedPaths };
    return this.request<SyncPullResponse>("/vault/sync/pull", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  async syncPush(request: SyncPushRequest & { createConflictFiles?: boolean }): Promise<SyncPushResponse> {
    return this.request<SyncPushResponse>("/vault/sync/push", {
      method: "POST",
      body: JSON.stringify(request),
    });
  }

  async getTombstones(since: number): Promise<{
    tombstones: Array<{ path: string; deletedAt: number; deletedBy: string }>;
    now: number;
  }> {
    return this.request(`/vault/sync/tombstones?since=${since}`);
  }

  async resolveConflict(
    request: SyncResolveRequest
  ): Promise<{ ok: boolean; path: string; action: string }> {
    return this.request("/vault/sync/resolve", {
      method: "POST",
      body: JSON.stringify(request),
    });
  }
}
