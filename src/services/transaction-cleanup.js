/** Preserve the transaction's primary error and discard an unverified connection. */
export async function rollbackAfterFailure(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
    client.retentionDiscard = true;
  }
}
