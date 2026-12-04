import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addToHistory,
  getPeriodStart,
  groupHistory,
  indexCatalogGenres,
  readHistoryFile,
  summarizeHistory,
} from '../src/pages/listening/history.js';

const twoMinutes = 120_000;
const startOfDecember = new Date(2026, 11, 1);

function exportedTrack(overrides = {}) {
  return {
    ts: startOfDecember.toISOString(),
    ms_played: twoMinutes,
    master_metadata_track_name: 'First Light',
    master_metadata_album_artist_name: 'The Quartet',
    spotify_track_uri: 'spotify:track:1111111111111111111111',
    ...overrides,
  };
}

test('reads supported records, filters non-music and duplicate events, and ignores unrelated fields', () => {
  const music = exportedTrack({ ip_addr: '192.0.2.5' });
  const laterPlay = exportedTrack({ ts: new Date(2026, 11, 2).toISOString() });
  const podcast = exportedTrack({ master_metadata_track_name: null, episode_name: 'Interview' });
  const skipped = exportedTrack({ ms_played: 0 });
  const invalid = exportedTrack({ ts: '2026-12-01T00:00:00' });
  const firstFile = readHistoryFile(`\uFEFF${JSON.stringify([music, podcast, skipped, invalid, null])}`);
  const secondFile = readHistoryFile(JSON.stringify([music, laterPlay]));
  const history = new Map();

  assert.deepEqual(Object.keys(firstFile[0]).sort(), ['artist', 'nameKey', 'playedMs', 'timestamp', 'title', 'trackKey']);
  addToHistory(history, firstFile);
  addToHistory(history, secondFile);

  assert.equal(firstFile.length, 1);
  assert.equal(history.size, 2);
  assert.throws(() => readHistoryFile('{"genres":[]}'), TypeError);
});

test('assigns years and months by local midnight and weeks by Monday across calendar boundaries', () => {
  const dates = [new Date(2023, 11, 31, 23, 59), new Date(2024, 0, 1), new Date(2024, 0, 7, 23, 59)];
  const events = readHistoryFile(JSON.stringify(dates.map(date => exportedTrack({ ts: date.toISOString() }))));
  const { periods, latest } = groupHistory(events);

  assert.equal(periods.year.get(+new Date(2023, 0, 1)).events.length, 1);
  assert.equal(periods.year.get(+new Date(2024, 0, 1)).events.length, 2);
  assert.equal(periods.month.get(+new Date(2023, 11, 1)).events.length, 1);
  assert.equal(periods.week.get(+new Date(2023, 11, 25)).events.length, 1);
  assert.equal(periods.week.get(+new Date(2024, 0, 1)).events.length, 2);
  assert.equal(getPeriodStart(+new Date(2026, 0, 1), 'week'), +new Date(2025, 11, 29));
  assert.equal(latest, +dates[2]);
});

test('ranks by duration and counts overlapping genre coverage once', () => {
  const known = exportedTrack();
  const unknown = exportedTrack({ master_metadata_track_name: 'Elsewhere', spotify_track_uri: null, ms_played: 250_000 });
  const events = readHistoryFile(JSON.stringify([known, known, unknown]));
  const track = { title: 'first  light', artist: 'The Quartet' };
  const catalog = indexCatalogGenres([
    { id: 'jazz', name: 'Jazz', tracks: [track, track] },
    { id: 'fusion', name: 'Fusion', tracks: [track] },
  ]);
  const result = summarizeHistory(events, catalog);

  assert.deepEqual(result.tracks.map(item => [item.title, item.playedMs, item.plays]), [
    ['Elsewhere', 250_000, 1],
    ['First Light', 240_000, 2],
  ]);
  assert.deepEqual(result.genres.map(item => [item.title, item.playedMs]), [['Fusion', 240_000], ['Jazz', 240_000]]);
  assert.equal(result.totalMs, 490_000);
  assert.equal(result.matchedMs, 240_000);
});
