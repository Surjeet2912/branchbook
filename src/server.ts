import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { compare, hash } from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import Stripe from 'stripe';
import { DateTime } from 'luxon';
import { Problem, Store, mayRead, type User } from './store.js';
import { minute, plan, type Booking } from './schedule.js';

const secret = process.env.JWT_SECRET;
if (!secret || secret.length < 32 || !process.env.MONGO_URL) throw new Error('Set MONGO_URL and a JWT_SECRET of at least 32 characters');
const store = new Store(process.env.MONGO_URL, process.env.MONGO_DB ?? 'branchbook');
const stripeKey = process.env.STRIPE_SECRET;
if (stripeKey && !stripeKey.startsWith('sk_test_')) throw new Error('Use a Stripe test-mode key');
const stripe = stripeKey ? new Stripe(stripeKey) : null;
const app = express();
const http = createServer(app);
const io = new Server(http);
const port = Number(process.env.PORT ?? 4000);
app.disable('x-powered-by');

async function authenticate(token: string): Promise<User> {
  let id: unknown;
  try { id = jwt.verify(token, secret!, { algorithms: ['HS256'] }).sub; }
  catch { throw new Problem(401, 'Sign in to continue'); }
  const user = typeof id === 'string' && await store.users.findOne({ _id: id });
  if (!user) throw new Problem(401, 'Sign in to continue');
  return user;
}
const tokenFor = (user: User) => jwt.sign({}, secret!, { subject: user._id, expiresIn: '4h', algorithm: 'HS256' });
const profile = ({ _id, name, email, role, tenant, branches }: User) => ({ _id, name, email, role, tenant, branches });
const emit = (b: Booking) => io.to('branch:' + b.branch).emit('availability', { branch: b.branch });
io.on('connection', socket => {
  socket.on('watch', async (id: unknown) => {
    if (typeof id !== 'string') return;
    const branch = await store.branches.findOne({ _id: id });
    if (!branch) return;
    for (const room of socket.rooms) if (room.startsWith('branch:')) socket.leave(room);
    socket.join('branch:' + id);
  });
});

app.post('/api/stripe/webhook', express.raw({ type: 'application/json', limit: '100kb' }), async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) throw new Problem(503, 'Stripe webhook is disabled');
  let event: Stripe.Event;
  try { event = stripe.webhooks.constructEvent(req.body, req.get('stripe-signature') ?? '', process.env.STRIPE_WEBHOOK_SECRET); }
  catch { throw new Problem(400, 'Invalid webhook signature'); }
  if (!event.livemode && event.type === 'payment_intent.succeeded') {
    const payment = event.data.object;
    if (payment.metadata.booking && payment.currency === 'usd') {
      const booking = await store.settle(payment.id, payment.metadata.booking, payment.amount_received);
      if (booking) emit(booking);
    }
  }
  res.json({ received: true });
});
app.use(express.json({ limit: '32kb' }));
app.get('/api/health', (_req, res) => { res.json({ ok: true }); });
app.get('/api/openapi.json', (_req, res) => res.sendFile(resolve('openapi.json')));
app.get('/api/catalog', async (_req, res) => {
  res.json({ businesses: await store.tenants.find({}, { projection: { revision: 0 } }).toArray(),
    branches: await store.branches.find().toArray(), services: await store.services.find().toArray(),
    employees: await store.employees.find({}, { projection: { _id: 1, name: 1, tenant: 1, skills: 1 } }).toArray(),
    onlinePayments: Boolean(stripe && process.env.STRIPE_WEBHOOK_SECRET) });
});
app.post('/api/login', async (req, res) => {
  const { email, password } = req.body ?? {};
  if (typeof email !== 'string' || typeof password !== 'string' || Buffer.byteLength(password) > 72) throw new Problem(400, 'Enter an email and password');
  const user = await store.users.findOne({ email: email.trim().toLowerCase() });
  if (!user || !await compare(password, user.hash)) throw new Problem(401, 'Email or password is incorrect');
  res.json({ token: tokenFor(user), user: profile(user) });
});
app.post('/api/register', async (req, res) => {
  const { tenant, email, password, name } = req.body ?? {};
  if ([tenant, email, password, name].some(value => typeof value !== 'string') ||
    name.trim().length < 2 || name.length > 80 || email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    Buffer.byteLength(password) < 10 || Buffer.byteLength(password) > 72 || !await store.tenants.findOne({ _id: tenant }))
    throw new Problem(400, 'Enter a business, valid email, name, and password of 10–72 bytes');
  const user: User = { _id: randomUUID(), role: 'customer', branches: [], tenant,
    name: name.trim(), email: email.toLowerCase(), hash: await hash(password, 10) };
  try { await store.users.insertOne(user); }
  catch (error) { if ((error as {code?: number}).code === 11000) throw new Problem(409, 'Email already registered'); throw error; }
  res.status(201).json({ token: tokenFor(user), user: profile(user) });
});
app.get('/api/availability', async (req, res) => {
  const { branch, services, date, preferred } = req.query;
  if (typeof branch !== 'string' || typeof services !== 'string' || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    throw new Problem(400, 'Select a branch, services and date');
  const ids = services.split(',');
  if (ids.length > 5 || ids.some(id => !id)) throw new Problem(400, 'Select up to five services');
  const location = await store.branches.findOne({ _id: branch });
  if (!location) throw new Problem(404, 'Branch not found');
  const day = DateTime.fromISO(date, { zone: location.zone });
  const now = Date.now();
  if (!day.isValid || day.plus({ days: 1 }).toMillis() < now || day.toMillis() > now + 90 * 1440 * minute)
    throw new Problem(400, 'Date must be within the booking window');
  const end = day.plus({ days: 1 }).toMillis();
  let exclude: string | undefined;
  if (typeof req.query.previous === 'string') {
    const user = await authenticate(req.get('authorization')?.replace(/^Bearer /, '') ?? '');
    const previous = await store.bookings.findOne({ _id: req.query.previous, branch, status: 'confirmed' });
    if (!previous || !mayRead(user, previous) || user.role === 'provider') throw new Problem(404, 'Appointment not found');
    exclude = previous._id;
  }
  const ctx = await store.load(branch, ids, day.toMillis(), end, undefined, exclude);
  const starts: number[] = [];
  const step = 15 * minute;
  for (let start = Math.ceil(Math.max(day.toMillis(), now + step) / step) * step; start < end; start += step)
    if (plan(ctx.branch, ctx.services, ctx.employees, ctx.resources, ctx.occupied, start, typeof preferred === 'string' ? preferred : undefined)) starts.push(start);
  res.json({ starts });
});

app.use('/api', async (req, res, next) => {
  res.locals.user = await authenticate(req.get('authorization')?.replace(/^Bearer /, '') ?? '');
  next();
});
app.get('/api/alerts', async (_req, res) => {
  const user: User = res.locals.user;
  res.json(await store.alerts.find({ tenant: user.tenant, customer: user._id }).sort({ at: -1 }).limit(20).toArray());
});
app.post('/api/waitlist', async (req, res) => {
  const user: User = res.locals.user;
  if (user.role !== 'customer') throw new Problem(403, 'Only customers can join the waitlist');
  const { branch, services, date } = req.body ?? {};
  if (typeof branch !== 'string' || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Array.isArray(services) || !services.length || services.length > 5 || services.some(id => typeof id !== 'string'))
    throw new Problem(400, 'Select a branch, services and date');
  const location = await store.branches.findOne({ _id: branch, tenant: user.tenant });
  if (!location) throw new Problem(403, 'Branch access denied');
  const day = DateTime.fromISO(date, { zone: location.zone });
  const now = Date.now();
  if (!day.isValid || day.plus({ days: 1 }).toMillis() < now || day.toMillis() > now + 90 * 1440 * minute)
    throw new Problem(400, 'Date must be within the booking window');
  await store.load(branch, services, day.toMillis(), day.plus({ days: 1 }).toMillis());
  const _id = createHash('sha256').update(JSON.stringify([user._id, branch, date, services])).digest('hex');
  await store.waitlist.updateOne({ _id }, {
    $setOnInsert: { _id, tenant: user.tenant, customer: user._id, branch, date, services }
  }, { upsert: true });
  res.status(201).json({ joined: true });
});
app.get('/api/me', (_req, res) => { res.json(profile(res.locals.user)); });
function bookingFilter(req: Request, user: User) {
  const q: Record<string, unknown> = {};
  if (user.role !== 'super') q.tenant = user.tenant;
  if (['manager', 'receptionist', 'provider'].includes(user.role)) q.branch = { $in: user.branches };
  if (user.role === 'provider') q['segments.employee'] = user._id;
  if (user.role === 'customer') q.customer = user._id;
  if (typeof req.query.branch === 'string') {
    if (q.branch && !user.branches.includes(req.query.branch)) throw new Problem(403, 'Branch access denied');
    q.branch = req.query.branch;
  }
  if (typeof req.query.status === 'string' && ['confirmed','completed','cancelled','held','expired'].includes(req.query.status)) q.status = req.query.status;
  const from = Number(req.query.from), to = Number(req.query.to);
  if (Number.isFinite(from) || Number.isFinite(to)) q.start = { ...(Number.isFinite(from) ? { $gte: from } : {}), ...(Number.isFinite(to) ? { $lt: to } : {}) };
  return q;
}
app.get('/api/bookings', async (req, res) => {
  const page = Math.min(1000, Math.max(1, parseInt(String(req.query.page), 10) || 1));
  const filter = bookingFilter(req, res.locals.user);
  const [items, total] = await Promise.all([store.bookings.find(filter).sort({ start: req.query.sort === 'asc' ? 1 : -1, _id: 1 }).skip((page - 1) * 30).limit(30).toArray(),
    store.bookings.countDocuments(filter)]);
  res.json({ items, page, total });
});
app.get('/api/customers', async (req, res) => {
  const user: User = res.locals.user;
  if (!['owner','manager','receptionist'].includes(user.role)) throw new Problem(403, 'Access denied');
  const branch = req.query.branch;
  if (typeof branch !== 'string') throw new Problem(400, 'Select a branch');
  const location = await store.branches.findOne({ _id: branch, tenant: user.tenant });
  if (!location || user.role !== 'owner' && !user.branches.includes(branch)) throw new Problem(403, 'Branch access denied');
  const directoryScope = user.role === 'owner' ? {} : { branches: branch };
  // Only customer identifiers and display names are needed at the desk.
  const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 50) : '';
  const escaped = search.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
  res.json(await store.users.find({ tenant: user.tenant, role: 'customer', ...directoryScope, name: { $regex: escaped, $options: 'i' } },
    { projection: { name: 1 } }).sort({ name: 1 }).limit(100).toArray());
});
app.get('/api/dashboard', async (req, res) => {
  const user: User = res.locals.user;
  if (user.role === 'customer') throw new Problem(403, 'Access denied');
  const filter = bookingFilter(req, user);
  const rows = await store.bookings.aggregate([
    { $match: filter },
    { $group: { _id: '$branch', appointments: { $sum: 1 },
      completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
      cancelled: { $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] } },
      revenue: { $sum: '$paid' },
      outstanding: { $sum: { $cond: [{ $in: ['$status', ['confirmed','completed']] }, { $subtract: ['$total','$paid'] }, 0] } },
      upcoming: { $sum: { $cond: [{ $and: [{ $eq: ['$status','confirmed'] }, { $gt: ['$start', Date.now()] }] }, 1, 0] } } } },
    { $sort: { _id: 1 } }
  ]).toArray();
  const scope = user.role === 'super' ? {} : { tenant: user.tenant };
  const branchScope = filter.branch ? { ...scope, _id: filter.branch } : scope;
  if (req.query.format === 'csv') {
    const columns = ['_id','appointments','completed','cancelled','revenue','outstanding','upcoming'];
    res.attachment('branch-report.csv').type('text/csv').send([columns.join(','), ...rows.map(r => columns.map(k => r[k]).join(','))].join('\n'));
    return;
  }
  res.json({ rows, businesses: user.role === 'super' ? await store.tenants.countDocuments() : 1,
    branches: await store.branches.countDocuments(branchScope),
    customers: await store.bookings.distinct('customer', filter).then(ids => ids.length) });
});

function readBooking(req: Request, mode: unknown): Parameters<Store["reserve"]>[1] {
  const { branch, services, start, preferred, customer } = req.body ?? {};
  if (typeof branch !== 'string' || !Array.isArray(services) || services.some(x => typeof x !== 'string') ||
    typeof start !== 'number' || (preferred !== undefined && typeof preferred !== 'string') ||
    (customer !== undefined && typeof customer !== 'string') || (mode !== 'onsite' && mode !== 'full' && mode !== 'deposit'))
    throw new Problem(400, 'Invalid booking details');
  return { branch, ids: services as string[], start, preferred, customer, mode };
}
app.post('/api/bookings', async (req, res) => {
  const user: User = res.locals.user;
  const input = readBooking(req, req.body?.mode);
  if (input.mode !== 'onsite' && (!stripe || !process.env.STRIPE_WEBHOOK_SECRET)) throw new Problem(503, 'Online payments are disabled');
  const booking = await store.reserve(user, input);
  emit(booking);
  res.status(201).json(booking);
});
app.post('/api/bookings/:id/checkout', async (req, res) => {
  const user: User = res.locals.user;
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) throw new Problem(503, 'Online payments are disabled');
  const b = await store.bookings.findOne({ _id: req.params.id });
  if (!b || !mayRead(user, b) || user.role === 'provider') throw new Problem(404, 'Appointment not found');
  const expires = Math.floor(b.expires / 1000);
  if (b.status !== 'held' || expires < Math.ceil(Date.now() / 1000) + 30 * 60)
    throw new Problem(409, 'Checkout can only start in the first five minutes of a hold');
  const base = process.env.APP_URL ?? 'http://localhost:5173';
  const checkout = await stripe.checkout.sessions.create({
    mode: 'payment', success_url: base + '/?payment=returned', cancel_url: base + '/?payment=cancelled',
    expires_at: expires, payment_intent_data: { metadata: { booking: b._id } },
    line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: b.due, product_data: { name: 'Branchbook appointment' } } }]
  }, { idempotencyKey: 'booking:' + b._id });
  res.json({ url: checkout.url });
});
app.patch('/api/bookings/:id', async (req, res) => {
  const user: User = res.locals.user;
  const action = req.body?.action;
  if (action !== 'reschedule' && action !== 'cancelled' && action !== 'completed') throw new Problem(400, 'Invalid action');
  const b = action === 'reschedule'
    ? await store.reserve(user, { ...readBooking(req, 'onsite'), previous: req.params.id })
    : await store.update(user, req.params.id, action);
  emit(b);
  res.json(b);
});
app.use('/api', (_req, _res, next) => next(new Problem(404, 'Endpoint not found')));
app.use(express.static('dist'));
app.get('/', (_req, res) => res.sendFile(resolve('dist/index.html')));
app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof Problem) { res.status(error.status).json({ error: error.message }); return; }
  if (error instanceof SyntaxError && 'body' in error) { res.status(400).json({ error: 'Invalid JSON' }); return; }
  console.error(error.message);
  res.status(500).json({ error: 'Request failed' });
});

await store.init();
let running = false;
setInterval(async () => {
  if (running) return;
  running = true;
  try { await store.expireHolds(emit); await store.remind(); }
  catch (error) { console.error('Booking job failed:', (error as Error).message); }
  finally { running = false; }
}, 20_000).unref();
http.listen(port, () => console.log('Branchbook API on port ' + port));
