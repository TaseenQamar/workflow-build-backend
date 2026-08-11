/** Stamp like `10/07 2:37 PM` for chat + social captions. */
export function formatScheduleStamp(
  date: Date,
  timeZone = 'Asia/Karachi',
): string {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone,
        month: '2-digit',
        day: '2-digit',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      })
        .formatToParts(date)
        .map((p) => [p.type, p.value]),
    );
    const month = parts['month'] ?? '01';
    const day = parts['day'] ?? '01';
    const hour = parts['hour'] ?? '12';
    const minute = parts['minute'] ?? '00';
    const dayPeriod = String(parts['dayPeriod'] ?? 'AM').toUpperCase();
    return `${month}/${day} ${hour}:${minute} ${dayPeriod}`;
  } catch {
    return date.toISOString();
  }
}
