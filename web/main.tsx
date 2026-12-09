import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { io } from 'socket.io-client';
import type { Booking, Branch, Service } from '../src/schedule.js';
import './style.css';

type Business = { _id: string; name: string };
type Person = { _id: string; name: string; tenant: string; skills: string[] };
type User = { _id: string; name: string; role: string; tenant: string; branches: string[] };
type Catalog = { businesses: Business[]; branches: Branch[]; services: Service[]; employees: Person[]; onlinePayments: boolean };
type Report = { rows: Array<{_id:string; appointments:number; completed:number; cancelled:number; revenue:number; outstanding:number; upcoming:number}>;
  businesses:number; branches:number; customers:number };
const fmt = (cents: number) => new Intl.NumberFormat('en-US', { style:'currency', currency:'USD' }).format(cents / 100);
const localDate = (zone: string, when = Date.now()) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year:'numeric', month:'2-digit', day:'2-digit' }).format(when);
async function api<T>(path: string, token = '', body?: unknown, method = 'POST'): Promise<T> {
  const response = await fetch('/api' + path, {
    method: body === undefined ? 'GET' : method,
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body === undefined ? {} : {'Content-Type':'application/json'}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'Request failed');
  return data;
}

function App() {
  const [catalog, setCatalog] = useState<Catalog>();
  const [token, setToken] = useState(sessionStorage.getItem('branchbook') ?? '');
  const [user, setUser] = useState<User>();
  const [view, setView] = useState('book');
  const [tenant, setTenant] = useState('');
  const [branch, setBranch] = useState('');
  const [ids, setIds] = useState<string[]>([]);
  const [preferred, setPreferred] = useState('');
  const [date, setDate] = useState('');
  const [start, setStart] = useState<number>();
  const [slots, setSlots] = useState<number[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [mode, setMode] = useState('onsite');
  const [notice, setNotice] = useState(new URLSearchParams(location.search).get('payment') === 'returned' ?
    'Checkout returned. The appointment updates after payment verification.' : '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [register, setRegister] = useState(false);
  const [customer, setCustomer] = useState('');
  const [customers, setCustomers] = useState<Array<{_id:string;name:string}>>([]);
  const [move, setMove] = useState<Booking>();
  const [appointments, setAppointments] = useState<Booking[]>([]);
  const [alerts, setAlerts] = useState<Array<{_id:string;message:string}>>([]);
  const [report, setReport] = useState<Report>();
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [filter, setFilter] = useState('');
  const [status, setStatus] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const locationRow = catalog?.branches.find(x => x._id === branch);
  const zone = locationRow?.zone ?? 'Asia/Kolkata';
  const business = catalog?.businesses.find(x => x._id === tenant);
  const availableBranches = catalog?.branches.filter(b => b.tenant === tenant &&
    (!user || ['super','owner','customer'].includes(user.role) || user.branches.includes(b._id))) ?? [];
  const menu = catalog?.services.filter(s => branch in s.branches) ?? [];
  const selected = ids.map(id => menu.find(s => s._id === id)).filter((s): s is Service => Boolean(s));
  const price = selected.reduce((sum, s) => sum + s.branches[branch], 0);
  const duration = selected.reduce((sum, s) => sum + s.prep + s.minutes + s.cleanup, 0);
  const time = (ms: number) => new Intl.DateTimeFormat('en-US', { timeZone: zone, hour:'numeric', minute:'2-digit' }).format(ms);
  const bookingTime = (b: Booking) => new Intl.DateTimeFormat('en-US', {
    timeZone: catalog?.branches.find(x => x._id === b.branch)?.zone ?? zone,
    month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit'
  }).format(b.start);

  useEffect(() => {
    api<Catalog>('/catalog').then(data => { setCatalog(data); setTenant(data.businesses[0]?._id ?? ''); }).catch(e => setError(e.message));
  }, []);
  useEffect(() => {
    if (!token) { setUser(undefined); return; }
    api<User>('/me', token).then(setUser).catch(() => { sessionStorage.removeItem('branchbook'); setToken(''); });
  }, [token]);
  useEffect(() => { if (user?.tenant) setTenant(user.tenant); }, [user]);
  useEffect(() => {
    if (!availableBranches.some(b => b._id === branch)) setBranch(availableBranches[0]?._id ?? '');
  }, [tenant, catalog, user, branch]);
  useEffect(() => {
    if (!date) setDate(localDate(zone, Date.now() + 86400000));
  }, [zone, date]);
  useEffect(() => {
    if (!branch) return;
    const socket = io();
    socket.on('connect', () => socket.emit('watch', branch));
    socket.on('availability', () => setRefresh(value => value + 1));
    const poll = window.setInterval(() => setRefresh(value => value + 1), 20000);
    return () => { socket.disconnect(); window.clearInterval(poll); };
  }, [branch]);
  useEffect(() => {
    setSlots([]); setLoaded(false);
    if (!branch || !date || !ids.length || ids.some(id => !menu.some(s => s._id === id))) return;
    let current = true;
    const q = new URLSearchParams({ branch, date, services: ids.join(','), preferred });
    if (move) q.set('previous', move._id);
    api<{starts:number[]}>('/availability?' + q, token).then(data => {
      if (current) { setSlots(data.starts); setLoaded(true); setStart(value => data.starts.includes(value ?? -1) ? value : undefined); }
    }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [branch, ids, date, preferred, refresh, catalog, move, token]);
  useEffect(() => {
    setCustomer('');
    if (!branch || !token || !user || !['owner','manager','receptionist'].includes(user.role)) { setCustomers([]); return; }
    api<Array<{_id:string;name:string}>>('/customers?' + new URLSearchParams({ branch }), token).then(setCustomers).catch(e => setError(e.message));
  }, [token, user, branch]);
  const query = new URLSearchParams({ page:String(page), sort:'asc' });
  if (filter) query.set('branch', filter);
  if (status) query.set('status', status);
  if (from) query.set('from', String(Date.parse(from + 'T00:00:00Z')));
  if (to) query.set('to', String(Date.parse(to + 'T00:00:00Z') + 86400000));
  useEffect(() => {
    if (!token || !user || view === 'book') return;
    let current = true;
    api<{items:Booking[];total:number}>('/bookings?' + query, token).then(data => {
      if (current) { setAppointments(data.items); setTotal(data.total); }
    }).catch(e => { if (current) setError(e.message); });
    if (user.role === 'customer')
      api<Array<{_id:string;message:string}>>('/alerts', token).then(data => { if (current) setAlerts(data); }).catch(e => { if (current) setError(e.message); });
    if (view === 'desk' && user.role !== 'customer')
      api<Report>('/dashboard?' + query, token).then(data => { if (current) setReport(data); }).catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [token, user, view, page, filter, status, from, to, refresh]);

  async function run(action: () => Promise<void>) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function checkout(id: string) {
    const result = await api<{url:string}>('/bookings/' + id + '/checkout', token, {});
    window.location.assign(result.url);
  }
  function submit() {
    void run(async () => {
      const body = { branch, services: ids, start, preferred: preferred || undefined, customer: customer || undefined, mode };
      const booking = move
        ? await api<Booking>('/bookings/' + move._id, token, { ...body, action:'reschedule' }, 'PATCH')
        : await api<Booking>('/bookings', token, body);
      setNotice(booking.status === 'held' ? 'Slot held. Resume checkout from Appointments if needed.' : move ? 'Appointment rescheduled.' : 'Appointment confirmed.');
      setMove(undefined); setRefresh(x => x + 1); setStart(undefined);
      if (booking.status === 'held') await checkout(booking._id);
    });
  }
  function changeBranch(id: string) {
    setBranch(id); setIds([]); setStart(undefined); setPreferred('');
  }
  const staff = user && user.role !== 'customer';
  const bookingBranches = staff && user.role === 'super' ? catalog?.branches ?? [] : availableBranches;
  return <>
    <header><div className="top"><a className="brand" href="/"> <span>✳</span> Branchbook</a>
      <nav><button className={view === 'book' ? 'current' : ''} onClick={() => setView('book')}>Book a visit</button>
        {user && <button className={view !== 'book' ? 'current' : ''} onClick={() => {setView(staff ? 'desk' : 'appointments');setPage(1);}}>Appointments</button>}
      </nav>
      {user ? <button className="plain" onClick={() => {
        sessionStorage.removeItem('branchbook'); setToken(''); setUser(undefined); setView('book');
        setMove(undefined); setFilter(''); setReport(undefined); setAppointments([]); setAlerts([]);
      }}>Sign out</button> : <a className="plain" href="#account">Sign in</a>}</div></header>
    <main>
      <section className="hero"><p className="eyebrow">{view === 'book' ? business?.name ?? 'Branchbook' : user?.name}</p>
        <h1>{view === 'book' ? move ? 'Find a new time.' : 'Make time for care.' : staff ? 'Appointment desk' : 'Your visits'}</h1>
        <p>{view === 'book' ? 'Choose a location, build your visit, and find a time that fits.' : 'Review appointments and manage upcoming visits.'}</p>
      </section>
      {error && <p className="message error" role="alert">{error}</p>}
      {notice && <p className="message" role="status">{notice}</p>}
      {view === 'book' ? <div className="layout"><div className="steps">
        <section className="card"><h2>Choose a location</h2><div className="fields">
          <label>Business<select value={tenant} disabled={Boolean(move || user?.tenant)} onChange={e => {setTenant(e.target.value);changeBranch('');}}>
            {catalog?.businesses.map(b => <option key={b._id} value={b._id}>{b.name}</option>)}</select></label>
          <label>Branch<select value={branch} disabled={Boolean(move)} onChange={e => changeBranch(e.target.value)}>
            {availableBranches.map(b => <option key={b._id} value={b._id}>{b.name}</option>)}</select></label>
        </div>{locationRow && <p className="muted">{locationRow.address} · {locationRow.zone}</p>}</section>
        <section className="card"><h2>Select services</h2><p className="muted">Services run in the order you select them. Times include preparation and cleanup.</p>
          <div className="services">{menu.map(s => <button key={s._id} className={'service ' + (ids.includes(s._id) ? 'selected' : '')}
            disabled={Boolean(move) || (ids.length >= 5 && !ids.includes(s._id))} aria-pressed={ids.includes(s._id)}
            onClick={() => {setIds(list => list.includes(s._id) ? list.filter(id => id !== s._id) : [...list,s._id]);setPreferred('');setStart(undefined);}}>
            <span><small>{s.category}</small><strong>{s.name}</strong><small>{s.minutes+s.prep+s.cleanup} min</small></span>
            <strong>{fmt(s.branches[branch])}</strong></button>)}</div></section>
        <section className="card"><h2>Find a time</h2><div className="fields">
          <label>Date<input type="date" min={localDate(zone)} max={localDate(zone, Date.now()+90*86400000)} value={date} onChange={e => {setDate(e.target.value);setStart(undefined);}}/></label>
          <label>First service provider<select value={preferred} onChange={e => {setPreferred(e.target.value);setStart(undefined);}}>
            <option value="">Any available</option>{catalog?.employees.filter(p => p.tenant === tenant && p.skills.includes(selected[0]?.skill)).map(p => <option key={p._id} value={p._id}>{p.name}</option>)}</select></label>
        </div><div className="slots">{slots.map(ms => <button key={ms} aria-pressed={ms === start} className={ms === start ? 'selected' : ''} onClick={() => setStart(ms)}>{time(ms)}</button>)}</div>
        {slots.length === 0 && <p className="muted">{!ids.length ? 'Select a service to see available times.' : loaded ? 'No times available on this date.' : 'Checking availability…'}</p>}
        {loaded && !slots.length && user?.role === 'customer' && !move && <button disabled={busy} onClick={() => void run(async () => {
          await api('/waitlist', token, { branch, date, services: ids });
          setNotice('You’re on the waitlist. Open Appointments to check for an alert.');
        })}>Join waitlist</button>}</section>
      </div><aside><section className="card summary"><h2>Your visit</h2><p className="muted">{locationRow?.name ?? 'Select a branch'}</p>
        {selected.length ? <ol>{selected.map(s => <li key={s._id}>{s.name}</li>)}</ol> : <p className="muted">Select services to build your visit.</p>}
        <div className="total"><span>{duration} min{start ? ' · ' + time(start) : ''}</span><strong>{fmt(move?.total ?? price)}</strong></div>
        {staff && !move && <label>Customer<select value={customer} onChange={e => setCustomer(e.target.value)}><option value="">Select customer</option>
          {customers.map(c => <option key={c._id} value={c._id}>{c.name}</option>)}</select></label>}
        {!move && <label>Payment<select value={mode} onChange={e => setMode(e.target.value)}><option value="onsite">Pay at the branch</option>
          {catalog?.onlinePayments && <><option value="deposit">25% deposit</option><option value="full">Pay in full</option></>}</select></label>}
        {user ? <button className="primary" disabled={busy || !start || !slots.includes(start) || (Boolean(staff) && !move && !customer)} onClick={submit}>{move ? 'Save new time' : mode === 'onsite' ? 'Confirm appointment' : 'Reserve and pay'}</button>
          : <a className="primary" href="#account">Sign in to book</a>}
        {move && <button className="plain" onClick={() => setMove(undefined)}>Stop rescheduling</button>}
        {locationRow && <p className="muted">Changes close {locationRow.cancellationMinutes} minutes before a confirmed appointment.</p>}
      </section>
      {!user && <section className="card account" id="account"><h2>{register ? 'Create an account' : 'Sign in'}</h2>
        <form onSubmit={e => {e.preventDefault();const form = new FormData(e.currentTarget); void run(async () => {
          const result = await api<{token:string;user:User}>(register ? '/register' : '/login', '', {...Object.fromEntries(form), tenant});
          sessionStorage.setItem('branchbook', result.token);setToken(result.token);setUser(result.user);
          if (result.user.role !== 'customer') setView('desk');
        });}}>
          {register && <label>Name<input name="name" autoComplete="name" required/></label>}
          <label>Email<input name="email" type="email" autoComplete="email" required/></label>
          <label>Password<input name="password" type="password" autoComplete={register ? 'new-password' : 'current-password'} required/></label>
          <button className="primary" disabled={busy}>{register ? 'Create account' : 'Sign in'}</button>
        </form><button className="plain" onClick={() => setRegister(!register)}>{register ? 'Use an existing account' : 'Create a customer account'}</button></section>}
      </aside></div> : <>
        <section className="card"><div className="fields filters">
          <label>Branch<select value={filter} onChange={e => {setFilter(e.target.value);setPage(1);}}><option value="">All authorized branches</option>
            {bookingBranches.map(b => <option key={b._id} value={b._id}>{b.name} · {catalog?.businesses.find(t => t._id === b.tenant)?.name}</option>)}</select></label>
          <label>Status<select value={status} onChange={e => {setStatus(e.target.value);setPage(1);}}><option value="">All statuses</option>{['confirmed','completed','cancelled','held','expired'].map(s => <option key={s}>{s}</option>)}</select></label>
          <label>From (UTC)<input type="date" value={from} onChange={e => {setFrom(e.target.value);setPage(1);}}/></label>
          <label>Through (UTC)<input type="date" value={to} onChange={e => {setTo(e.target.value);setPage(1);}}/></label>
        </div></section>
        {staff && report && <section className="card"><div className="section-line"><h2>Branch performance</h2><button onClick={() => void run(async () => {
          const res = await fetch('/api/dashboard?' + query + '&format=csv', {headers:{Authorization:'Bearer '+token}});
          if (!res.ok) throw new Error('Export failed');
          const url = URL.createObjectURL(await res.blob());const a = document.createElement('a');a.href=url;a.download='branch-report.csv';a.click();setTimeout(() => URL.revokeObjectURL(url), 1000);
        })}>Export CSV</button></div>
          <div className="metrics">{[['Businesses',report.businesses],['Branches',report.branches],['Customers',report.customers],
            ['Appointments',report.rows.reduce((n,r)=>n+r.appointments,0)],['Revenue',fmt(report.rows.reduce((n,r)=>n+r.revenue,0))],
            ['Outstanding',fmt(report.rows.reduce((n,r)=>n+r.outstanding,0))],['Upcoming',report.rows.reduce((n,r)=>n+r.upcoming,0)],
            ['Completed',report.rows.reduce((n,r)=>n+r.completed,0)],['Cancelled',report.rows.reduce((n,r)=>n+r.cancelled,0)]].map(([label,value]) =>
              <div key={label}><small>{label}</small><strong>{value}</strong></div>)}</div>
          {report.rows.map(r => <div className="bar" key={r._id}><span>{catalog?.branches.find(b=>b._id===r._id)?.name}</span>
            <meter min={0} max={Math.max(1,...report.rows.map(x=>x.appointments))} value={r.appointments}/><span>{r.appointments}</span></div>)}
        </section>}
        {user?.role === 'customer' && alerts.length > 0 && <section className="card"><h2>Notifications</h2>
          <ul>{alerts.map(alert => <li key={alert._id}>{alert.message}</li>)}</ul>
        </section>}
        <section className="card"><h2>Appointments</h2><div className="table-wrap"><table>
          <thead><tr><th>Starts at</th><th>Services</th><th>Status</th><th>Balance</th><th>Actions</th></tr></thead><tbody>
          {appointments.map(b => {
            const visibleStatus = b.status === 'held' && b.expires <= Date.now() ? 'expired' : b.status;
            return <tr key={b._id}><td>{bookingTime(b)}<small>{catalog?.branches.find(x=>x._id===b.branch)?.name}</small></td>
              <td>{b.serviceIds.map(id => catalog?.services.find(x=>x._id===id)?.name ?? id).join(', ')}</td><td><span className={'pill '+visibleStatus}>{visibleStatus}</span></td>
              <td>{fmt(b.total-b.paid)}</td><td><div className="actions">
                {visibleStatus === 'held' && user?.role !== 'provider' && <button disabled={busy} onClick={() => void run(() => checkout(b._id))}>Pay</button>}
                {visibleStatus === 'confirmed' && b.start > Date.now() && user?.role !== 'provider' && <button onClick={() => {
                  setMove(b);setTenant(b.tenant);setBranch(b.branch);setIds(b.serviceIds);setPreferred('');setStart(undefined);setView('book');
                }}>Reschedule</button>}
                {((visibleStatus === 'confirmed' && b.start > Date.now()) || visibleStatus === 'held') && user?.role !== 'provider' &&
                 <button disabled={busy} onClick={() => void run(async () => {
                   await api('/bookings/'+b._id,token,{action:'cancelled'},'PATCH');setNotice('Appointment cancelled.');setRefresh(x=>x+1);
                 })}>Cancel</button>}
                {visibleStatus === 'confirmed' && b.end <= Date.now() && staff &&
                 <button disabled={busy} onClick={() => void run(async () => {
                   await api('/bookings/'+b._id,token,{action:'completed'},'PATCH');setNotice('Appointment marked complete.');setRefresh(x=>x+1);
                 })}>Complete</button>}
              </div></td></tr>;
          })}</tbody></table></div>
          {!appointments.length && <p className="muted">No appointments match these filters.</p>}
          <div className="pagination"><button disabled={page===1} onClick={()=>setPage(page-1)}>Previous</button>
            <span>Page {page} · {total} appointments</span><button disabled={page*30>=total} onClick={()=>setPage(page+1)}>Next</button></div>
        </section>
      </>}
    </main><footer>Branchbook</footer>
  </>;
}
createRoot(document.getElementById('root')!).render(<App/>);
