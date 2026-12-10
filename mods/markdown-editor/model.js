// pure path, filename, and theme helpers for the markdown-editor mod

export function normalizePath(value) {
  const text = String(value ?? "").trim().replace(/\\/g, "/");
  if (!text) return "";
  if (text === "/") return "/";
  return text.replace(/\/+$/, "");
}

export function expandHome(value, homeDir) {
  const path = normalizePath(value);
  if (!path) return "";
  const root = normalizePath(homeDir);
  if (path === "~") return root;
  if (path.startsWith("~/")) return root ? `${root}/${path.slice(2)}` : path;
  return path;
}

export function joinPath(...parts) {
  const cleaned = parts.map((part) => String(part ?? "").replace(/\\/g, "/")).filter(Boolean);
  if (!cleaned.length) return "";
  let result = cleaned[0].replace(/\/+$/, "") || "/";
  for (const part of cleaned.slice(1)) {
    const trimmed = part.replace(/^\/+|\/+$/g, "");
    if (!trimmed) continue;
    result = result === "/" ? `/${trimmed}` : `${result}/${trimmed}`;
  }
  return result;
}

export function fileName(path) {
  const normalized = normalizePath(path);
  if (!normalized || normalized === "/") return normalized;
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

export function parentDirectory(path) {
  const normalized = normalizePath(path);
  if (!normalized || normalized === "/") return "";
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return "";
  return slash === 0 ? "/" : normalized.slice(0, slash);
}

export function formatDisplayPath(path, homeDir) {
  const normalized = normalizePath(path);
  const root = normalizePath(homeDir);
  if (!normalized) return "";
  if (root && normalized === root) return "~";
  if (root && normalized.startsWith(`${root}/`)) return `~${normalized.slice(root.length)}`;
  return normalized;
}

// validates a filename or safe relative subpath and ensures a .md/.markdown extension
export function normalizeMarkdownFilename(rawName, fallbackName = "notes.md") {
  const trimmed = String(rawName ?? "").trim();
  const candidate = trimmed || String(fallbackName ?? "notes.md").trim();
  if (!candidate) throw new Error("enter a filename");
  if (/[\0\r\n\\]/.test(candidate)) throw new Error("filename contains invalid characters");
  if (candidate.startsWith("/")) throw new Error("enter a relative filename instead of an absolute path");

  const segments = candidate.split("/");
  for (const segment of segments) {
    const part = segment.trim();
    if (!part || part === "." || part === "..") {
      throw new Error("filename cannot contain empty segments, '.', or '..'");
    }
  }
  const normalizedSegments = segments.map((segment) => segment.trim());
  const last = normalizedSegments[normalizedSegments.length - 1];
  if (!/\.(md|markdown)$/i.test(last)) {
    normalizedSegments[normalizedSegments.length - 1] = `${last}.md`;
  }
  return normalizedSegments.join("/");
}

// picks notes.md, notes-2.md, ... avoiding existing files in the target folder
export function nextAvailableMarkdownFilename(existingNames, baseName = "notes.md") {
  const taken = new Set((existingNames ?? []).map((name) => String(name ?? "").toLowerCase()));
  const normalizedBase = normalizeMarkdownFilename(baseName);
  if (!taken.has(normalizedBase.toLowerCase())) return normalizedBase;
  const match = normalizedBase.match(/^(.*?)(\.(?:md|markdown))$/i);
  const stem = match ? match[1] : normalizedBase;
  const ext = match ? match[2] : ".md";
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = `${stem}-${index}${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem}-${Date.now().toString(36)}${ext}`;
}

export function titleFromMarkdownFilename(name) {
  const base = fileName(name).replace(/\.(md|markdown)$/i, "");
  const spaced = base.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  if (!spaced) return "Notes";
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function initialMarkdownContent(name) {
  return `# ${titleFromMarkdownFilename(name)}\n\n`;
}

export function resolveNewMarkdownPath({ folder, filename, fallbackName = "notes.md", homeDir = "" }) {
  const baseFolder = expandHome(folder, homeDir);
  if (!baseFolder || (!baseFolder.startsWith("/") && !/^[A-Za-z]:\//.test(baseFolder))) {
    throw new Error("choose a valid target folder");
  }
  const relative = normalizeMarkdownFilename(filename, fallbackName);
  const path = joinPath(baseFolder, relative);
  return {
    path,
    directory: parentDirectory(path),
    name: fileName(path),
    relative,
  };
}

export function markdownSyntaxColors(t) {
  return {
    heading: t.accent,
    strong: t.foreground,
    emphasis: t.muted,
    code: t.ansi2,
    quote: t.dim,
    list: t.ansi4,
    link: t.ansi6,
  };
}
