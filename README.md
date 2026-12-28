# TutorLink

**Find the right tutor. Learn with confidence.** TutorLink is a tutoring marketplace that connects students and parents with tutors for online and in-person lessons, in any country: search and transparent matching, tutor jobs, messaging, scheduling and payments, live classes, learning progress, and a full trust & safety console for staff.

Live site: <https://tutor-two-puce.vercel.app>. Every push to `main` is deployed there.

## How it runs

| Part | What it uses |
|---|---|
| Website and API | Next.js 16 on Vercel (functions in Mumbai, `bom1`), or any Node.js server |
| Data and sign-in | MongoDB (a replica set; every save is a transaction). Email + password, Google, Facebook and Apple, with two-step login |
| Files | MongoDB GridFS on Vercel, the server's disk elsewhere |
| Payments | Stripe, with Razorpay as the fallback when the Stripe keys are empty. Tutor payouts are sent by hand and recorded in the admin panel |
| Live classes | LiveKit (video, screen share, shared whiteboard) |
| Email | An SMTP mailbox or Resend |

Each outside service switches on when its settings are filled in. What happens without them is under [Settings](#settings).

## Quick start

Requires **Node.js 20.9 or later** and a **MongoDB replica set** (local or Atlas; see [step 1 of the setup guide](docs/MONGODB_SETUP.md#1-mongodb-as-a-replica-set)).

```bash
npm install
cp .env.example .env.local   # then fill in MONGODB_URI and AUTH_SECRET
npm run db:migrate           # collections, indexes and starting content
npm run dev
```

Open <http://localhost:3000>. If port 3000 is already in use, Next.js picks the next free port; use the address printed in the terminal.

### First administrator

There are no demo accounts or sample tutors: a new database starts with the subject catalog, FAQs, blog posts and feature flags only. Sign up on the site, then give that account staff access:

```bash
npm run db:make-admin -- you@example.com               # administrator, every permission
npm run db:make-admin -- helper@example.com --support  # support staff, fewer permissions
```

The admin panel is at `/admin`. Administrators can manage other staff in Admin → Users.

## Settings

[`.env.example`](.env.example) explains the settings, and [`docs/MONGODB_SETUP.md`](docs/MONGODB_SETUP.md) has the steps for each service.

| Settings | Without them |
|---|---|
| `MONGODB_URI`, `AUTH_SECRET` | Required |
| `NEXT_PUBLIC_SITE_URL` | Links in emails and the Google / Facebook / Apple sign-in need the real `https://` address |
| `SMTP_*` or `RESEND_API_KEY`, with `EMAIL_FROM` | New accounts are confirmed straight away and password reset is off |
| `GOOGLE_*`, `FACEBOOK_*`, `APPLE_*` | That sign-in button isn't shown |
| `STRIPE_*` (or `RAZORPAY_*`) | Free lessons and trials work; paid lessons, credits and paid plans are refused |
| `LIVEKIT_*` | Lessons use the basic classroom (own camera, whiteboard, chat) |
| `GEMINI_API_KEY` | No AI recap of lessons |
| `CLAMAV_HOST` | Uploads are checked for type, scripts and macros, but not for known viruses |
| `CRON_SECRET` | `/api/cron` can't be called; the other triggers for scheduled jobs still work |

> **Test payments.** `PAYMENTS_DEMO=1` makes "Pay" succeed without any money moving, so the paid flows can be tried. Anyone can then book paid lessons for free, so it must be off before real users arrive. Adding Stripe or Razorpay keys switches it off.

## Feature tour

**Visitors** search tutors by subject, place and distance, online or in person, schedule, price, experience, language and verification, and compare up to three. **Help me find a tutor** (`/concierge`) builds a shortlist where every match factor and weight is explained. There are also subject and location pages, the tutor job board, a free English level test, pricing, FAQ and a blog.

**Students** book trial and regular lessons (weekly too), pay by card or with Study Credits, use promo codes, reschedule or cancel with the refund shown first, join the live class, message tutors, post a job, follow goals and homework, leave reviews and report problems.

**Parents** do the same for each child, with child profiles and each child's lessons, homework and progress notes.

**Tutors** go through a guided setup (`/onboarding/tutor`), then manage their profile, availability, booking rules and trials, accept requests, teach, write progress notes, set and review homework, apply to student jobs with lead credits, and see earnings, payouts and their plan.

**Live class** (`/classroom/<booking>`): video, screen share, a shared whiteboard with PDF worksheets, chat, raise hand, recording to the person's own device, captions and attendance.

**Staff** (`/admin`) see only what their permissions cover: users, tutors, verification, bookings, payments and payouts, disputes, reports, reviews, chat safety, contact messages, subjects and content, plans and promotions, settings, feature flags and the audit log.

**Safety**: phone numbers, emails, social handles and requests to meet or pay outside TutorLink are stopped in messages, files and live classes. Under-13s can't sign up, and students aged 13–17 need a parent's approval by email.

## Project structure

```text
src/
  app/
    (site)/          Public pages: home, search, tutor profiles, jobs, content
    (auth)/          Login, register, welcome, password reset, email verification
    onboarding/      Student and tutor setup
    dashboard/       Student, parent and tutor workspace (role-aware)
    classroom/       The live lesson room
    admin/           Staff console (permission-filtered)
    api/             The server's API (actions, state, auth, pay, classroom, files …)
    auth/            Google / Facebook / Apple return, email links
  components/
    ui/              Design-system primitives (Radix + cva)
    motion/          Animation
    domain/          Pieces shared between features (TutorCard, BookingCalendar …)
    <feature>/       home, search, booking, classroom, dashboard, admin …
  lib/
    domain/          actions.ts: every business rule; contact.ts: what counts as contact details
    store/           The browser's copy of the data (zustand); sends each action to the server
    data/            Subject catalog, countries, plans and platform defaults
    booking.ts …     Pure rules: bookings, matching, search, time zones, money
  server/            Server only: database, action engine, sign-in, payments, files, email, scheduler
tests/               unit (rules) and flows (the built site)
scripts/             Database setup, starting content, first administrator, email check
docs/                Documentation (below)
```

### How a save works

The browser sends `POST /api/actions { action, args }`. The server checks the sign-in and the arguments, loads the rows the action needs, runs the rule from `src/lib/domain/actions.ts` inside a MongoDB transaction, writes only what changed, and answers with the result and the refreshed state. Nothing in the browser can change data on its own. Details, and how to add an action: [`docs/BACKEND.md`](docs/BACKEND.md).

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start the development server |
| `npm run build` | Production build |
| `npm run start` | Serve the production build (also runs the scheduled jobs) |
| `npm run lint` | ESLint (Next.js + React Compiler rules) |
| `npm test` | Quick tests of the rules (money, disputes, uploads, contact details) |
| `npm run test:flows` | Tests of the main flows on the built site; run `npm run build` first ([details](docs/BACKEND.md#testing)) |
| `npm run db:migrate` | Create collections, indexes and starting content |
| `npm run db:status` | Check the database without changing it |
| `npm run db:make-admin -- <email>` | Give or remove staff access, or reset two-step login |
| `npm run db:backup` | Copy the live database to this computer ([steps](docs/BACKUP.md)); `db:backup:schedule` does it daily |
| `npm run db:restore` | Put a backup into a new database |
| `npm run email:check` | Check the email settings |

## Tech stack

Next.js 16 (App Router) · React 19 · TypeScript (strict) · Tailwind CSS v4 · Radix UI with class-variance-authority · Framer Motion and GSAP · zustand · React Hook Form + Zod · MongoDB driver · LiveKit · Lucide icons · Instrument Sans, Instrument Serif and IBM Plex Mono.

This Next.js version differs from older ones. Read the guides in `node_modules/next/dist/docs/` before changing framework code ([`AGENTS.md`](AGENTS.md)).

## Ground rules

- Money is an integer in the currency's minor unit (cents, paise), and amounts in different currencies are never added together. Times are stored in UTC and shown in the viewer's time zone.
- The UI never sets a status directly. It calls an action, which checks the person and the rules and returns `{ ok: true, data }` or `{ ok: false, error }`.
- Search and matching are transparent; featured placement never changes ranking.
- No invented tutors, credentials, reviews or statistics.
- Secrets stay on the server; only `NEXT_PUBLIC_*` settings reach the browser.

## Documentation

**Current**

| Document | Contents |
|---|---|
| [Setup](docs/MONGODB_SETUP.md) | MongoDB, email, social sign-in, live classes, payments, launch checklist |
| [Backup](docs/BACKUP.md) | Daily database backup, and putting one back |
| [Backend](docs/BACKEND.md) | How the server works: actions, permissions, sign-in, files, classroom, payments, scheduled jobs |
| [Roadmap](docs/ROADMAP.md) | What is built and what is left |

**From the early preview.** These still help with design and intent, but parts describe the browser-only preview or a planned NestJS / PostgreSQL backend that wasn't built. Where they disagree with Backend, Backend is right.

| Document | Contents |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | The original production plan |
| [Routes](docs/ROUTES.md) | Pages and who they are for |
| [API](docs/API.md) | The planned REST API (not the one in `src/app/api`) |
| [State machines](docs/STATE_MACHINES.md) | Booking, job, application, verification, dispute and payment lifecycles |
| [Decisions](docs/DECISIONS.md) | Policy defaults and open questions for the product owner |
| [Design system](docs/DESIGN_SYSTEM.md), [Frontend guide](docs/FRONTEND_GUIDE.md) | Look, components and how pages are built |
