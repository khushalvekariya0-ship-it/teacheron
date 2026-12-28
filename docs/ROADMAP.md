# Roadmap

What is built and what is left, checked against the code on 2026-12-15.

- **[x]** the code is there and runs on the real backend (MongoDB; see [BACKEND.md](BACKEND.md)). Some items also need an outside service's keys, which is noted.
- **[ ]** not built, or not finished.

The original plan used NestJS, PostgreSQL, Redis, Algolia and AWS. The site was built on Next.js and MongoDB instead, so those items are gone from this list.

---

## Before real users

Setup and decisions for the site owner, not code. The full checklist is in [MONGODB_SETUP.md](MONGODB_SETUP.md#launch-checklist).

- [ ] Stripe keys and webhook, then one real test payment. Test payments (`PAYMENTS_DEMO=1`) must be off: while they are on, anyone can "pay" for free
- [ ] Facebook sign-in: the Meta app has to be published, which needs Meta's business verification
- [ ] Apple sign-in (optional): an Apple Developer account and the four `APPLE_*` settings
- [ ] Terms and Privacy: the legal company name, mailing address and governing law, then a lawyer's review
- [ ] Own domain, and email sent from that domain
- [ ] Daily database backups, and one practice restore
- [ ] Go through the main flows on the MongoDB backend: sign-up, booking, payment, messages, files, live class, admin tools
- [ ] Approve the policy defaults in [DECISIONS.md](DECISIONS.md)

---

## Phase 1: Marketplace

**Built**

- [x] Public site: home, how it works, audience pages, pricing, about, FAQ, blog, subjects, locations, safety, terms and privacy
- [x] SEO: page metadata, canonical URLs, JSON-LD, `sitemap.xml`, `robots.txt`, preview pictures for shared links, branded 404 and error pages
- [x] Accounts: student, parent and tutor sign-up, email codes, password reset, changing email and password, deleting the account, two-step login with backup codes, sign-in rate limits
- [x] Google, Facebook and Apple sign-in (each needs its keys)
- [x] Age rules: under-13s refused; 13–17 need a parent's approval by emailed link
- [x] Parent accounts with child profiles
- [x] Student and tutor setup, saved as they go
- [x] Tutor profiles with photo, intro video, education, verification, reviews, rates, real lesson stats and an automatic Top tutor badge
- [x] Tutor search with filters, sorting and distance in any country; compare up to three; favorites
- [x] Saved searches for tutors and jobs, with alerts at once, daily or weekly, on the site and by email
- [x] Transparent matching and the "Help me find a tutor" flow
- [x] Tutor jobs: post, pause, close; job board; applications with lead credits
- [x] Messaging with attachments, block, report and unread counts
- [x] Contact-detail protection in messages, files (text, pictures, QR codes, PDFs, Word) and live classes, with warnings, appeals and staff tools
- [x] Reviews from completed lessons only, with tutor responses
- [x] Uploads with access checks and short-lived links
- [x] Email: codes, password reset, parent approval, notification copies (needs a mailbox or Resend)
- [x] Contact form, saved and answered in Admin → Messages
- [x] Upload safety: a file must be what it says it is, and PDFs with scripts or Word files with macros are refused
- [x] Error monitoring: server and browser errors in Admin → Site errors, with alerts to staff
- [x] Automated tests of the money rules and the main flows (`npm test`, `npm run test:flows`)
- [x] Admin console: users, tutors, verification, reports, reviews, jobs, subjects, content, announcements, staff permissions, audit log

**Left**

- [ ] Scanning uploads for known viruses: built, but it needs a ClamAV server (`CLAMAV_HOST`)
- [ ] Rate limits in a shared store; today each server instance counts on its own
- [ ] Product analytics
- [ ] A staging site; the tests on GitHub (`.github/workflows/tests.yml`) haven't run there yet

## Phase 2: Scheduling and payments

**Built**

- [x] Availability, exceptions, booking rules and trials; time slots safe across clock changes and time zones
- [x] Booking for trial, regular and weekly lessons, instant or by approval, for yourself or a child
- [x] No double bookings: checked in the database transaction, buffer included; times outside the tutor's availability are refused
- [x] A meeting place for in-person lessons, seen only by the two sides and staff
- [x] Verification badges that expire after two years and can be withdrawn
- [x] Reschedule (with requests, suggested times and a limit across the whole chain), cancel with policy refunds, no-shows, disputes
- [x] Unanswered requests expire at the lesson's start time and are refunded; finished lessons complete by themselves after a day
- [x] Lesson reminders, the day before and an hour before
- [x] Card payments through Stripe, or Razorpay (card and UPI): held for requests, taken on acceptance, refunds with retries, paying again after a failure, checked webhooks (needs keys; the Stripe code hasn't taken a real payment yet)
- [x] Study Credits (learner wallet), including the credit for a tutor no-show; free tutor switch after a paid trial
- [x] Bank disputes (chargebacks) reported by Stripe or Razorpay: the tutor's pay is held, staff are told, and the bank's decision is applied
- [x] Local currencies; tutor plans and lead-credit packs that staff can edit; promo codes
- [x] Tutor payouts sent by hand: what each tutor is owed, recording a payout, marking one failed
- [x] Live classroom: video, screen share, whiteboard, PDF worksheets, guests, device check, recording to the person's device, captions, attendance (needs LiveKit)
- [x] The class whiteboard is saved by itself, looks the same on every screen, and a class ended by mistake can be opened again
- [x] Optional AI recap of a lesson (needs a Gemini key)
- [x] Tutors' own Zoom / Google Meet links (off by default, behind a feature flag)
- [x] Add a lesson to Google Calendar or download an `.ics` file

**Left**

- [ ] Automatic tutor payouts (for example Stripe Connect)
- [ ] Bank disputes over Study Credits, plans or lead credits: recorded and staff are told, but the credits aren't taken back
- [ ] Automatic renewal of tutor plans. A plan is paid a month at a time and nothing renews by itself
- [ ] An earlier deadline for unanswered requests than the lesson's start time ([D13](DECISIONS.md#d13-unanswered-booking-requests))
- [ ] Keep the policy a lesson was booked under; today a policy change also applies to existing bookings ([D16](DECISIONS.md#d16-policy-changes-vs-existing-bookings))
- [ ] Staff can still move a disputed lesson to refunded or completed without going through the dispute's resolution
- [ ] Text messages ([D22](DECISIONS.md#d22-sms-referrals-and-tax))
- [ ] Two-way calendar sync

- [ ] Background checks for tutors ([D15](DECISIONS.md#d15-verification-requirements))

## Phase 3: Learning

**Built**

- [x] Learning goals with topics, progress notes, and homework (set, hand in with a file, review); parents see each child's progress
- [x] Only tutors who teach a learner can write notes, goals and homework for them
- [x] Dashboard charts for learners, tutors and staff
- [x] Response time and completed lessons worked out from real activity
- [x] Free English level test

**Left**

- [ ] Homework reminders before and after the due date
- [ ] Monthly progress emails for parents
- [ ] Saved match results, and match weights that staff can change ([D14](DECISIONS.md#d14-matching-weights-and-rules))
- [ ] More tutor analytics: rebooking rate, lesson outcomes

## Phase 4: Growth

**Built**

- [x] Feature flags with percentage rollout
- [x] Location pages; countries, states and cities worldwide
- [x] Featured tutors on the home page, chosen by staff; this never changes search order ([D9](DECISIONS.md#d9-featured-placement-never-affects-ranking))

**Left**

- [ ] Referral program
- [ ] Paid featured placement, clearly labelled
- [ ] Subject-in-city pages, only where there are tutors
- [ ] Lesson packages and group lessons
- [ ] Mobile apps with push notifications
- [ ] School and organization accounts
- [ ] The site in other languages
