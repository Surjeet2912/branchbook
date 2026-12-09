import 'dotenv/config';
import { hash } from 'bcryptjs';
import { DateTime } from 'luxon';
import { Store, type User } from './store.js';
import { minute, type Hours, type Booking } from './schedule.js';

const store = new Store(process.env.MONGO_URL!, process.env.MONGO_DB ?? 'branchbook');
const hours: Hours = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [i + 1, [['09:00', '17:00']]]));
const shift: Hours = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [i + 1, [['09:00', '12:30'], ['13:30', '17:00']]]));
const names = ['Juniper Studio', 'Oriel Wellness', 'Blue Finch Care'];
const serviceNames = ['Initial consultation', 'Follow-up consultation', 'Mobility assessment', 'Recovery session', 'Movement coaching'];
const locations = ['Riverside', 'Parkside', 'Hillview', 'Lakeside'];
const password = await hash('Branchbook-demo-26', 10);
async function put<T extends { _id: string }>(collection: { replaceOne: Function }, rows: T[]) {
  for (const row of rows) await collection.replaceOne({ _id: row._id }, row, { upsert: true });
}
try {
  await store.init();
  await put(store.users, [{ _id: 'super', email: 'super@example.test', hash: password, name: 'Demo admin', role: 'super', tenant: '', branches: [] }]);
  for (const [index, name] of names.entries()) {
    const tenant = 'studio-' + (index + 1);
    await store.tenants.updateOne({ _id: tenant }, { $setOnInsert: { name, revision: 0 } }, { upsert: true });
    const branches = locations.slice(0, index === 0 ? 4 : 3).map((location, i) => ({
      _id: tenant + '-branch-' + i, tenant, name: location, zone: 'Asia/Kolkata', hours, holidays: [],
      cancellationMinutes: 60, address: (10 + i) + ' Example Lane', contact: 'desk@example.test', facilities: ['Accessible entry']
    }));
    await put(store.branches, branches);
    const branchIds = branches.map(b => b._id);
    const employees = Array.from({ length: 10 }, (_, i) => ({
      _id: tenant + '-staff-' + i, tenant, name: 'Practitioner ' + (i + 1), skills: [i % 2 ? 'movement' : 'consultation'],
      schedules: Object.fromEntries(branchIds.map(id => [id, shift])), leave: []
    }));
    await put(store.employees, employees);
    const services = Array.from({ length: index === 0 ? 14 : 13 }, (_, i) => {
      const kind = i % 2 ? 'movement' : 'consultation';
      return { _id: tenant + '-service-' + i, tenant, name: serviceNames[i % 5] + ['',' · Extended',' · Specialist'][Math.floor(i / 5)],
        category: i % 2 ? 'Movement' : 'Consultation', skill: kind,
        minutes: i < 5 ? 30 : 45, prep: 5, cleanup: 10, cents: 3000 + i * 250,
        resources: [kind], branches: Object.fromEntries(branchIds.map((id, j) => [id, 3000 + i * 250 + j * 100])) };
    });
    await put(store.services, services);
    await put(store.resources, branches.flatMap(branch => ['consultation', 'movement'].map(kind => ({
      _id: branch._id + '-' + kind, tenant, branch: branch._id, kind, name: kind === 'movement' ? 'Movement studio' : 'Consultation room'
    }))));
    const customers: User[] = Array.from({ length: index === 0 ? 34 : 33 }, (_, i) => ({
      _id: tenant + '-customer-' + i, tenant, email: i === 0 ? 'customer@studio' + (index + 1) + '.test' : 'client' + i + '@studio' + (index + 1) + '.test',
      hash: password, name: 'Client ' + (i + 1), role: 'customer', branches: [branchIds[i % branchIds.length]]
    }));
    const staff: User[] = (['owner', 'manager', 'receptionist', 'provider'] as const).map(role => ({
      _id: role === 'provider' ? employees[0]._id : tenant + '-' + role, tenant,
      email: role + '@studio' + (index + 1) + '.test', hash: password, name: 'Demo ' + role, role,
      branches: role === 'provider' ? branchIds : [branchIds[0]]
    }));
    await put(store.users, [...customers, ...staff]);
    const today = DateTime.now().setZone('Asia/Kolkata').startOf('day');
    const bookings: Booking[] = Array.from({ length: index === 0 ? 168 : 166 }, (_, i) => {
      const branch = branches[i % branches.length];
      const service = services[i % 2];
      const start = today.plus({ days: i < 156 ? i - 156 : i - 155, hours: 10 }).toMillis();
      return { _id: tenant + '-booking-' + i, tenant, branch: branch._id, customer: customers[i % customers.length]._id,
        start, end: start + 45 * minute, segments: [{ service: service._id, employee: employees[i % 2]._id,
          resources: [branch._id + '-' + service.skill], start, end: start + 45 * minute }], serviceIds: [service._id],
        status: i >= 156 ? 'confirmed' : i % 9 === 0 ? 'cancelled' : 'completed',
        expires: 0, due: 0, total: service.branches[branch._id], paid: i < 67 && i % 9 !== 0 ? service.branches[branch._id] : 0 };
    });
    await put(store.bookings, bookings);
    await put(store.payments, bookings.slice(0, index === 0 ? 68 : 66).map(b => ({
      _id: b._id + '-payment', tenant, booking: b._id, cents: b.total,
      status: b.status === 'cancelled' ? 'refunded' : b.paid ? 'paid' : 'review', at: b.start
    })));
  }
  console.log('Seeded 3 businesses, 10 branches, 30 employees, 40 services, 20 resources, 100 customers, 500 bookings and 200 payment records.');
} finally { await store.client.close(); }
