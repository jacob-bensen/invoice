# DecentInvoice

Invoicing for freelancers. Create an invoice, send a private link, see when the
client opens it, and get paid.

Node 22, Express 5, EJS, PostgreSQL, Tailwind CSS 4 and Alpine.js. Payments run
on Stripe and email on Resend. Both are optional in development.

## Run it locally

You need Node 22 or later and PostgreSQL.

```sh
npm install
createdb decentinvoice
export DATABASE_URL=postgres://localhost:5432/decentinvoice
export SESSION_SECRET=anything-long-and-random
npm run db:migrate
npm run db:seed     # optional demo data
npm run dev         # http://localhost:3000
```

The demo accounts are `pro@demo.test`, `free@demo.test` and `new@demo.test`,
all with the password `password123`.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Builds assets, starts the server and restarts on changes |
| `npm run build` | Builds CSS, JavaScript and fonts into `public/assets` |
| `npm start` | Starts the server. Run `npm run build` first |
| `npm test` | Runs every file in `tests/`. No database needed |
| `npm run test:db` | Runs the SQL against PostgreSQL, in a schema it creates and drops |
| `npm run db:migrate` | Applies `db/schema.sql`. Safe to run again |
| `npm run db:seed` | Replaces the demo accounts. Refuses to run in production |

## Where things are

| Path | Contents |
| --- | --- |
| `server.js` | App setup, middleware and error pages |
| `routes/` | One file per area: auth, invoices, payments, recurring, clients, billing, share links |
| `views/` | EJS pages, with shared pieces in `views/partials` |
| `assets/` | Source CSS and JavaScript. Colours are set at the top of `app.css` |
| `lib/` | Money, email, Stripe links, share messages and invoice totals |
| `jobs/` | Scheduled emails and recurring invoices, started from `jobs/index.js` |
| `db.js`, `db/` | Database queries |
| `db/schema.sql` | The whole schema, written so it can be re-applied |
| `master/` | Plan, backlog, changelog and actions for the owner |
| `invoiceflow/` | A separate Java app. Not used by this one |

## Deploy

`.env.example` lists every setting. The `Procfile` is set up for Heroku: assets
build during the deploy and the database is migrated in the release phase.
`GET /healthz` returns 200 when the app can reach its database.
