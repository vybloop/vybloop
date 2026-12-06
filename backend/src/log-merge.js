// A page of log history with Loop's own build lines among it. Both newest
// first. The page reaches back to its oldest line when there's more before
// it, else to the start of the range; build lines from that stretch belong
// on it, and `next` (ms, exclusive) says where the page before it ends.
export const MAX_PAGE = 600;

// page: logHistory.search()'s answer; builds(from, to): build lines in
// [from, to) ms, newest first; start, end: the range asked for.
export function mergeBuildLines(page, builds, { start, end }) {
  const at = l => Date.parse(l.time);
  const back = page.more ? page.next ?? (page.lines.length ? at(page.lines.at(-1)) + 1 : start) : start;
  // From the same millisecond the next page will end at, so none falls between.
  const lines = [...page.lines, ...builds(page.more ? back - 1 : start, end)].sort((a, b) => at(b) - at(a));
  if (lines.length <= MAX_PAGE) return { ...page, lines, ...(page.more ? { next: back } : {}) };
  const kept = lines.slice(0, MAX_PAGE);
  return { ...page, lines: kept, more: true, next: at(kept.at(-1)) + 1 };
}
