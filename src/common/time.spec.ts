import { addDays, todayInDhaka, weekdayOf } from './time';

describe('time helpers', () => {
  it('uses the Dhaka date, not UTC', () => {
    // 20:00 UTC on 12 Dec is 02:00 on 13 Dec in Dhaka
    expect(todayInDhaka(new Date('2026-12-12T20:00:00Z'))).toBe('2026-12-13');
  });
  it('finds weekdays and adds days', () => {
    expect(weekdayOf('2026-12-12')).toBe(6); // Saturday
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});
