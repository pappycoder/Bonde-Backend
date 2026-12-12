import { BadRequestException } from '@nestjs/common';

export const REPORTING_TIMEZONE = 'Africa/Lagos';
const DAY = 86400000;
const OFFSET = 3600000;
export const localDate = (date: Date) =>
  new Date(date.getTime() + OFFSET).toISOString().slice(0, 10);
export function calendarDate(value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new BadRequestException('Use YYYY-MM-DD dates');
  const utc = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(utc.getTime()) || utc.toISOString().slice(0, 10) !== value)
    throw new BadRequestException('Invalid calendar date');
  return new Date(utc.getTime() - OFFSET);
}
export function reportingPeriod(
  input: { preset?: string; from?: string; to?: string },
  now = new Date(),
) {
  const preset = input.preset ?? '30d';
  const today = calendarDate(localDate(now));
  let from: Date;
  let to: Date;
  if (preset === 'custom') {
    if (!input.from || !input.to)
      throw new BadRequestException('Custom range requires from and to');
    from = calendarDate(input.from);
    to = new Date(calendarDate(input.to).getTime() + DAY);
    if (to > new Date(today.getTime() + DAY))
      throw new BadRequestException('Future dates are not reportable');
  } else {
    if (input.from || input.to) throw new BadRequestException('Dates require the custom preset');
    to = now;
    if (preset === 'today') from = today;
    else if (preset === '7d' || preset === '30d')
      from = new Date(today.getTime() - (preset === '7d' ? 6 : 29) * DAY);
    else if (preset === 'month') from = calendarDate(`${localDate(now).slice(0, 7)}-01`);
    else throw new BadRequestException('Unknown reporting preset');
  }
  if (to > now) to = now;
  if (from >= to || to.getTime() - from.getTime() > 366 * DAY)
    throw new BadRequestException('Range must be positive and no longer than 366 days');
  return { preset, from, to, timezone: REPORTING_TIMEZONE, snapshotAt: to };
}
