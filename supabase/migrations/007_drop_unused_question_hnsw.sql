-- Ask ranks by combined name/lexical/cosine score and already scans exact vectors.
-- HNSW is not used by that query. Keep vectors, lexical indexes and all facts.
-- Unapplied source migration: deployment/DDL requires separate authorization.
DROP INDEX IF EXISTS public.question_documents_embedding_hnsw;
