import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

const DOC_FILES = [
  "README.md",
  "docs/DEPLOYMENT.md",
  "docs/PARSER_PLUGIN.md",
  "docs/IOS_SHORTCUTS.md",
  "docs/PLAN.md",
  "docs/ARCHITECTURE.md",
];

function extractRelativeMarkdownLinks(markdown: string): string[] {
  // Strip fenced code blocks before scanning links
  const withoutCode = markdown.replace(/```[\s\S]*?```/g, "");
  const links: string[] = [];
  const regex = /\[[^\]]+\]\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(withoutCode)) !== null) {
    const rawTarget = (match[1] ?? "").trim();
    if (
      !rawTarget ||
      rawTarget.startsWith("http://") ||
      rawTarget.startsWith("https://") ||
      rawTarget.startsWith("mailto:") ||
      rawTarget.startsWith("#")
    ) {
      continue;
    }
    const pathOnly = rawTarget.split("#")[0]?.split("?")[0] ?? "";
    if (pathOnly) {
      links.push(pathOnly);
    }
  }
  return links;
}

describe("Open-source documentation & repository hygiene contracts", () => {
  it("includes an MIT LICENSE at repository root", () => {
    const licensePath = resolve(ROOT, "LICENSE");
    expect(existsSync(licensePath)).toBe(true);
    const content = readFileSync(licensePath, "utf8");
    expect(content).toContain("MIT License");
    expect(content).toContain("Permission is hereby granted, free of charge");
  });

  it("has zero broken relative markdown links across core documentation", () => {
    const broken: string[] = [];
    for (const relDoc of DOC_FILES) {
      const absDoc = resolve(ROOT, relDoc);
      expect(existsSync(absDoc), `Missing doc: ${relDoc}`).toBe(true);
      const content = readFileSync(absDoc, "utf8");
      const links = extractRelativeMarkdownLinks(content);
      for (const link of links) {
        const target = resolve(dirname(absDoc), link);
        if (!existsSync(target)) {
          broken.push(`${relDoc} -> ${link}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it("keeps README and open-source docs free of real tokens or private paths", () => {
    for (const relDoc of DOC_FILES) {
      const content = readFileSync(resolve(ROOT, relDoc), "utf8");
      expect(content).not.toMatch(/msl_[a-f0-9]{16,}/i);
      expect(content).not.toMatch(/sk-[a-zA-Z0-9]{20,}/);
    }
    const readme = readFileSync(resolve(ROOT, "README.md"), "utf8");
    expect(readme).toContain("docs/DEPLOYMENT.md");
    expect(readme).toContain("docs/PARSER_PLUGIN.md");
    expect(readme).toContain("docs/IOS_SHORTCUTS.md");
    expect(readme).toContain("LICENSE");
    expect(readme).not.toContain("M0（当前第一站 · 闸门）");
  });
});
