export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogCategory = "sync" | "push" | "pull" | "conflict" | "filter" | "network";

export interface LogEntry {
  timestamp: number;
  level: LogLevel;
  category: LogCategory;
  message: string;
  data?: unknown;
}

export interface DebugConfig {
  enabled: boolean;
  logSync: boolean;
  logPush: boolean;
  logPull: boolean;
  logConflicts: boolean;
  logFilter: boolean;
  logNetwork: boolean;
  createConflictFiles: boolean;
  maxEntries: number;
}

export const DEFAULT_DEBUG_CONFIG: DebugConfig = {
  enabled: false,
  logSync: true,
  logPush: true,
  logPull: true,
  logConflicts: true,
  logFilter: true,
  logNetwork: true,
  createConflictFiles: true,
  maxEntries: 500,
};

const CATEGORY_MAP: Record<LogCategory, keyof DebugConfig> = {
  sync: "logSync",
  push: "logPush",
  pull: "logPull",
  conflict: "logConflicts",
  filter: "logFilter",
  network: "logNetwork",
};

export class PluginLogger {
  private entries: LogEntry[] = [];
  private config: DebugConfig;

  constructor(config?: Partial<DebugConfig>) {
    this.config = { ...DEFAULT_DEBUG_CONFIG, ...config };
  }

  setConfig(config: Partial<DebugConfig>) {
    this.config = { ...this.config, ...config };
  }

  getConfig(): DebugConfig {
    return { ...this.config };
  }

  private shouldLog(category: LogCategory): boolean {
    if (!this.config.enabled) return false;
    const key = CATEGORY_MAP[category];
    return this.config[key] as boolean;
  }

  private add(level: LogLevel, category: LogCategory, message: string, data?: unknown) {
    if (!this.shouldLog(category)) return;
    const entry: LogEntry = { timestamp: Date.now(), level, category, message, data };
    this.entries.push(entry);
    if (this.entries.length > this.config.maxEntries) {
      this.entries = this.entries.slice(-this.config.maxEntries);
    }
    const prefix = `[OmniRoute:${category}]`;
    if (level === "error") console.error(prefix, message, data ?? "");
    else if (level === "warn") console.warn(prefix, message, data ?? "");
    else console.log(prefix, message, data ?? "");
  }

  debug(category: LogCategory, message: string, data?: unknown) {
    this.add("debug", category, message, data);
  }

  info(category: LogCategory, message: string, data?: unknown) {
    this.add("info", category, message, data);
  }

  warn(category: LogCategory, message: string, data?: unknown) {
    this.add("warn", category, message, data);
  }

  error(category: LogCategory, message: string, data?: unknown) {
    this.add("error", category, message, data);
  }

  getEntries(category?: LogCategory, level?: LogLevel): LogEntry[] {
    let result = this.entries;
    if (category) result = result.filter((e) => e.category === category);
    if (level) result = result.filter((e) => e.level === level);
    return result;
  }

  getFormatted(category?: LogCategory, limit = 50): string[] {
    const entries = this.getEntries(category);
    const recent = entries.slice(-limit);
    return recent.map((e) => {
      const time = new Date(e.timestamp).toLocaleTimeString();
      const dataStr = e.data ? ` ${JSON.stringify(e.data)}` : "";
      return `[${time}] [${e.level.toUpperCase()}] ${e.message}${dataStr}`;
    });
  }

  clear() {
    this.entries = [];
  }

  export(): string {
    return this.entries
      .map((e) => {
        const time = new Date(e.timestamp).toISOString();
        const dataStr = e.data ? ` | ${JSON.stringify(e.data)}` : "";
        return `${time} [${e.level.toUpperCase()}] [${e.category}] ${e.message}${dataStr}`;
      })
      .join("\n");
  }
}

export const logger = new PluginLogger();
