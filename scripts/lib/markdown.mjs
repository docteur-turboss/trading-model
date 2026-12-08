/** GitHub heading anchors of a Markdown text (fences skipped, duplicates suffixed -1, -2). */
export function headingSlugs(text) {
  const seen = new Map();
  const slugs = new Set();
  for (const [, title] of text.replace(/^(```|~~~)[\s\S]*?^\1/gm, '').matchAll(/^#{1,6}\s+(.+?)\s*#*$/gm)) {
    const slug = title.trim().toLowerCase().replace(/[^\p{L}\p{N}_\- ]/gu, '').replaceAll(' ', '-');
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    slugs.add(n ? `${slug}-${n}` : slug);
  }
  return slugs;
}
