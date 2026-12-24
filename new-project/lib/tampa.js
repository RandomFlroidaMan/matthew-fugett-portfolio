export const zone = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York', dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23'
});

// Convert Tampa's calendar time independently for each date, including DST.
// Use the first occurrence of a repeated hour. Reject nonexistent local times.
export function tampa(dayUTC, time) {
  const date = new Date(dayUTC).toISOString().slice(0, 10);
  const local = date + ' ' + time;
  for (const offset of ['-04:00', '-05:00']) {
    const instant = Date.parse(date + 'T' + time + ':00' + offset);
    if (Number.isFinite(instant) && zone.format(instant) === local) return instant;
  }
  throw new RangeError('Choose a valid Tampa time.');
}
