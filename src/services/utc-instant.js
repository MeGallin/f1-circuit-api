// Keep fractional digits out of Date's millisecond truncation. Inputs use UTC Z;
// query schemas remain responsible for deciding which formats the API accepts.
function instant(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})[Tt\s](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/.exec(value);
  if (!match) return null;
  const [, date, hour, minute, second, fraction = ''] = match;
  const base = `${date}T${hour}:${minute}:00.000Z`;
  const ms = Date.parse(base);
  if (
    !Number.isFinite(ms) ||
    new Date(ms).toISOString() !== base ||
    Number(second) > 60 ||
    (second === '60' && (hour !== '23' || minute !== '59'))
  )
    return null;
  return { seconds: ms / 1000 + Number(second), fraction };
}

function compare(left, right) {
  if (left.seconds !== right.seconds) return Math.sign(left.seconds - right.seconds);
  const width = Math.max(left.fraction.length, right.fraction.length);
  const a = left.fraction.padEnd(width, '0');
  const b = right.fraction.padEnd(width, '0');
  return a === b ? 0 : a < b ? -1 : 1;
}

export function compareUtcInstants(left, right) {
  const a = instant(left);
  const b = instant(right);
  return a && b ? compare(a, b) : null;
}

export function exceedsUtcWindow(from, to, seconds) {
  const a = instant(from);
  const b = instant(to);
  return a && b ? compare(b, { ...a, seconds: a.seconds + seconds }) > 0 : false;
}

export function withinTimeBounds(value, from, to) {
  return [
    [from, 1],
    [to, -1],
  ].every(([bound, direction]) => {
    if (!bound) return true;
    // Calendar queries intentionally use date-only, inclusive calendar semantics.
    if (/^\d{4}-\d{2}-\d{2}$/.test(bound))
      return typeof value === 'string' && (direction === 1 ? value >= bound : value <= bound);
    const order = compareUtcInstants(value, bound);
    return order !== null && order * direction >= 0;
  });
}
