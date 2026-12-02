import * as API from '../api.js';

interface ListOptions {
  limit?: number;
  json?: boolean;
}

const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 1000;
export const PAGE_SIZE = 100;
const PAGE_PAUSE_MS = 250;

export function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || Number.isNaN(limit)) return DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error('--limit must be a positive integer');
  }
  if (limit > MAX_LIMIT) {
    throw new Error(
      `--limit can be at most ${MAX_LIMIT}. To open a deck you already know, use: castle get-deck <deck-id>`
    );
  }
  return limit;
}

export type FetchPage = (options: {
  limit: number;
  lastModifiedBefore?: string;
  beforeDeckId?: string;
}) => Promise<any[]>;

// Walks decksForUser (recent_edited, newest first, ties in a fixed deckId order) a
// page at a time until `limit` decks are collected, a page comes back short, or a
// page adds nothing new. A later page resumes after an anchor deck: its lastModified
// as lastModifiedBefore and its deckId as beforeDeckId. The anchor is the last deck
// newer than the page's oldest millisecond, so the next page re-reads that whole
// millisecond (repeats are dropped by deckId). If the anchor was edited or removed in
// between, the server falls back to lastModifiedBefore alone, which still covers the
// oldest millisecond. Only when one millisecond fills the whole page is the anchor the
// page's last deck, the one case a concurrent edit to it can skip its tied decks.
export async function fetchDecksPaged(
  fetchPage: FetchPage,
  limit: number,
  options: { pageSize?: number; pauseMs?: number } = {}
): Promise<any[]> {
  const pageSize = options.pageSize ?? PAGE_SIZE;
  const pauseMs = options.pauseMs ?? PAGE_PAUSE_MS;
  const decks: any[] = [];
  const seen = new Set<string>();
  let cursor: { lastModifiedBefore: string; beforeDeckId: string } | undefined;
  let repeats = 0;

  while (decks.length < limit) {
    if (cursor !== undefined && pauseMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
    const requested = Math.min(pageSize, limit - decks.length + repeats);
    const page = (await fetchPage({ limit: requested, ...cursor })) || [];

    let added = 0;
    for (const deck of page) {
      if (decks.length >= limit) break;
      const id = deck?.deckId;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      decks.push(deck);
      added++;
    }

    if (page.length < requested || added === 0) break;
    const timeOf = (deck: any) =>
      typeof deck?.lastModified === 'string' ? Date.parse(deck.lastModified) : NaN;
    const oldest = timeOf(page[page.length - 1]);
    if (Number.isNaN(oldest)) break;
    let anchorIndex = page.length - 1;
    while (anchorIndex >= 0 && timeOf(page[anchorIndex]) === oldest) anchorIndex--;
    // The oldest millisecond fills the page: resume after the page's last deck. Known
    // residual, accepted: if that deck is edited or removed before the next page, the
    // server falls back to lastModifiedBefore alone and the rest of the tie is skipped.
    if (anchorIndex < 0) anchorIndex = page.length - 1;
    const anchor = page[anchorIndex];
    if (!anchor?.deckId || Number.isNaN(timeOf(anchor))) break;
    const next = { lastModifiedBefore: anchor.lastModified, beforeDeckId: String(anchor.deckId) };
    if (
      cursor !== undefined &&
      cursor.lastModifiedBefore === next.lastModifiedBefore &&
      cursor.beforeDeckId === next.beforeDeckId
    ) {
      break;
    }
    cursor = next;
    repeats = page.length - 1 - anchorIndex;
  }

  return decks;
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatDate(value: string | undefined): string {
  if (!value) return 'unknown';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => `${n}`.padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function oneLine(value: string | undefined, maxLength: number): string {
  const line = (value || '').replace(/\s+/g, ' ').trim();
  if (line.length <= maxLength) return line;
  return `${line.slice(0, Math.max(0, maxLength - 3))}...`;
}

function toListedDeck(deck: any) {
  const cards = Array.isArray(deck.cards) ? deck.cards : [];
  return {
    deckId: deck.deckId,
    title: deck.title || '(untitled)',
    visibility: deck.visibility,
    caption: deck.caption || '',
    lastModified: deck.lastModified,
    playCount: deck.playCount ?? 0,
    playTime: deck.playTime ?? 0,
    cardCount: cards.length,
    initialCardId: deck.initialCard?.cardId,
    initialCardTitle: deck.initialCard?.title || '',
    initialCardImageUrl: deck.initialCard?.backgroundImage?.url,
  };
}

function printText(decks: ReturnType<typeof toListedDeck>[]): void {
  if (decks.length === 0) {
    console.log('No decks found.');
    return;
  }

  for (let i = 0; i < decks.length; i++) {
    const deck = decks[i];
    console.log(`${i + 1}. ${deck.title}`);
    console.log(
      `   deck: ${deck.deckId} | ${deck.visibility} | ${pluralize(deck.cardCount, 'card')} | updated ${formatDate(deck.lastModified)} | ${pluralize(deck.playCount, 'play')}`
    );
    if (deck.caption) {
      console.log(`   ${oneLine(deck.caption, 120)}`);
    }
  }
}

export async function listDecks(userId: string, options: ListOptions = {}): Promise<void> {
  const limit = normalizeLimit(options.limit);
  const decks = (
    await fetchDecksPaged((page) => API.decksForUser(userId, page), limit)
  ).map(toListedDeck);

  if (options.json) {
    console.log(JSON.stringify({ decks }, null, 2));
  } else {
    printText(decks);
  }
}
