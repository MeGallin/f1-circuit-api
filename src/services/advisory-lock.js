/** Validate a session-lock acknowledgement; only its caller owns connection release. */
export async function tryAdvisoryLock(client, acquire) {
  try {
    const result = await acquire();
    const locked = result?.rows?.[0]?.locked;
    if (locked !== true && locked !== false)
      throw Object.assign(new Error('Advisory lock acquisition outcome is unknown.'), {
        discardConnection: true,
      });
    return locked;
  } catch (error) {
    // The server may have acquired the lock before acknowledgement was lost.
    client.retentionDiscard = true;
    throw error;
  }
}
