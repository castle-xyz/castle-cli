import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchDecksPaged, normalizeLimit, MAX_LIMIT, type FetchPage } from '../src/commands/list.js';

const BASE = Date.parse('2026-12-01T00:00:00.000Z');

// Decks newest first, one per millisecond unless `times` says otherwise.
function makeDecks(count: number, times?: (i: number) => number) {
  return Array.from({ length: count }, (_, i) => ({
    deckId: `deck-${i}`,
    lastModified: new Date(times ? times(i) : BASE - i).toISOString(),
  }));
}

// Mirrors decksForUser with filter recent_edited: ordered by lastModified desc,
// lastModifiedBefore is a strict `<`, and the server caps limit at 100.
function fakeServer(decks: { deckId: string; lastModified: string }[]) {
  const calls: { limit: number; lastModifiedBefore?: string }[] = [];
  const fetchPage: FetchPage = async ({ limit, lastModifiedBefore }) => {
    calls.push({ limit, lastModifiedBefore });
    assert.ok(limit <= 100, `requested ${limit} decks in one call`);
    const sorted = [...decks].sort((a, b) => Date.parse(b.lastModified) - Date.parse(a.lastModified));
    const filtered = lastModifiedBefore
      ? sorted.filter((d) => Date.parse(d.lastModified) < Date.parse(lastModifiedBefore))
      : sorted;
    return filtered.slice(0, limit);
  };
  return { fetchPage, calls };
}

const ids = (decks: any[]) => decks.map((d) => d.deckId);

test('stops on a short page', async () => {
  const all = makeDecks(150);
  const server = fakeServer(all);
  const decks = await fetchDecksPaged(server.fetchPage, 1000, { pauseMs: 0 });
  assert.deepEqual(ids(decks), ids(all));
  assert.equal(server.calls.length, 2);
  assert.equal(server.calls[0].lastModifiedBefore, undefined);
  assert.ok(server.calls[1].lastModifiedBefore);
});

test('an exact multiple of the page size ends on the empty page', async () => {
  const all = makeDecks(200);
  const server = fakeServer(all);
  const decks = await fetchDecksPaged(server.fetchPage, 1000, { pauseMs: 0 });
  assert.deepEqual(ids(decks), ids(all));
  assert.equal(server.calls.length, 3);
});

test('stops at --limit without an extra request', async () => {
  const all = makeDecks(500);
  const server = fakeServer(all);
  const decks = await fetchDecksPaged(server.fetchPage, 100, { pauseMs: 0 });
  assert.deepEqual(ids(decks), ids(all.slice(0, 100)));
  assert.equal(server.calls.length, 1);

  const smaller = fakeServer(all);
  const first = await fetchDecksPaged(smaller.fetchPage, 20, { pauseMs: 0 });
  assert.equal(first.length, 20);
  assert.deepEqual(smaller.calls, [{ limit: 20, lastModifiedBefore: undefined }]);

  const partial = fakeServer(all);
  const some = await fetchDecksPaged(partial.fetchPage, 250, { pauseMs: 0 });
  assert.deepEqual(ids(some), ids(all.slice(0, 250)));
  assert.equal(partial.calls.length, 3);
});

test('decks sharing the boundary millisecond are not skipped or repeated', async () => {
  // Five decks per millisecond, so every page boundary falls inside a tie.
  const all = makeDecks(230, (i) => BASE - Math.floor(i / 5));
  const server = fakeServer(all);
  const decks = await fetchDecksPaged(server.fetchPage, 1000, { pauseMs: 0 });
  assert.equal(decks.length, 230);
  assert.equal(new Set(ids(decks)).size, 230);
});

test('a page that makes no progress stops the loop', async () => {
  // 150 decks in one millisecond: the cursor cannot page inside it.
  const all = makeDecks(150, () => BASE);
  const server = fakeServer(all);
  const decks = await fetchDecksPaged(server.fetchPage, 1000, { pauseMs: 0 });
  assert.equal(decks.length, 100);
  assert.equal(server.calls.length, 3);
});

test('a full page in one millisecond steps past it to the older decks', async () => {
  // 120 decks in one millisecond, then 30 older ones: the 20 that do not fit in a
  // page of that millisecond are unreachable, but the older decks still list.
  const all = [
    ...makeDecks(120, () => BASE),
    ...makeDecks(30, (i) => BASE - 10 - i).map((d) => ({ ...d, deckId: `old-${d.deckId}` })),
  ];
  const server = fakeServer(all);
  const decks = await fetchDecksPaged(server.fetchPage, 1000, { pauseMs: 0 });
  assert.equal(decks.length, 130);
  assert.equal(new Set(ids(decks)).size, 130);
  assert.equal(decks.filter((d) => d.deckId.startsWith('old-')).length, 30);
});

test('a server that ignores the cursor cannot loop', async () => {
  const all = makeDecks(100);
  let calls = 0;
  const decks = await fetchDecksPaged(
    async ({ limit }) => {
      calls++;
      return all.slice(0, limit);
    },
    1000,
    { pauseMs: 0 }
  );
  assert.equal(decks.length, 100);
  assert.equal(calls, 3);
});

test('a saturated millisecond that still adds a deck steps past it', async () => {
  // One newer deck, 100 in one millisecond, two older: page 2 adds the 100th tied
  // deck but cannot move the cursor, so the walk must still step past.
  const all = [
    { deckId: 'newest', lastModified: new Date(BASE + 5).toISOString() },
    ...makeDecks(100, () => BASE),
    { deckId: 'old-1', lastModified: new Date(BASE - 10).toISOString() },
    { deckId: 'old-2', lastModified: new Date(BASE - 11).toISOString() },
  ];
  const server = fakeServer(all);
  const decks = await fetchDecksPaged(server.fetchPage, 1000, { pauseMs: 0 });
  assert.equal(decks.length, 103);
  assert.equal(new Set(ids(decks)).size, 103);
});

test('a page with no usable timestamps stops the loop', async () => {
  const all = Array.from({ length: 100 }, (_, i) => ({ deckId: `deck-${i}`, lastModified: null }));
  let calls = 0;
  const decks = await fetchDecksPaged(
    async () => {
      calls++;
      return all;
    },
    1000,
    { pauseMs: 0 }
  );
  assert.equal(decks.length, 100);
  assert.equal(calls, 1);
});

test('--limit is bounded', () => {
  assert.equal(normalizeLimit(undefined), 20);
  assert.equal(normalizeLimit(MAX_LIMIT), MAX_LIMIT);
  assert.throws(() => normalizeLimit(MAX_LIMIT + 1), /at most 1000/);
  assert.throws(() => normalizeLimit(3330), /castle get-deck/);
  assert.throws(() => normalizeLimit(0), /positive integer/);
  assert.throws(() => normalizeLimit(1.5), /positive integer/);
});
