export interface NoteFrontmatter {
  tags?: string[];
  aliases?: string[];
  area?: string;
  type?: string;
  sync?: boolean;
  private?: boolean;
  draft?: boolean;
  [key: string]: unknown;
}

export interface FileMetadata {
  path: string;
  mtime: number;
  size: number;
  frontmatter: NoteFrontmatter | null;
  wikilinks: string[];
  backlinkCount: number;
  syncPriority: number;
}

export interface FilterConfig {
  excludeTags: string[];
  minBacklinks: number;
  includePrivate: boolean;
}

export const DEFAULT_FILTER_CONFIG: FilterConfig = {
  excludeTags: ["private", "personal", "draft"],
  minBacklinks: 0,
  includePrivate: false,
};

export function parseFrontmatter(content: string): NoteFrontmatter | null {
  const head = content.slice(0, 500);
  const match = head.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!match) return null;

  const yaml = match[1];
  const fm: NoteFrontmatter = {};

  for (const line of yaml.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colIdx = trimmed.indexOf(":");
    if (colIdx === -1) continue;
    const key = trimmed.substring(0, colIdx).trim();
    const val = trimmed.substring(colIdx + 1).trim();
    if (!key) continue;

    if (val.startsWith("[") && val.endsWith("]")) {
      fm[key] = val.slice(1, -1).split(",").map(s => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
    } else if (val === "true") {
      fm[key] = true;
    } else if (val === "false") {
      fm[key] = false;
    } else {
      fm[key] = val.replace(/^["']|["']$/g, "");
    }
  }

  return Object.keys(fm).length > 0 ? fm : null;
}

export function extractWikilinks(content: string): string[] {
  const head = content.slice(0, 2000);
  const links: string[] = [];
  const regex = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
  let m;
  while ((m = regex.exec(head)) !== null) {
    const target = m[1].trim();
    if (!links.includes(target)) links.push(target);
  }
  return links;
}

export function computeSyncPriority(
  path: string,
  fm: NoteFrontmatter | null,
  linkCount: number,
  backlinks: number
): number {
  let score = 0;
  const tags = fm?.tags || [];

  for (const tag of tags) {
    if (["work", "project", "technical", "reference", "active"].includes(tag)) score += 10;
    if (["private", "personal", "draft"].includes(tag)) return -100;
  }

  if (fm?.private === true || fm?.draft === true) return -100;
  if (fm?.area === "work" || fm?.area === "projects" || fm?.area === "technical") score += 15;
  if (fm?.type === "note" || fm?.type === "doc" || fm?.type === "reference") score += 8;
  if (fm?.type === "daily" || fm?.type === "journal" || fm?.type === "log") score -= 5;

  score += Math.min(backlinks * 3, 30);
  score += Math.min(linkCount * 2, 20);

  if (path.startsWith("wiki/") || path.startsWith("notes/") || path.startsWith("projects/")) score += 5;
  if (path.startsWith("personal/") || path.startsWith("journal/") || path.startsWith("daily/")) score -= 10;

  return score;
}

export function shouldSync(fm: NoteFrontmatter | null, backlinks: number, config: FilterConfig): boolean {
  if (fm?.private === true || fm?.draft === true) return false;

  const tags = fm?.tags || [];
  if (tags.some(t => config.excludeTags.includes(t))) return false;
  if (!config.includePrivate && tags.includes("private")) return false;
  if (backlinks < config.minBacklinks) return false;

  return true;
}

export function sortByPriority(files: FileMetadata[]): FileMetadata[] {
  return [...files].sort((a, b) => {
    const d = b.syncPriority - a.syncPriority;
    return d !== 0 ? d : b.mtime - a.mtime;
  });
}

export async function ensureParentFolders(vault: any, filePath: string): Promise<void> {
  const parts = filePath.split("/");
  let current = "";
  for (let i = 0; i < parts.length - 1; i++) {
    current = current ? `${current}/${parts[i]}` : parts[i];
    const existing = vault.getAbstractFileByPath(current);
    if (!existing) {
      await vault.createFolder(current);
    }
  }
}
