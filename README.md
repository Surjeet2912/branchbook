# Branchbook

Branchbook is a local demo of a multi-business appointment system. The public portal shows real appointment availability. The staff desk supports booking, rescheduling, cancellation, completion, and branch reports. All seed data is fictional.

## Run locally

Requires Node.js 24, Docker Compose, and OpenSSL. Run these commands from the repository root.

```sh
npm ci
cp .env.example .env
sed -i "s/^JWT_SECRET=.*/JWT_SECRET=$(openssl rand -hex 32)/" .env
docker compose up -d --wait mongo
docker compose run --rm mongo-init
npm run seed
npm run dev
```

Run `npm run web` in another terminal and open <http://localhost:5173>. If the seed starts before the first replica-set election finishes, rerun `npm run seed`. The seeder replaces demo records with fixed IDs and keeps newly created bookings. Use a dedicated local database.

The public portal supports account registration. For the seeded roles, the seeder derives a bcrypt hash from the fictional demo password shown below.

| Role | Demo login |
| --- | --- |
| Super Admin | super@example.test |
| Business Owner | owner@studio1.test |
| Branch Manager | manager@studio1.test |
| Receptionist | receptionist@studio1.test |
| Service Provider | provider@studio1.test |
| Customer | customer@studio1.test |

Demo password for all six roles is `Branchbook-demo-26`. Replace the demo users and seed credentials before exposing the app publicly. Owners, managers, receptionists, providers and customers also have accounts at `studio2.test` and `studio3.test`.

## Stripe test mode

The portal defaults to payment at the branch. For hosted Checkout, set `STRIPE_SECRET` to a test-mode key and set `STRIPE_WEBHOOK_SECRET` to the signing secret for `/api/stripe/webhook`. Forward test events to port 4000 with the Stripe CLI and restart the API. Then choose full payment or a 25% deposit. All payment amounts are in USD cents. The payment return page displays a pending message until the signed payment webhook is applied. Checkout must start within the first five minutes of the 35-minute appointment hold. The next schedule read immediately ignores an expired hold. A background job marks it expired and sends a branch refresh.

## Architecture

```mermaid
flowchart TD
    Portal["Public booking portal and staff desk"] --> API["Express API"]
    API --> Auth["JWT identity and tenant scope"]
    API --> Engine["Branch hours, staff and resources"]
    Engine --> DB["MongoDB replica set"]
    API --> Checkout["Stripe test Checkout"]
    Checkout --> Webhook["Signed payment webhook"]
    Webhook --> DB
    DB --> Changes["Committed booking changes"]
    Changes --> Socket["Socket.IO branch events"]
    Socket --> Portal
```

```mermaid
sequenceDiagram
    participant P as Portal
    participant A as Booking API
    participant M as MongoDB
    participant S as Stripe
    P->>A: Reserve appointment
    A->>M: Lock business and check occupancy
    A->>M: Commit hold and audit row
    A-->>P: Return hold ID
    P->>A: Open Checkout
    A->>S: Create idempotent session
    S->>A: Send signed payment event
    A->>M: Deduplicate intent and confirm active hold
    A-->>P: Refresh via Socket.IO
```

- Branch hours and split staff shifts use the branch timezone. Each service consumes one consecutive interval including setup and cleanup. Groups of required resources are assigned by type, and the first service can honor a provider preference.
- Availability previews use 15-minute increments over a 90-day horizon. Creation and rescheduling recompute availability inside the write transaction. The busy query spans the whole tenant because one provider can work at several branches.
- Public Socket.IO events carry a branch identifier and trigger a fetch. Booking details and customer data go through authenticated HTTP endpoints.
- Customers can join a branch, date and service waitlist. Cancellation and expiry notify matching customers, who must reserve through the regular scheduling transaction. Notifications also cover confirmations, rescheduling and 24-hour reminders.
- Audit snapshots record creation, rescheduling, cancellation, completion, payment confirmation and expired holds. Held bookings and completed appointments remain queryable.

## Decisions

The tenant document acts as a write lock for booking mutations. The transaction takes that lock before reading existing bookings. When MongoDB retries a write conflict, the new transaction reads the winner's committed booking. This gives a simple correctness boundary across employees and resources at all locations, with lower same-business write throughput as a tradeoff.

Expired holds release capacity based on their timestamps even if the cleanup job runs late. Stripe intent IDs deduplicate payments, and payments arriving after expiry enter review. The current implementation records late payments for investigation. Refund execution, cancellation charges, balance collection after deposits, and reconciliation with Stripe are outside this implementation.

The demo prioritizes the end-to-end booking flow. Branches, providers, services and resources are configured by seed data. Administrative catalog editing, packages and memberships, customer CRM notes and invoices, drag-and-drop calendar, employee utilization and retention reports, and full entity search and pagination are pending.

## API and tests

The OpenAPI document is available at <http://localhost:4000/api/openapi.json>.

```sh
npm run check
npm run build
npm test
```

The test suite starts a temporary MongoDB replica set. Set `TEST_MONGO_URL` to use a local replica-set instance instead. The suite creates and drops a fresh database, so point it at a development instance. Tests cover timezone handling, service sequencing, shared-resource exclusion, cross-branch employee exclusion, tenant and branch scope, duplicate waitlist registration, cancellation alerts, simultaneous reservations, expiry, duplicate Stripe intent handling and cancellation policy. Stripe delivery itself requires test-mode keys and webhook forwarding.
