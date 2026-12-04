/** Called inside the index replacement transaction under publication lock.
 * Retention permits one ready compatible cache. Move unchanged rows rather than
 * reinsert their external vector values; PostgreSQL retains unchanged TOAST fields.
 * The old ready cache stays visible until the whole transaction commits.
 */
export async function indexDeltaSource(
  client,
  publicationId,
  embeddingModel,
  { lock = true } = {},
) {
  const result = await client.query(
    `SELECT m.publication_id FROM question_index_manifests m
     JOIN publications p ON p.id=m.publication_id
     WHERE m.status='ready' AND m.embedding_model=$2 AND m.document_count>0
       AND NOT EXISTS(SELECT 1 FROM archive_activation_holds h WHERE h.publication_id=p.id
         AND NOT(COALESCE(p.provenance->'retention_retirement'->>'state','')='retired'
           AND (COALESCE(p.provenance->'retention_retirement'->>'mode','')='rolling'
             OR (length(COALESCE(p.provenance->'retention_retirement'->>'planHash',''))=64
               AND length(COALESCE(p.provenance->'retention_retirement'->>'archiveManifestSha256',''))=64))))
       AND NOT EXISTS(SELECT 1 FROM archive_batches b WHERE b.status='staging'
         AND p.id IN(b.publication_id,b.base_publication))
       AND NOT EXISTS(SELECT 1 FROM enrichment_workspace w
         WHERE p.id IN(w.publication_id,w.base_publication,w.public_at_creation))
       AND NOT EXISTS(SELECT 1 FROM publication_dataset_refs r
         WHERE p.id IN(r.publication_id,r.dataset_publication_id))
       AND (SELECT count(*) FROM question_documents d WHERE d.publication_id=m.publication_id)=m.document_count
     ORDER BY (m.publication_id=$1) DESC,p.created_at DESC,p.id LIMIT 1 ${lock ? 'FOR UPDATE OF m' : ''}`,
    [publicationId, embeddingModel],
  );
  return result.rows[0]?.publication_id || null;
}

const columns = `document_id text,entity_type text,entity_id text,dataset_key text,
  title text,content text,content_hash text,embedding_model text,metadata jsonb`;
const matches = `d.document_id=x.document_id AND d.content_hash=x.content_hash
  AND d.embedding_model=x.embedding_model AND d.content=x.content AND d.title=x.title
  AND d.entity_type=x.entity_type AND d.entity_id=x.entity_id AND d.dataset_key=x.dataset_key
  AND vector_dims(d.embedding)=1536 AND vector_norm(d.embedding)>0`;

// Never send the incoming vectors to an UPDATE: assigning even an equal vector
// would materialize a fresh external value and defeat physical deduplication.
const descriptors = (documents) =>
  JSON.stringify(documents.map(({ embedding: _vector, ...doc }) => doc));

/** Count only raw bytes of vectors actually reusable by the writer. No credit for
 * heap/index pages, other TOAST values, a DROP not applied, or unrelated cache rows.
 * The projection uses a deliberately smaller credit than external tuple/page cost.
 */
export async function reusableIndexVectorBytes(client, documents) {
  const embeddingModel = 'text-embedding-3-small';
  const sourceId = await indexDeltaSource(
    client,
    documents[0]?.publicationId || null,
    embeddingModel,
    { lock: false },
  );
  if (!sourceId) return 0;
  const result = await client.query(
    `SELECT COALESCE(sum(pg_column_size(d.embedding)),0)::text AS reusable_vector_bytes
     FROM question_documents d JOIN jsonb_to_recordset($2::jsonb) AS x(${columns}) ON ${matches}
     WHERE d.publication_id=$1`,
    [sourceId, descriptors(documents.map((doc) => ({ ...doc, embedding_model: embeddingModel })))],
  );
  const bytes = Number(result.rows[0]?.reusable_vector_bytes);
  if (!Number.isSafeInteger(bytes) || bytes < 0)
    throw new Error('Invalid reusable vector measurement.');
  return bytes;
}

export async function pruneIndexTarget(client, publicationId, sourceId, documents) {
  if (sourceId !== publicationId) {
    await client.query('DELETE FROM question_documents WHERE publication_id=$1', [publicationId]);
    return;
  }
  await client.query(
    `DELETE FROM question_documents d WHERE d.publication_id=$1 AND NOT EXISTS(
      SELECT 1 FROM jsonb_to_recordset($2::jsonb) AS x(${columns}) WHERE ${matches})`,
    [publicationId, descriptors(documents)],
  );
}

export async function transferIndexBatch(client, publicationId, sourceId, documents) {
  if (!sourceId) return documents;
  const result = await client.query(
    `UPDATE question_documents d SET publication_id=$1,metadata=x.metadata
     FROM jsonb_to_recordset($3::jsonb) AS x(${columns})
     WHERE d.publication_id=$2 AND ${matches} RETURNING d.document_id`,
    [publicationId, sourceId, descriptors(documents)],
  );
  const reused = new Set(result.rows.map((row) => row.document_id));
  return documents.filter((doc) => !reused.has(doc.document_id));
}

export async function retireIndexSource(client, publicationId, sourceId) {
  if (!sourceId || sourceId === publicationId) return;
  // Retire only the selected compatible cache, never unrelated held work.
  await client.query('DELETE FROM question_documents WHERE publication_id=$1', [sourceId]);
  await client.query(
    `UPDATE question_index_manifests SET status='pending',document_count=0,error_code=NULL,
      completed_at=NULL WHERE publication_id=$1`,
    [sourceId],
  );
}
