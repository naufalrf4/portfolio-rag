const TIMESTAMP_REVISION_PATTERN =
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})[T ](?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2})(?:\.\d+)?(?<zone>Z|[+-](?:(?:0\d|1[0-3])(?::?\d{2})?|14(?::?00)?))$/i;

export function isTimestampRevision(value: string): boolean {
  const match = TIMESTAMP_REVISION_PATTERN.exec(value);
  if (!match?.groups) return false;

  const year = Number(match.groups.year);
  const month = Number(match.groups.month);
  const day = Number(match.groups.day);
  const hour = Number(match.groups.hour);
  const minute = Number(match.groups.minute);
  const second = Number(match.groups.second);
  const zone = match.groups.zone!;
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  if (zone.toUpperCase() !== "Z") {
    const offset = zone.slice(1).replace(":", "");
    if (offset.length === 4 && Number(offset.slice(2)) > 59) return false;
  }

  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= daysInMonth[month - 1]! && Number.isFinite(Date.parse(value));
}
