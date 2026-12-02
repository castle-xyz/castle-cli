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

export type FetchPage = (options: { limit: number; lastModifiedBefore?: string }) => Promise<any[]>;

function oldestTime(page: any[]): number | undefined {
  let oldest: number | undefined;
  for (const deck of page) {
    const time = deck?.lastModified ? Date.parse(deck.lastModified) : NaN;
    if (Number.isNaN(time)) continue;
    if (oldest === undefined || time < oldest) oldest = time;
  }
  return oldest;
}

// Walks decksForUser (recent_edited, newest first) a page at a time with
// lastModifiedBefore until `limit` decks are collected, a page comes back short,
// or a page adds nothing new.
export async function fetchDecksPaged(
  fetchPage: FetchPage,
  limit: number,
  options: { pageSize?: number; pauseMs?: number } = {}
): Promise<any[]> {
  const pageSize = options.pageSize ?? PAGE_SIZE;
  const pauseMs = options.pauseMs ?? PAGE_PAUSE_MS;
  const decks: any[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;

  while (decks.length < limit) {
    if (cursor !== undefined && pauseMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
    // The first page asks for no more than needed. Later pages ask for a full page:
    // repeats from the boundary millisecond are dropped, so a smaller request could
    // come back all repeats.
    const requested = cursor === undefined ? Math.min(pageSize, limit) : pageSize;
    const page = (await fetchPage({ limit: requested, lastModifiedBefore: cursor })) || [];

    let added = 0;
    for (const deck of page) {
      if (decks.length >= limit) break;
      const id = deck?.deckId;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      decks.push(deck);
      added++;
    }

    if (page.length < requested) break;
    // The server returns decks with lastModified strictly before the cursor, and
    // lastModified comes back at millisecond precision (stored finer). Asking for
    // "before the oldest timestamp + 1 ms" re-fetches the decks that share the oldest
    // millisecond instead of skipping them; the repeats are dropped by deckId above.
    // If a whole page sits in that one millisecond nothing new comes back, so step
    // past it to reach older decks rather than stopping there.
    const oldest = oldestTime(page);
    if (oldest === undefined) break;
    let next: string;
    if (added > 0) {
      next = new Date(oldest + 1).toISOString();
    } else if (cursor === new Date(oldest + 1).toISOString()) {
      next = new Date(oldest).toISOString();
    } else {
      break;
    }
    if (cursor !== undefined && Date.parse(next) >= Date.parse(cursor)) break;
    cursor = next;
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
