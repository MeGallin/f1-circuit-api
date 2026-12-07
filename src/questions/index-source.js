import { ApiError } from '../errors/api-error.js';
import { buildQuestionDocuments } from './document-builder.js';
const unavailable = (message) =>
  new ApiError(503, 'SERVICE_UNAVAILABLE', message || 'Question index source unavailable.');

async function projectionRows(client, cursor, sql, values, consume) {
  let opened = false,
    primary;
  try {
    await client.query(`DECLARE ${cursor} NO SCROLL CURSOR WITHOUT HOLD FOR ${sql}`, values);
    opened = true;
    while (true) {
      const rows = (await client.query(`FETCH FORWARD 100 FROM ${cursor}`)).rows;
      if (!rows.length) break;
      for (const row of rows) consume(row);
    }
  } catch (error) {
    primary = error;
  } finally {
    if (opened)
      try {
        await client.query(`CLOSE ${cursor}`);
      } catch (error) {
        primary ||= error;
      }
  }
  if (primary) throw primary;
}

/** Same document builder and semantic/coverage selection as QuestionIndexer.prepare,
 * over all current facts plus replacements, never over assumed legacy-cache coverage. */
export async function projectedIndexDocuments(client, publicationId, incoming = []) {
  if (
    !Array.isArray(incoming) ||
    incoming.some((set) => typeof set?.key !== 'string' || !Array.isArray(set.items))
  )
    throw unavailable('Invalid incoming question index source.');
  const replacements = new Map(incoming.map((set) => [set.key, set]));
  const sets = new Map();
  let inputBytes = 0,
    semanticRows = 0;
  const account = (row) => {
    inputBytes += Buffer.byteLength(JSON.stringify(row));
    if (inputBytes > 32000000)
      throw unavailable('Index projection input exceeds its bounded budget.');
  };
  if (publicationId) {
    await projectionRows(
      client,
      'capacity_metadata',
      `SELECT d.key,d.schema_name,d.coverage,d.verification,d.evidence_id,
        octet_length(d.metadata::text)>262144 AS too_large,
        CASE WHEN octet_length(d.metadata::text)<=262144 THEN d.metadata ELSE NULL END AS metadata,
        (SELECT count(*)::int FROM normalized_records r WHERE r.publication_id=d.publication_id AND r.dataset_key=d.key) AS record_count
       FROM datasets d WHERE d.publication_id=$1 AND NOT(d.key=ANY($2::text[])) ORDER BY d.key`,
      [publicationId, [...replacements.keys()]],
      (row) => {
        if (row.too_large || sets.size >= 10000)
          throw unavailable('Index projection dataset limit.');
        account(row);
        sets.set(row.key, {
          ...row.metadata,
          key: row.key,
          schema: row.schema_name,
          coverage: row.coverage,
          verification: row.verification,
          evidenceId: row.evidence_id,
          recordCount: row.record_count,
          items: [],
        });
      },
    );
    const semanticKeys = [...sets.keys()].filter((key) => /^(profile|event|events):/.test(key));
    if (semanticKeys.length)
      await projectionRows(
        client,
        'capacity_semantic',
        `SELECT dataset_key,CASE WHEN octet_length(payload::text)<=1048576 THEN payload ELSE NULL END AS payload
         FROM normalized_records WHERE publication_id=$1 AND dataset_key=ANY($2::text[]) ORDER BY dataset_key,ordinal,id`,
        [publicationId, semanticKeys],
        (row) => {
          if (!row.payload || !sets.has(row.dataset_key) || ++semanticRows > 10000)
            throw unavailable('Index projection semantic limit.');
          account(row);
          sets.get(row.dataset_key).items.push(row.payload);
        },
      );
  }
  for (const [key, set] of replacements) {
    account(set);
    sets.set(
      key,
      /^(profile|event|events):/.test(key)
        ? set
        : {
            ...set,
            recordCount: set.items.length,
            items: [],
          },
    );
  }
  if (sets.size > 10000) throw unavailable('Index projection dataset limit.');
  let retentionWindow = sets.get('seasons')?.retentionWindow;
  if (!retentionWindow && publicationId)
    retentionWindow = (
      await client.query('SELECT provenance FROM publications WHERE id=$1', [publicationId])
    ).rows[0]?.provenance?.season_retention;
  const documents = buildQuestionDocuments({
    publicationId: '00000000-0000-0000-0000-000000000000',
    retentionWindow,
    sets: [...sets.values()],
  });
  if (
    !documents.length ||
    documents.length > 10000 ||
    documents.reduce((sum, doc) => sum + doc.content.length, 0) > 4000000
  )
    throw unavailable('Projected complete question index exceeds its build limits.');
  return documents;
}
