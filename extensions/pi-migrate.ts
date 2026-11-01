/**
 * pi-migrate — Code Migration & Codemods
 * Scan for outdated patterns, plan migrations, run automated transforms.
 *
 * /migrate scan <dir>       → find outdated patterns
 * /migrate deps <dir>       → check for outdated dependencies
 * /migrate plan <dir>       → generate migration plan
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, extname, relative } from "node:path";
import { execSync } from "node:child_process";

const RST = "\x1b[0m", B = "\x1b[1m", D = "\x1b[2m";
const G = "\x1b[32m", R = "\x1b[31m", Y = "\x1b[33m", C = "\x1b[36m";

interface Pattern { name: string; pattern: RegExp; replacement: string; severity: "high" | "medium" | "low"; desc: string; }

const PATTERNS: Pattern[] = [
  { name: "require→import", pattern: /^const\s+\w+\s*=\s*require\s*\(/m, replacement: "import x from 'y'", severity: "medium", desc: "CommonJS require → ES import" },
  { name: "var→const/let", pattern: /\bvar\s+\w/g, replacement: "const/let", severity: "low", desc: "var declarations → const/let" },
  { name: "callback→async", pattern: /function\s*\([^)]*callback[^)]*\)/gi, replacement: "async/await", severity: "medium", desc: "Callback style → async/await" },
  { name: "moment→dayjs", pattern: /require\s*\(\s*['"]moment['"]\s*\)|from\s+['"]moment['"]/g, replacement: "dayjs", severity: "high", desc: "moment.js (350KB) → dayjs (2KB)" },
  { name: "lodash→native", pattern: /require\s*\(\s*['"]lodash['"]\s*\)|from\s+['"]lodash['"]/g, replacement: "native JS", severity: "medium", desc: "lodash → native Array/Object methods" },
  { name: "axios→fetch", pattern: /require\s*\(\s*['"]axios['"]\s*\)|from\s+['"]axios['"]/g, replacement: "native fetch", severity: "low", desc: "axios → native fetch (Node 18+)" },
  { name: "class→function", pattern: /class\s+\w+\s+extends\s+React\.Component/g, replacement: "function component", severity: "high", desc: "React class component → function + hooks" },
  { name: "propTypes→TS", pattern: /\.propTypes\s*=/g, replacement: "TypeScript types", severity: "medium", desc: "PropTypes → TypeScript interfaces" },
  { name: "enzyme→testing-library", pattern: /from\s+['"]enzyme['"]/g, replacement: "@testing-library/react", severity: "high", desc: "Enzyme (unmaintained) → Testing Library" },
  { name: "tslint→eslint", pattern: /tslint\.json/g, replacement: "eslint", severity: "high", desc: "TSLint (deprecated) → ESLint" },
];

const SKIP = new Set(["node_modules", ".git", "dist", "build", ".next", "__pycache__"]);

interface Hit { pattern: string; file: string; line: number; severity: string; desc: string; replacement: string; }

function scanPatterns(dir: string): Hit[] {
  const hits: Hit[] = [];
  const exts = new Set([".ts", ".tsx", ".js", ".jsx", ".json"]);
  function walk(d: string) {
    try {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, entry.name);
        if (entry.isDirectory() && !SKIP.has(entry.name)) walk(full);
        else if (entry.isFile() && exts.has(extname(entry.name))) {
          try {
            const content = readFileSync(full, "utf-8");
            const lines = content.split("\n");
            for (const p of PATTERNS) {
              for (let i = 0; i < lines.length; i++) {
                if (new RegExp(p.pattern.source, p.pattern.flags).test(lines[i])) {
                  hits.push({ pattern: p.name, file: relative(dir, full), line: i + 1, severity: p.severity, desc: p.desc, replacement: p.replacement });
                }
              }
            }
          } catch {}
        }
      }
    } catch {}
  }
  walk(dir);
  return hits;
}

function checkOutdatedDeps(dir: string): { name: string; current: string; latest: string; type: string }[] {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return [];
  try {
    const out = execSync("npm outdated --json", { encoding: "utf-8", cwd: dir, timeout: 30000, stdio: ["pipe", "pipe", "pipe"] });
    const data = JSON.parse(out || "{}");
    return Object.entries(data).map(([name, info]: [string, any]) => ({
      name, current: info.current || "?", latest: info.latest || "?",
      type: info.type || "dependencies",
    }));
  } catch (e: any) {
    try {
      const data = JSON.parse(e.stdout || "{}");
      return Object.entries(data).map(([name, info]: [string, any]) => ({
        name, current: info.current || "?", latest: info.latest || "?", type: info.type || "dependencies",
      }));
    } catch { return []; }
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("migrate", {
    description: "Migration: /migrate scan|deps|plan",
    handler: async (args, ctx) => {
      const parts = (args || "").trim().split(/\s+/);
      const cmd = parts[0] || "scan";
      const target = parts[1] || ".";

      if (cmd === "scan") {
        if (!existsSync(target)) return `${R}Not found:${RST} ${target}`;
        const hits = scanPatterns(target);
        if (!hits.length) return `${G}✅ No outdated patterns found.${RST}`;
        
        const bySev = { high: hits.filter(h => h.severity === "high"), medium: hits.filter(h => h.severity === "medium"), low: hits.filter(h => h.severity === "low") };
        let out = `${B}${C}🔄 Migration Scan${RST} (${hits.length} findings)\n\n`;
        
        for (const [sev, items] of Object.entries(bySev)) {
          if (!items.length) continue;
          const color = sev === "high" ? R : sev === "medium" ? Y : D;
          out += `  ${color}${B}${sev.toUpperCase()} (${items.length})${RST}\n`;
          const grouped: Record<string, Hit[]> = {};
          for (const h of items) {
            if (!grouped[h.pattern]) grouped[h.pattern] = [];
            grouped[h.pattern].push(h);
          }
          for (const [pat, group] of Object.entries(grouped)) {
            out += `    ${color}${pat}${RST} — ${group[0].desc} (${group.length} occurrences)\n`;
            out += `      → Replace with: ${G}${group[0].replacement}${RST}\n`;
            for (const h of group.slice(0, 3)) {
              out += `      ${D}${h.file}:${h.line}${RST}\n`;
            }
            if (group.length > 3) out += `      ${D}... ${group.length - 3} more${RST}\n`;
          }
          out += "\n";
        }
        return out;
      }

      if (cmd === "deps") {
        const outdated = checkOutdatedDeps(target);
        if (!outdated.length) return `${G}✅ All dependencies up to date.${RST}`;
        let out = `${B}${C}📦 Outdated Dependencies${RST} (${outdated.length})\n\n`;
        for (const d of outdated) {
          const color = d.current.split(".")[0] !== d.latest.split(".")[0] ? R : Y;
          out += `  ${color}${d.name.padEnd(30)}${RST} ${d.current.padEnd(10)} → ${G}${d.latest}${RST}\n`;
        }
        return out;
      }

      if (cmd === "plan") {
        const hits = scanPatterns(target);
        const deps = checkOutdatedDeps(target);
        let out = `${B}${C}📋 Migration Plan${RST}\n\n`;
        
        const high = hits.filter(h => h.severity === "high");
        const med = hits.filter(h => h.severity === "medium");
        const majorDeps = deps.filter(d => d.current.split(".")[0] !== d.latest.split(".")[0]);
        
        let step = 1;
        if (high.length) { out += `  ${step}. ${R}Fix ${high.length} high-severity patterns${RST}\n`; step++; }
        if (majorDeps.length) { out += `  ${step}. ${Y}Upgrade ${majorDeps.length} major dependency versions${RST}\n`; step++; }
        if (med.length) { out += `  ${step}. ${Y}Address ${med.length} medium-severity patterns${RST}\n`; step++; }
        if (deps.length - majorDeps.length > 0) { out += `  ${step}. ${D}Update ${deps.length - majorDeps.length} minor/patch dependencies${RST}\n`; }
        
        if (!hits.length && !deps.length) out += `  ${G}Nothing to migrate!${RST}\n`;
        return out;
      }

      return `${B}${C}🔄 Migration${RST}\n  /migrate scan <dir>  — find outdated patterns\n  /migrate deps <dir>  — outdated dependencies\n  /migrate plan <dir>  — generate migration plan`;
    }
  });

  pi.registerTool({
    name: "migrate_scan",
    description: "Scan for outdated code patterns: CommonJS require, var, callbacks, deprecated libraries (moment, enzyme, tslint).",
    parameters: Type.Object({ path: Type.String({ description: "Project directory" }) }),
    execute: async (_toolCallId, p) => JSON.stringify(scanPatterns(p.path), null, 2),
  });

  pi.registerTool({
    name: "migrate_deps",
    description: "Check for outdated npm dependencies. Returns current vs latest versions.",
    parameters: Type.Object({ path: Type.String({ description: "Project directory" }) }),
    execute: async (_toolCallId, p) => JSON.stringify(checkOutdatedDeps(p.path), null, 2),
  });
}
