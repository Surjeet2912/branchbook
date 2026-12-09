import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { DateTime } from 'luxon';
import { Store, mayRead, scoped, type User } from '../src/store.js';
import { active, minute, plan, type Branch, type Service, type Employee, type Resource, type Hours } from '../src/schedule.js';

const hours: Hours = Object.fromEntries(Array.from({length:7}, (_, i) => [i+1,[['09:00','17:00']]]));
const branch: Branch = { _id:'a', tenant:'studio', name:'A', zone:'Asia/Kolkata', hours, holidays:[], address:'Example Lane',
  contact:'desk@example.test', facilities:[], cancellationMinutes:60 };
const second = { ...branch, _id:'b', name:'B' };
const service: Service = { _id:'consult', tenant:'studio', name:'Consultation', category:'Care', skill:'care', minutes:30,
  prep:5, cleanup:10, cents:4000, resources:['room'], branches:{a:4000,b:4200} };
const another = { ...service, _id:'motion', skill:'motion', resources:['studio'] };
const person: Employee = { _id:'p', tenant:'studio', name:'One', skills:['care'], schedules:{a:hours,b:hours}, leave:[] };
const alternate = { ...person, _id:'q', name:'Two' };
const specialist = { ...person, _id:'r', skills:['motion'] };
const room: Resource = { _id:'room-a', tenant:'studio', branch:'a', kind:'room', name:'Room' };
const motion = { ...room, _id:'motion-a', kind:'studio' };
const customer: User = { _id:'c', tenant:'studio', name:'Customer', email:'c@example.test', hash:'fixture', role:'customer', branches:[] };
const other = { ...customer, _id:'d', email:'d@example.test' };
const start = DateTime.now().setZone(branch.zone).plus({days:2}).startOf('day').plus({hours:10}).toMillis();

test('booking uses branch timezone and consecutive preparation and cleanup blocks', () => {
  const segments = plan(branch,[service,another],[person,specialist],[room,motion],[],start)!;
  assert.equal(segments.length,2);
  assert.equal(segments[0].end,start+45*minute);
  assert.equal(segments[1].start,segments[0].end);
  assert.equal(segments[1].employee,'r');
  assert.deepEqual(segments[1].resources,['motion-a']);
  assert.equal(plan(branch,[service],[person],[room],[],start-120*minute),null);
  const holiday = DateTime.fromMillis(start,{zone:branch.zone}).toISODate()!;
  assert.equal(plan({...branch,holidays:[holiday]},[service],[person],[room],[],start),null);
});
test('a free employee cannot use an occupied room and a free room cannot use occupied staff', () => {
  const segments = plan(branch,[service],[person],[room],[],start)!;
  assert.equal(plan(branch,[service],[alternate],[room],segments,start),null);
  assert.equal(plan(second,[service],[person],[{...room,_id:'room-b',branch:'b'}],segments,start),null);
});
test('branch manager and customer tenant scopes are enforced', () => {
  const manager: User = {...customer,role:'manager',branches:['a']};
  assert.equal(scoped(manager,'studio','a'),true);
  assert.equal(scoped(manager,'studio','b'),false);
  assert.equal(scoped(manager,'another','a'),false);
  assert.equal(scoped(customer,'another','a'),false);
});

let mongo: MongoMemoryReplSet | undefined;
let store: Store;
before(async () => {
  const url = process.env.TEST_MONGO_URL;
  if (!url) mongo = await MongoMemoryReplSet.create({binary:{version:'7.0.24'},replSet:{count:1,storageEngine:'wiredTiger',args:['--nounixsocket']}});
  store = new Store(url ?? mongo!.getUri(), 'test_branchbook_' + Date.now());
  await store.init();
  await store.tenants.insertOne({_id:'studio',name:'Studio',revision:0});
  await store.branches.insertMany([branch,second]);
  await store.services.insertMany([service,another]);
  await store.employees.insertMany([person,alternate,specialist]);
  await store.resources.insertMany([room,motion,{...room,_id:'room-b',branch:'b'}]);
  await store.users.insertMany([customer,other]);
});
after(async () => {
  if (store) { await store.db.dropDatabase(); await store.client.close(); }
  await mongo?.stop();
});
const request = {branch:'a',ids:['consult'],start,preferred:'p',mode:'onsite'} as const;
test('transactions enforce concurrency, expiry, idempotency and cancellation rules', async () => {
  const input = {...request,ids:[...request.ids]};
  const results = await Promise.allSettled([store.reserve(customer,input),store.reserve(other,input)]);
  const successful = results.filter(result => result.status === 'fulfilled');
  assert.equal(successful.length,1);
  assert.equal(results.filter(result => result.status === 'rejected').length,1);
  const booking = successful[0].value;
  assert.equal(mayRead(booking.customer === customer._id ? other : customer,booking),false);
  await assert.rejects(store.reserve(customer,{...input,branch:'b'}),{status:409});
  await assert.rejects(store.reserve(customer,{...input,preferred:'q'}),{status:409});
  await assert.rejects(store.reserve({...customer,tenant:'foreign'},input),{status:403});
  const time = start + 60*minute;
  const abandoned = await store.reserve(customer,{...input,start:time,mode:'deposit'});
  assert.equal(abandoned.status,'held');
  assert.equal(abandoned.due,1000);
  await assert.rejects(store.reserve(other,{...input,start:time}),{status:409});
  await store.bookings.updateOne({_id:abandoned._id},{$set:{expires:Date.now()-1}});
  assert.equal(active({...abandoned,expires:Date.now()-1},Date.now()),false);
  const replacement = await store.reserve(other,{...input,start:time});
  assert.equal(replacement.status,'confirmed');
  assert.equal(await store.settle('late-intent',abandoned._id,1000),null);
  assert.equal((await store.payments.findOne({_id:'late-intent'}))?.status,'review');
  const payment = await store.reserve(customer,{...input,start:start+120*minute,mode:'full'});
  await Promise.all([store.settle('test-intent',payment._id,4000),store.settle('test-intent',payment._id,4000)]);
  assert.equal(await store.payments.countDocuments({_id:'test-intent'}),1);
  assert.equal((await store.bookings.findOne({_id:payment._id}))?.status,'confirmed');
  await store.bookings.updateOne({_id:replacement._id},{$set:{start:Date.now()+30*minute}});
  await assert.rejects(store.update(other,replacement._id,'cancelled'),{status:409});
  const cancelled = await store.update(customer,payment._id,'cancelled');
  assert.equal(cancelled.status,'cancelled');
  const multi = await store.reserve(other,{...input,start:start+120*minute,ids:['consult','motion']});
  assert.equal(multi.segments.length,2);
});
