import { DateTime } from 'luxon';

export type Hours = Record<number, [string, string][]>;
export interface Branch {
  _id: string; tenant: string; name: string; zone: string; hours: Hours;
  holidays: string[]; cancellationMinutes: number; address: string; contact: string; facilities: string[];
}
export interface Service {
  _id: string; tenant: string; name: string; category: string; skill: string; minutes: number;
  prep: number; cleanup: number; cents: number; resources: string[];
  branches: Record<string, number>;
}
export interface Employee {
  _id: string; tenant: string; name: string; skills: string[]; schedules: Record<string, Hours>;
  leave: { start: number; end: number }[];
}
export interface Resource { _id: string; tenant: string; branch: string; kind: string; name: string }
export interface Segment { service: string; employee: string; resources: string[]; start: number; end: number }
export interface Booking {
  _id: string; tenant: string; branch: string; customer: string; start: number; end: number;
  segments: Segment[]; serviceIds: string[]; total: number; due: number;
  status: 'held' | 'confirmed' | 'cancelled' | 'completed' | 'expired'; expires: number; paid: number; reminderFor?: number;
}
export const minute = 60_000;
export const overlap = (a: {start:number;end:number}, b: {start:number;end:number}) =>
  a.start < b.end && b.start < a.end;
export const active = (b: Booking, now: number) =>
  b.status === 'confirmed' || (b.status === 'held' && b.expires > now);

function inside(hours: Hours, zone: string, start: number, end: number) {
  const local = DateTime.fromMillis(start, { zone });
  return (hours[local.weekday] ?? []).some(([open, close]) => {
    const day = local.toISODate();
    const from = DateTime.fromISO(day + 'T' + open, { zone });
    const to = close === '24:00'
      ? local.startOf('day').plus({ days: 1 })
      : DateTime.fromISO(day + 'T' + close, { zone });
    return from.isValid && to.isValid && start >= from.toMillis() && end <= to.toMillis();
  });
}

export function plan(branch: Branch, services: Service[], employees: Employee[], resources: Resource[],
  occupied: Segment[], start: number, preferred?: string): Segment[] | null {
  if (branch.holidays.includes(DateTime.fromMillis(start, { zone: branch.zone }).toISODate() ?? '')) return null;
  const result: Segment[] = [];
  for (const [index, service] of services.entries()) {
    const from = result.at(-1)?.end ?? start;
    const end = from + (service.prep + service.minutes + service.cleanup) * minute;
    if (!(branch._id in service.branches) || !inside(branch.hours, branch.zone, from, end)) return null;
    const window = { start: from, end };
    const busy = occupied.filter(segment => overlap(segment, window));
    const employee = employees.find(person =>
      (index !== 0 || !preferred || person._id === preferred) &&
      person.skills.includes(service.skill) &&
      inside(person.schedules[branch._id] ?? {}, branch.zone, from, end) &&
      !person.leave.some(leave => overlap(leave, window)) &&
      !busy.some(segment => segment.employee === person._id));
    if (!employee) return null;
    const assigned: string[] = [];
    for (const kind of service.resources) {
      const resource = resources.find(item => item.branch === branch._id && item.kind === kind &&
        !assigned.includes(item._id) && !busy.some(segment => segment.resources.includes(item._id)));
      if (!resource) return null;
      assigned.push(resource._id);
    }
    result.push({ service: service._id, employee: employee._id, resources: assigned, ...window });
  }
  return result;
}
