import { hash } from './dataset.js';

const integer = (value) =>
  /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : null;

/** Independent source collection evidence, never inferred from normalized rows.
 * Supports round-result and complete season-result pagination (archive imports).
 * Missing, drifting, overlapping or truncated pages fail closed. */
export function classificationCompleteness(bundle) {
  const { race } = bundle;
  const paths = [
    `/ergast/f1/${race.season}/${race.round}/results.json`,
    `/ergast/f1/${race.season}/results.json`,
  ];
  for (const path of paths) {
    const pages = [];
    for (const observation of bundle.observations || []) {
      let url;
      try {
        url = new URL(observation.url);
      } catch {
        continue;
      }
      if (url.origin !== 'https://api.jolpi.ca' || url.pathname !== path) continue;
      const data = observation.payload?.MRData;
      const offset = integer(data?.offset);
      const total = integer(data?.total);
      if (
        offset === null ||
        total === null ||
        offset !== integer(url.searchParams.get('offset')) ||
        !Array.isArray(data?.RaceTable?.Races)
      )
        return null;
      pages.push({
        offset,
        total,
        races: data.RaceTable.Races,
        checksum: hash(observation.payload),
      });
    }
    if (!pages.length) continue;
    pages.sort((a, b) => a.offset - b.offset);
    const total = pages[0].total;
    if (total < 1 || total > 100000) return null;
    let received = 0;
    const selected = [];
    const identities = new Set();
    for (const page of pages) {
      if (page.offset !== received || page.total !== total) return null;
      for (const sourceRace of page.races) {
        if (String(sourceRace.season) !== String(race.season) || !Array.isArray(sourceRace.Results))
          return null;
        for (const row of sourceRace.Results) {
          const id = `${sourceRace.round}:${row.Driver?.driverId}`;
          if (!row.Driver?.driverId || identities.has(id)) return null;
          identities.add(id);
          received++;
          if (String(sourceRace.round) === String(race.round)) selected.push(row);
        }
      }
    }
    if (received !== total || !selected.length) return null;
    // Binding the complete collection to this bundle detects a prefix even when
    // normalization has marked its race session completed.
    if (hash(selected) !== hash(race.Results || [])) return null;
    return {
      provider: 'jolpica',
      expectedCount: selected.length,
      sourceTotal: total,
      sourcePath: path,
      pageChecksums: pages.map((page) => page.checksum),
    };
  }
  return null;
}
