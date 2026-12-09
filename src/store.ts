import { DateTime } from 'luxon';
import { MongoClient, type ClientSession, type Db } from 'mongodb';
import { randomUUID } from 'node:crypto';
import { active, minute, plan, type Branch, type Service, type Employee, type Resource, type Booking } from './schedule.js';

export class Problem extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export interface User {
  _id: string; email: string; hash: string; name: string; tenant: string;
  role: 'super' | 'owner' | 'manager' | 'receptionist' | 'provider' | 'customer'; branches: string[];
}
export interface Tenant { _id: string; name: string; revision: number }
export interface Payment {
  _id: string; tenant: string; booking: string; cents: number; status: 'paid' | 'review' | 'refunded'; at: number;
}
export interface Alert {
  _id: string; tenant: string; customer: string; message: string; at: number;
}
export interface WaitlistEntry {
  _id: string; tenant: string; customer: string; branch: string; date: string; services: string[];
}
export const scoped = (user: User, tenant: string, branch: string) =>
  user.role === 'super' || (user.tenant === tenant &&
    (['owner', 'customer'].includes(user.role) || user.branches.includes(branch)));
export const mayRead = (user: User, b: Booking) => scoped(user, b.tenant, b.branch) &&
  (user.role !== 'customer' || b.customer === user._id) &&
  (user.role !== 'provider' || b.segments.some(s => s.employee === user._id));

export class Store {
  readonly client: MongoClient;
  readonly db: Db;
  constructor(uri: string, name: string) {
    this.client = new MongoClient(uri);
    this.db = this.client.db(name);
  }
  get branches() { return this.db.collection<Branch>('branches'); }
  get tenants() { return this.db.collection<Tenant>('tenants'); }
  get services() { return this.db.collection<Service>('services'); }
  get employees() { return this.db.collection<Employee>('employees'); }
  get resources() { return this.db.collection<Resource>('resources'); }
  get bookings() { return this.db.collection<Booking>('bookings'); }
  get users() { return this.db.collection<User>('users'); }
  get payments() { return this.db.collection<Payment>('payments'); }
  get alerts() { return this.db.collection<Alert>('alerts'); }
  get waitlist() { return this.db.collection<WaitlistEntry>('waitlist'); }
  async init() {
    await Promise.all([
      this.users.createIndex({ email: 1 }, { unique: true }),
      this.bookings.createIndex({ tenant: 1, start: 1, end: 1, status: 1 }),
      this.bookings.createIndex({ status: 1, expires: 1 }),
      this.payments.createIndex({ tenant: 1, at: 1 }),
      this.bookings.createIndex({ status: 1, start: 1 }),
      this.alerts.createIndex({ tenant: 1, customer: 1, at: -1 }),
      this.waitlist.createIndex({ tenant: 1, branch: 1, date: 1 }),
      ...[this.branches, this.employees, this.services, this.resources].map(c => c.createIndex({ tenant: 1 }))
    ]);
  }
  async locked<T>(tenant: string, fn: (session: ClientSession) => Promise<T>) {
    return this.client.withSession(session => session.withTransaction(async () => {
      // Every scheduling write takes the same tenant document write lock before reading occupancy.
      const row = await this.tenants.updateOne({ _id: tenant }, { $inc: { revision: 1 } }, { session });
      if (!row.matchedCount) throw new Problem(404, 'Business not found');
      return fn(session);
    }));
  }
  async load(branchId: string, ids: string[], from: number, to: number, session?: ClientSession, exclude?: string) {
    const branch = await this.branches.findOne({ _id: branchId }, { session });
    if (!branch) throw new Problem(404, 'Branch not found');
    const tenant = branch.tenant;
    // Operations on the same transaction session must run sequentially.
    const catalog = await this.services.find({ tenant, _id: { $in: ids } }, { session }).toArray();
    const services = ids.map(id => {
      const service = catalog.find(s => s._id === id);
      if (!service || !(branchId in service.branches)) throw new Problem(400, 'Service unavailable at branch');
      return service;
    });
    const employees = await this.employees.find({ tenant }, { session }).sort({ _id: 1 }).toArray();
    const resources = await this.resources.find({ tenant, branch: branchId }, { session }).sort({ _id: 1 }).toArray();
    const bookings = await this.bookings.find({ tenant, start: { $lt: to }, end: { $gt: from },
      _id: { $ne: exclude ?? '' }, status: { $in: ['held', 'confirmed'] } }, { session }).toArray();
    const occupied = bookings.filter(b => active(b, Date.now())).flatMap(b => b.segments);
    return { branch, services, employees, resources, occupied };
  }
  async audit(actor: string, tenant: string, action: string, before: Booking | null, after: Booking, session: ClientSession) {
    await this.db.collection('audit').insertOne({ actor, tenant, action, resource: after._id, before, after, at: Date.now() }, { session });
  }
  async notify(id: string, target: { tenant: string; customer: string }, message: string, session?: ClientSession) {
    await this.alerts.updateOne({ _id: id }, { $setOnInsert: { _id: id, tenant: target.tenant,
      customer: target.customer, message, at: Date.now() } }, { upsert: true, session });
  }
  async releaseWaitlist(booking: Booking, branch: Branch, session: ClientSession) {
    const date = DateTime.fromMillis(booking.start, { zone: branch.zone }).toISODate();
    if (!date || booking.start < Date.now() + 15 * minute) return;
    const entries = await this.waitlist.find({ tenant: booking.tenant, branch: branch._id, date,
      services: booking.serviceIds }, { session }).toArray();
    for (const entry of entries) {
      await this.notify('opening:' + entry._id + ':' + booking._id + ':' + booking.start, entry,
        'An appointment opened at ' + branch.name + ' on ' + date + '. Check current availability to reserve it.', session);
    }
  }
  async remind() {
    const now = Date.now();
    const upcoming = await this.bookings.find({ status: 'confirmed', start: { $gt: now, $lte: now + 1440 * minute },
      $expr: { $ne: [{ $ifNull: ['$reminderFor', 0] }, '$start'] } }).limit(100).toArray();
    for (const booking of upcoming) {
      await this.locked(booking.tenant, async session => {
        const current = await this.bookings.findOne({ _id: booking._id, status: 'confirmed', start: booking.start,
          reminderFor: { $ne: booking.start } }, { session });
        if (!current || current.start <= Date.now()) return;
        await this.notify('reminder:' + booking._id + ':' + booking.start, current,
          'Your appointment is within the next 24 hours. Open Appointments for details.', session);
        await this.bookings.updateOne({ _id: current._id }, { $set: { reminderFor: current.start } }, { session });
      });
    }
  }
  async reserve(user: User, input: { branch: string; ids: string[]; start: number; preferred?: string;
    mode: 'onsite' | 'full' | 'deposit'; customer?: string; previous?: string }) {
    const branch = await this.branches.findOne({ _id: input.branch });
    if (!branch || !scoped(user, branch.tenant, branch._id) || user.role === 'provider') throw new Problem(403, 'Access denied');
    return this.locked(branch.tenant, async session => {
      const now = Date.now();
      const { ids, start, preferred, mode } = input;
      if (!ids.length || ids.length > 5 || !Number.isSafeInteger(start) || start % (15 * minute) ||
        start < now + (mode === 'onsite' || input.previous ? 15 : 40) * minute || start > now + 90 * 1440 * minute) throw new Problem(400, 'Invalid booking time or services');
      const prior = input.previous ? await this.bookings.findOne({ _id: input.previous, tenant: branch.tenant }, { session }) : null;
      if (input.previous && (!prior || !mayRead(user, prior))) throw new Problem(404, 'Appointment not found');
      if (prior && (prior.branch !== input.branch || prior.status !== 'confirmed')) throw new Problem(409, 'Appointment cannot be moved');
      if (prior && now >= prior.start - branch.cancellationMinutes * minute) throw new Problem(409, 'Rescheduling cutoff has passed');
      const customer = prior?.customer ?? (user.role === 'customer' ? user._id : input.customer);
      const directoryScope = ['manager', 'receptionist'].includes(user.role) ? { branches: branch._id } : {};
      const customerRow = customer && await this.users.findOne({
        _id: customer, tenant: branch.tenant, role: 'customer', ...directoryScope
      }, { session });
      if (!customerRow) throw new Problem(400, 'Select a customer from this business');
      const context = await this.load(branch._id, prior?.serviceIds ?? ids, start, start + 1440 * minute, session, prior?._id);
      const segments = plan(context.branch, context.services, context.employees, context.resources, context.occupied, start, preferred);
      if (!segments?.length) throw new Problem(409, 'That appointment is no longer available');
      const total = prior?.total ?? context.services.reduce((sum, s) => sum + s.branches[branch._id], 0);
      const due = prior?.due ?? (mode === 'full' ? total : mode === 'deposit' ? Math.max(50, Math.ceil(total * 0.25)) : 0);
      const booking: Booking = {
        _id: prior?._id ?? randomUUID(), tenant: branch.tenant, branch: branch._id, customer: customerRow._id,
        start, end: segments.at(-1)!.end, segments, serviceIds: context.services.map(s => s._id),
        total, due, status: prior?.status ?? (due ? 'held' : 'confirmed'), expires: due ? now + 35 * minute : 0, paid: prior?.paid ?? 0
      };
      if (prior) await this.bookings.replaceOne({ _id: prior._id }, booking, { session });
      else {
        await this.bookings.insertOne(booking, { session });
        await this.users.updateOne({ _id: customerRow._id }, { $addToSet: { branches: branch._id } }, { session });
      }
      await this.audit(user._id, branch.tenant, prior ? 'rescheduled' : 'created', prior, booking, session);
      if (booking.status === 'confirmed') {
        await this.notify('booking:' + booking._id + ':' + now, booking,
          prior ? 'Your appointment was rescheduled.' : 'Your appointment is confirmed.', session);
        const date = DateTime.fromMillis(booking.start, { zone: branch.zone }).toISODate();
        if (date) await this.waitlist.deleteMany({ tenant: booking.tenant, customer: booking.customer, branch: booking.branch,
          date, services: booking.serviceIds }, { session });
      }
      return booking;
    });
  }
  async update(user: User, id: string, status: 'cancelled' | 'completed') {
    const initial = await this.bookings.findOne({ _id: id });
    if (!initial || !mayRead(user, initial)) throw new Problem(404, 'Appointment not found');
    return this.locked(initial.tenant, async session => {
      const before = await this.bookings.findOne({ _id: id }, { session });
      if (!before || !mayRead(user, before)) throw new Problem(404, 'Appointment not found');
      if (status === 'cancelled' && user.role === 'provider' || status === 'completed' && user.role === 'customer') throw new Problem(403, 'Access denied');
      if (!active(before, Date.now())) throw new Problem(409, 'Appointment is inactive');
      const branch = await this.branches.findOne({ _id: before.branch }, { session });
      if (status === 'cancelled' && before.status === 'confirmed' &&
        Date.now() >= before.start - (branch?.cancellationMinutes ?? 0) * minute) throw new Problem(409, 'Cancellation cutoff has passed');
      if (status === 'completed' && (before.status !== 'confirmed' || before.end > Date.now())) throw new Problem(409, 'Service has not ended');
      const after = { ...before, status };
      await this.bookings.replaceOne({ _id: id }, after, { session });
      await this.audit(user._id, before.tenant, status, before, after, session);
      if (status === 'cancelled') {
        await this.notify('cancelled:' + before._id, before, 'Your appointment was cancelled.', session);
        if (branch) await this.releaseWaitlist(before, branch, session);
      }
      return after;
    });
  }
  async expireHolds(onChange: (booking: Booking) => void) {
    const stale = await this.bookings.find({ status: 'held', expires: { $lte: Date.now() } }).limit(100).toArray();
    for (const booking of stale) {
      const expired = await this.locked(booking.tenant, async session => {
        const before = await this.bookings.findOne({ _id: booking._id, status: 'held', expires: { $lte: Date.now() } }, { session });
        if (!before) return null;
        const after: Booking = { ...before, status: 'expired' };
        await this.bookings.replaceOne({ _id: before._id }, after, { session });
        await this.audit('system', before.tenant, 'hold expired', before, after, session);
        const branch = await this.branches.findOne({ _id: before.branch }, { session });
        if (branch) await this.releaseWaitlist(before, branch, session);
        return after;
      });
      if (expired) onChange(expired);
    }
  }
  async settle(intent: string, id: string, cents: number) {
    const initial = await this.bookings.findOne({ _id: id });
    if (!initial) return null;
    return this.locked(initial.tenant, async session => {
      if (await this.payments.findOne({ _id: intent }, { session })) return null;
      const before = await this.bookings.findOne({ _id: id }, { session });
      if (!before) return null;
      const valid = before.status === 'held' && before.expires > Date.now() && cents === before.due;
      await this.payments.insertOne({ _id: intent, tenant: before.tenant, booking: id, cents,
        status: valid ? 'paid' : 'review', at: Date.now() }, { session });
      if (!valid) return null;
      const after: Booking = { ...before, status: 'confirmed', paid: cents };
      await this.bookings.replaceOne({ _id: id }, after, { session });
      await this.audit('stripe', before.tenant, 'payment confirmed', before, after, session);
      await this.notify('paid:' + intent, after, 'Payment received. Your appointment is confirmed.', session);
      const branch = await this.branches.findOne({ _id: before.branch }, { session });
      if (branch) {
        const date = DateTime.fromMillis(after.start, { zone: branch.zone }).toISODate();
        if (date) await this.waitlist.deleteMany({ tenant: after.tenant, customer: after.customer, branch: after.branch,
          date, services: after.serviceIds }, { session });
      }
      return after;
    });
  }
}
