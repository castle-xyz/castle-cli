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

// Mirrors decksForUser with filter recent_edited: ordered by (lastModified, deckId)
// desc and limit capped at 100. With beforeDeckId naming a deck that still has the
// cursor's timestamp, the page resumes right after that deck; otherwise
// lastModifiedBefore alone is a strict `<`.
type Row = { deckId: string; lastModified: string };
const newestFirst = (a: Row, b: Row) =>
  Date.parse(b.lastModified) - Date.parse(a.lastModified) ||
  (a.deckId < b.deckId ? 1 : a.deckId > b.deckId ? -1 : 0);

function fakeServer(decks: Row[]) {
  const calls: { limit: number; lastModifiedBefore?: string; beforeDeckId?: string }[] = [];
  const fetchPage: FetchPage = async ({ limit, lastModifiedBefore, beforeDeckId }) => {
    calls.push({ limit, lastModifiedBefore, beforeDeckId });
    assert.ok(limit <= 100, `requested ${limit} decks in one call`);
    const sorted = [...decks].sort(newestFirst);
    let filtered = sorted;
    if (lastModifiedBefore) {
      const cursorMs = Date.parse(lastModifiedBefore);
      const anchor = beforeDeckId ? sorted.find((d) => d.deckId === beforeDeckId) : undefined;
      filtered =
        anchor && Date.parse(anchor.lastModified) === cursorMs
          ? sorted.filter((d) => newestFirst(anchor, d) < 0)
          : sorted.filter((d) => Date.parse(d.lastModified) < cursorMs);
    }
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
  assert.deepEqual(smaller.calls, [{ limit: 20, lastModifiedBefore: undefined, beforeDeckId: undefined }]);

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

test('a tie across a page break resumes inside it with beforeDeckId', async () => {
  // Ten newer decks, 250 in one millisecond, 30 older: page breaks at 100 and 200
  // fall inside the tie.
  const all = [
    ...makeDecks(10, (i) => BASE + 10 - i).map((d) => ({ ...d, deckId: `new-${d.deckId}` })),
    ...makeDecks(250, () => BASE).map((d) => ({ ...d, deckId: `tie-${String(d.deckId).padStart(8, '0')}` })),
    ...makeDecks(30, (i) => BASE - 10 - i).map((d) => ({ ...d, deckId: `old-${d.deckId}` })),
  ];
  const server = fakeServer(all);
  const decks = await fetchDecksPaged(server.fetchPage, 1000, { pauseMs: 0 });
  assert.deepEqual(ids(decks), ids([...all].sort(newestFirst)));
  assert.deepEqual(server.calls[0], { limit: 100, lastModifiedBefore: undefined, beforeDeckId: undefined });
  // Every later page names an anchor deck the walk has already listed.
  for (const call of server.calls.slice(1)) {
    const anchor = decks.find((d) => d.deckId === call.beforeDeckId);
    assert.ok(anchor, `cursor ${call.beforeDeckId} was not listed`);
    assert.equal(call.lastModifiedBefore, anchor.lastModified);
  }
});

test('a cursor deck edited between pages falls back without looping', async () => {
  const all = makeDecks(250);
  const server = fakeServer(all);
  let calls = 0;
  const decks = await fetchDecksPaged(
    async (page) => {
      calls++;
      const rows = await server.fetchPage(page);
      // After page 1 is served, its last deck is edited to the top of the list.
      if (calls === 1) all[99] = { ...all[99], lastModified: new Date(BASE + 1000).toISOString() };
      return rows;
    },
    1000,
    { pauseMs: 0 }
  );
  assert.equal(decks.length, 250);
  assert.equal(new Set(ids(decks)).size, 250);
  assert.equal(calls, 3);
});

test('a cursor deck edited between pages does not skip decks tied with the boundary', async () => {
  // Page 1 ends on the first of two decks sharing a millisecond; the deck before it
  // (the anchor) and the boundary deck are both edited before page 2.
  const all = [
    ...makeDecks(99),
    { deckId: 'tie-b', lastModified: new Date(BASE - 99).toISOString() },
    { deckId: 'tie-a', lastModified: new Date(BASE - 99).toISOString() },
    ...makeDecks(20, (i) => BASE - 200 - i).map((d) => ({ ...d, deckId: `old-${d.deckId}` })),
  ];
  const server = fakeServer(all);
  let calls = 0;
  const decks = await fetchDecksPaged(
    async (page) => {
      calls++;
      const rows = await server.fetchPage(page);
      if (calls === 1) {
        assert.equal(rows[rows.length - 1].deckId, 'tie-b');
        for (const id of ['deck-98', 'tie-b']) {
          const i = all.findIndex((d) => d.deckId === id);
          all[i] = { ...all[i], lastModified: new Date(BASE + 1000).toISOString() };
        }
      }
      return rows;
    },
    1000,
    { pauseMs: 0 }
  );
  assert.ok(ids(decks).includes('tie-a'), 'tie-a was skipped');
  assert.equal(decks.length, 121);
  assert.equal(new Set(ids(decks)).size, 121);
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
  assert.equal(calls, 2);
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
