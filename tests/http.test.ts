import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { DateTime } from 'luxon';

test('seeded HTTP API enforces identities and supports the booking lifecycle', { timeout: 60000 }, async () => {
  const mongo = process.env.TEST_MONGO_URL ? undefined : await MongoMemoryReplSet.create({
    binary:{version:'7.0.24'}, replSet:{count:1,storageEngine:'wiredTiger',args:['--nounixsocket']}
  });
  const temp = createServer().listen(0,'127.0.0.1');
  await once(temp,'listening');
  const address = temp.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>(done => temp.close(() => done()));
  const env = { ...process.env, MONGO_URL: process.env.TEST_MONGO_URL ?? mongo!.getUri(),
    MONGO_DB:'test_branchbook_http_' + Date.now(), JWT_SECRET:'test-only-longer-than-32-characters', PORT:String(address.port),
    STRIPE_SECRET:'', STRIPE_WEBHOOK_SECRET:'' };
  const child = (file: string) => spawn(process.execPath, ['--import','tsx',file], {env,stdio:['ignore','pipe','pipe']});
  let server: ReturnType<typeof child> | undefined;
  try {
    const seed = child('src/seed.ts');
    let seedError = '';
    seed.stderr!.on('data', data => { seedError += data; });
    const [seedCode] = await once(seed,'close');
    assert.equal(seedCode,0,seedError);
    server = child('src/server.ts');
    const base = 'http://127.0.0.1:' + address.port + '/api';
    let ready = false;
    for (let tries=0;tries<100;tries++) {
      if (await fetch(base+'/health').then(res => res.ok).catch(() => false)) { ready = true; break; }
      await new Promise(resolve => setTimeout(resolve,50));
    }
    assert.equal(ready,true);
    const request = (path:string, token?:string, body?:unknown, method=body ? 'POST':'GET') => fetch(base+path,{
      method, headers:{...(token ? {Authorization:'Bearer '+token} : {}), ...(body ? {'Content-Type':'application/json'} : {})},
      body:body ? JSON.stringify(body) : undefined
    });
    const login = async (email:string) => {
      const response = await request('/login',undefined,{email,password:'Branchbook-demo-26'});
      assert.equal(response.status,200);
      return (await response.json()).token as string;
    };
    assert.equal((await request('/bookings')).status,401);
    assert.equal((await request('/login',undefined,{email:'customer@studio1.test',password:'wrong-password'})).status,401);
    const catalog = await (await request('/catalog')).json();
    assert.equal(catalog.businesses.length,3);
    assert.equal(catalog.services.length,40);
    const customer = await login('customer@studio1.test');
    const owner = await login('owner@studio1.test');
    const manager = await login('manager@studio1.test');
    const provider = await login('provider@studio1.test');
    const foreign = await login('owner@studio2.test');
    assert.equal((await request('/bookings?branch=studio-1-branch-1',manager)).status,403);
    assert.equal((await request('/customers?branch=studio-1-branch-1',manager)).status,403);
    assert.equal((await request('/dashboard',customer)).status,403);
    const branch = 'studio-1-branch-0';
    const services = ['studio-1-service-0','studio-1-service-1'];
    const date = DateTime.now().setZone('Asia/Kolkata').plus({days:20}).toISODate()!;
    const availability = '/availability?' + new URLSearchParams({branch,services:services.join(','),date});
    const slots = (await (await request(availability)).json()).starts;
    assert(slots.length > 2);
    const input = {branch,services,start:slots[0],mode:'onsite'};
    assert.equal((await request('/bookings',provider,input)).status,403);
    const created = await request('/bookings',customer,input);
    assert.equal(created.status,201);
    const booking = await created.json();
    assert.equal(booking.segments.length,2);
    assert.equal((await request('/bookings/'+booking._id,foreign,{action:'cancelled'},'PATCH')).status,404);
    const waiter = await login('client1@studio1.test');
    for (let i=0;i<2;i++) assert.equal((await request('/waitlist',waiter,{branch,services,date})).status,201);
    const moved = await request('/bookings/'+booking._id,customer,{...input,action:'reschedule',start:slots.at(-1)},'PATCH');
    assert.equal(moved.status,200);
    assert.equal((await moved.json()).start,slots.at(-1));
    assert.equal((await request('/bookings/'+booking._id,customer,{action:'cancelled'},'PATCH')).status,200);
    const alerts = await (await request('/alerts',waiter)).json();
    assert.equal(alerts.filter((alert:{message:string}) => alert.message.includes('opened')).length,1);
    const csv = await request('/dashboard?format=csv',owner);
    assert.equal(csv.status,200);
    assert.match(await csv.text(), /appointments,completed,cancelled/);
  } finally {
    if (server && server.exitCode === null) { server.kill(); await once(server,'close'); }
    if (process.env.TEST_MONGO_URL) {
      const { MongoClient } = await import('mongodb');
      const client = new MongoClient(env.MONGO_URL);
      try { await client.db(env.MONGO_DB).dropDatabase(); } finally { await client.close(); }
    }
    await mongo?.stop();
  }
});
