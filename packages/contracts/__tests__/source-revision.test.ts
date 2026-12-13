import { describe, expect, test } from 'bun:test';
import { isTimestampRevision } from '../src';

describe('source revision timestamp validation', () => {
  test('accepts ISO and PostgreSQL timestamp representations', () => {
    expect(isTimestampRevision('2026-12-13T06:00:00.123Z')).toBe(true);
    expect(isTimestampRevision('2026-12-13 13:00:00.123+07')).toBe(true);
    expect(isTimestampRevision('2026-12-13T13:00:00.123+07')).toBe(true);
    expect(isTimestampRevision('2026-12-13T06:00:00.123+00')).toBe(true);
  });

  test('rejects numeric and invalid timestamp strings', () => {
    expect(isTimestampRevision('1')).toBe(false);
    expect(isTimestampRevision('1797138000123')).toBe(false);
    expect(isTimestampRevision('infinity')).toBe(false);
    expect(isTimestampRevision('-infinity')).toBe(false);
    expect(isTimestampRevision('2026-02-31T12:00:00Z')).toBe(false);
    expect(isTimestampRevision('2026-12-13T12:00:00+14:30')).toBe(false);
    expect(isTimestampRevision('2026-12-13T12:00:00+07:60')).toBe(false);
    expect(isTimestampRevision('2026-12-13T12:00:00')).toBe(false);
    expect(isTimestampRevision('2026-12-13 12:00:00.123')).toBe(false);
    expect(isTimestampRevision('13/12/2026 12:00:00 WIB')).toBe(false);
  });
});
