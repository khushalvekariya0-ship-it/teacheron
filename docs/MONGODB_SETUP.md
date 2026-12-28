# Setting up TutorLink with MongoDB

TutorLink keeps everything in **MongoDB**: accounts and sign-in, bookings, messages, payments and the
site's content. Uploaded files (tutor photos, intro videos, documents) are kept in a folder on the
server. This takes about 15 minutes, once.

> **Keep secrets private.** Put them in `.env.local` on your computer (and later in your server's
> environment). Never send them in chat or email, and never in a setting that starts with `NEXT_PUBLIC_`.

---

## 1. MongoDB as a replica set

Bookings and payments are saved in **transactions** (two people can never book the same time), and
MongoDB only offers transactions on a replica set. A replica set of one server is enough.

**On Windows** (MongoDB installed as a service): open PowerShell **as administrator** and run:

```powershell
$cfg = "C:\Program Files\MongoDB\Server\8.0\bin\mongod.cfg"
Copy-Item $cfg "$cfg.bak"
(Get-Content $cfg) -replace '^#replication:', "replication:`n  replSetName: rs0" | Set-Content $cfg
Restart-Service MongoDB
Start-Sleep 5
mongosh --quiet --eval "rs.initiate({_id:'rs0',members:[{_id:0,host:'127.0.0.1:27017'}]})"
```

**On Linux:** add to `/etc/mongod.conf`

```yaml
replication:
  replSetName: rs0
```

then `sudo systemctl restart mongod` and `mongosh --eval "rs.initiate()"` once.

Other apps on the same MongoDB keep working: a one-server replica set accepts the same connections.
**MongoDB Atlas** clusters are replica sets already.

## 2. Settings in `.env.local`

Copy `.env.example` to `.env.local` (if it isn't there yet) and fill in:

| Setting | What to put |
|---|---|
| `MONGODB_URI` | `mongodb://127.0.0.1:27017/?replicaSet=rs0` for MongoDB on this computer; for Atlas the `mongodb+srv://…` string from **Connect → Drivers**, with your password. |
| `MONGODB_DB` | The database name, e.g. `teacheron`. |
| `AUTH_SECRET` | 32+ random characters: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` |
| `NEXT_PUBLIC_SITE_URL` | The address people open the site at: `http://localhost:3000` on this computer, your `https://` domain later. |
| `UPLOAD_DIR` | Optional. Where uploaded files go (default: the `uploads` folder in the project). |
| `FILE_STORAGE` | Optional. `disk` (UPLOAD_DIR) or `mongodb` (files kept in the database with GridFS, up to 4 MB each; intro videos then go in as YouTube/Vimeo links). Defaults to `mongodb` on Vercel, which has no lasting disk, and `disk` everywhere else. |

## 3. Create the collections

```
npm run db:migrate
```

It checks that MongoDB is a replica set, creates every collection with its indexes (the unique ones
keep rules such as "one trial per tutor and student" and "no two bookings at the same time"), and adds
the starting content: the subjects and subject areas, the FAQs, the blog articles and the feature flags.
Running it again only adds what's missing, which includes starting content you deleted in the admin: on a live
site run `node scripts/db-setup.mjs --indexes` instead (collections and indexes only). `npm run db:status` shows what exists without changing anything.

## 4. Make yourself the administrator

Staff accounts can't be chosen at sign-up (that keeps strangers out of the admin panel).

1. Start the site (`npm run dev`), open `/register` and sign up with **your own email**. (Without an email
   service the account is confirmed straight away; with one, enter the 6-digit code from the email.)
2. In the terminal run (with your email):
   ```
   npm run db:make-admin -- you@your-domain.com
   ```
3. Sign out, sign back in — you land in `/admin` with every permission.
4. Go to **Admin → Security** and turn on **two-step login** with an authenticator app, and keep the
   10 backup codes.

`--support` makes support staff, `--revoke` removes staff access, and `--reset-mfa` removes an account's
two-step login if its phone is lost.

## 5. Check it works

Open `http://localhost:3000/api/health`: it says whether the database answers and whether it's a replica set.

## 6. Email from the site (sign-up codes, password reset, parent approval, notifications)

With an email service, new accounts confirm their email with a **6-digit code**, "Forgot your password?"
sends a reset code and link, 13–17 students' parents get an approval link, and notifications are copied
by email. Without one, new accounts are confirmed straight away and password reset is switched off.

**Quickest: your Gmail account (free, up to about 500 emails a day).**

1. Turn on **2-Step Verification** for the Google account: <https://myaccount.google.com/security>.
2. Open <https://myaccount.google.com/apppasswords>, create one named `TutorLink`, copy the 16 letters.
3. Add to `.env.local`:
   ```
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=465
   SMTP_USER=yourname@gmail.com
   SMTP_PASS=abcdabcdabcdabcd
   EMAIL_FROM="TutorLink <yourname@gmail.com>"
   ```
4. Check it: `npm run email:check -- you@example.com`, then restart the site.

For a real launch use a sending service with your own domain, e.g. Resend (`RESEND_API_KEY` + `EMAIL_FROM`).

## 7. Google, Facebook and Apple sign-in

Each button appears only when its settings are filled in. In every provider's console the **redirect /
callback URL** is `<NEXT_PUBLIC_SITE_URL>/auth/callback` (e.g. `https://your-domain.com/auth/callback`;
add `http://localhost:3000/auth/callback` while testing where the provider allows it).

- **Google** (<https://console.cloud.google.com/>): Google Auth Platform → set up branding (name, support
  email, privacy and terms links), audience *External* (press **Publish app** before real people use it),
  scopes `openid`, `email`, `profile`; **Clients → Create client → Web application** with the redirect URL
  above. Put the client id and secret in `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`.
- **Facebook** (<https://developers.facebook.com/>): create an app with **Facebook Login**, add the redirect
  URL under *Valid OAuth Redirect URIs*, ask for `email` and `public_profile`. App id and secret →
  `FACEBOOK_CLIENT_ID` / `FACEBOOK_CLIENT_SECRET`.
- **Apple** (needs the paid Apple Developer Program): create a **Services ID** with *Sign in with Apple*,
  domain and return URL as above (https only), and a **key** with *Sign in with Apple*. Put the Services ID,
  your Team ID, the key's id and the `.p8` file's contents in `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`,
  `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY` (newlines written as `\n`).

What the site does on top: a first-time social account chooses Student, Parent or Tutor once; a social
sign-in that matches an existing account's confirmed email waits for a 6-digit code sent to that email
before it works; accounts can connect and disconnect providers in Settings → Security.

## 8. Running it on a server

`npm run build` then `npm run start` (behind an HTTPS proxy such as nginx or Caddy). The proxy must pass the
visitor's real address, or sign-in limits and the login history see the wrong one (or one a visitor made up).
In nginx:

```nginx
location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_set_header Host $host;
  proxy_set_header X-Real-IP $remote_addr;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
}
```

Caddy's `reverse_proxy` sets `X-Forwarded-For` by itself. The site reads the last address in that header (the
one the proxy added), so keep the `X-Forwarded-For` line as above. The scheduled jobs
(lesson reminders, finishing past lessons, expiring unanswered requests, closing classrooms, refund
retries) run inside the server every 10 minutes; set `SCHEDULER=off` if an outside cron calls
`GET /api/cron` (with `Authorization: Bearer <CRON_SECRET>`) instead. On Vercel, the GitHub workflow
`.github/workflows/scheduler.yml` calls `/api/cron/tick` every 10 minutes; if the site's address changes, set the
repository variable `SITE_URL` (GitHub → Settings → Secrets and variables → Actions → Variables).

**Back up** both the database (`mongodump`) and the `UPLOAD_DIR` folder.

---

## 9. Live classroom (video, screen share, shared whiteboard)

Online lessons open the TutorLink classroom: tutor and student see and hear each other, share
screens, draw on one whiteboard (the tutor can let the student draw, paste screenshots and save the
board to the lesson page), use the lesson chat, live captions and a transcript, and the tutor can let
in a guest from a guest link. Video goes through **LiveKit**, a media server. Until it's set up,
lessons use the basic classroom (your own camera, a whiteboard on your device, the chat).

**Option A: LiveKit Cloud (easiest).**

1. Create an account at <https://cloud.livekit.io> and a project (choose the region closest to most of
   your users).
2. **Settings → API keys → Create key.** Copy the **API key**, the **API secret** (shown once) and the
   project's **WebSocket URL** (`wss://<project>.livekit.cloud`).
3. Put them in `.env.local` (never in chat):
   ```
   LIVEKIT_API_KEY=…
   LIVEKIT_API_SECRET=…
   LIVEKIT_WS_URL=wss://<project>.livekit.cloud
   ```
4. Rebuild and restart the site. A lesson's classroom now opens the live room 15 minutes before it
   starts. The free plan has a monthly limit of minutes; check LiveKit's pricing page before launch.

**Option B: your own server.** Run LiveKit on a server with a public address (see
<https://docs.livekit.io/home/self-hosting/deployment/>), open its ports (7880 TCP for signalling
through your HTTPS proxy, 7881 TCP and 50000–60000 UDP for media), and set the same three values.
A path in the address (`wss://your-domain.com/livekit`) works too. Use your own long random API key and
secret in LiveKit's config, not its `devkey` / `secret` development defaults.

**Optional Gemini key (AI recap and better reading of class pictures).** With `GEMINI_API_KEY` (from
<https://aistudio.google.com/apikey>; there's a free tier), the tutor's caption transcript gets a short
recap (summary, what was taught, homework) on the lesson page, sent to Google with contact details
already hidden. The same key lets Gemini read the class pictures that are checked for contact details
(whiteboard, shared screen, camera), which catches handwriting and Gujarati / Hindi digits far better than
the built-in reader; the pictures go to Google only for that reading and aren't stored. Without the key
nothing is sent and the built-in reader does it alone. Your privacy policy should mention both.

How it behaves:

- The room is open from 15 minutes before the lesson until 30 minutes after it ends, or until the tutor
  presses **End class**. Rooms of finished lessons are closed automatically.
- The tutor hosts. The student (or parent) joins from the lesson page. Staff with "Bookings" permission
  can join as host; that's recorded in the audit log.
- **Guest link** (People panel or the lesson page): someone without an account enters their name and
  waits until the tutor admits them; it works only during this lesson, and "New link" or "Turn off"
  stops the old one.
- Chat in class is the family's normal conversation with the tutor, so contact details are blocked as
  everywhere else. Images put on the whiteboard and boards saved to the lesson page are read for
  contact details first; captions and transcripts have contact details hidden.
- **Contact details in class**: phone numbers, emails and social media are also checked in what people
  say (on computers, while their microphone is on, in Chrome or Edge, also when said in pieces), on the
  whiteboard, on shared screens and on camera (paper held up). The tutor sets the class language (English,
  Hindi, Gujarati …) so speech is understood. Asking to talk, meet or pay outside TutorLink ("send me your
  number", "બહાર વાત કરીએ") counts too, in messages and in class. Each time, both people see a warning and it's
  listed in Admin → Chat safety; the 2nd time it's a stronger warning and you're told; the 3rd time the
  person's audio stops reaching the others for 10 minutes (they can ask for a review; you can restore it
  early). Removing people from the class or pausing accounts is off unless you switch it on.
  **Admin → Chat safety → Settings** has every switch and limit, your own phrases to block or allow, and
  how long records are kept. **Report** in class sends a report to Admin → Reports.
- Zoom and Google Meet links are **off** (Admin → Feature flags → "Zoom / Google Meet links"), so every
  lesson uses the TutorLink classroom where these checks run. If you turn them on, lessons with a Zoom
  or Meet link use that meeting instead, and nothing said or shown there is checked.

---

## 10. Payments with Stripe (cards, Apple Pay, Google Pay)

Families pay for lessons, and tutors for plans and lead credits, in Stripe's payment form, which opens on
top of the page: TutorLink never sees card details. Each tutor charges in their own country's currency;
a lesson's payment, refunds and the tutor's earnings stay in that currency. When the Stripe keys are set,
Stripe is used (UPI is then not offered, because Stripe doesn't take it); the Razorpay section below is
the alternative for when they are empty.

1. Create an account at <https://dashboard.stripe.com/register> for the business, and finish **Activate
   payments** (business details, bank account). You can test before that is finished.
2. **Test keys first.** With **Test mode** on, open **Developers → API keys**. Put the keys in `.env.local`
   and in the host's settings (Vercel → Settings → Environment Variables, marked *Sensitive*), never in
   chat or in the code:

   ```bash
   STRIPE_SECRET_KEY=sk_test_...
   STRIPE_PUBLISHABLE_KEY=pk_test_...
   ```

   Restart (or redeploy) the site. Card payments switch on by themselves once both are set. In test mode
   pay with the card `4242 4242 4242 4242`, any future date and any CVC; no real money moves.
3. **Webhook** (so a payment still counts if someone closes the browser right after paying): **Developers →
   Webhooks → Add endpoint**: URL `https://your-domain.com/api/pay/webhook`, events
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `refund.created`,
   `refund.updated`, and for bank disputes `charge.dispute.created`, `charge.dispute.updated`,
   `charge.dispute.closed`. Copy the endpoint's **Signing secret** (`whsec_...`) into `STRIPE_WEBHOOK_SECRET`.
4. **Going live:** switch Test mode off, copy the **live** keys (`sk_live_...`, `pk_live_...`), add the
   same webhook again in live mode (it has its own signing secret), and replace the three test values.
   To switch payments off in an emergency without removing the keys, set `PAYMENTS_DISABLED=1`.

How it works with Stripe: a lesson request **holds** the amount on the card (Stripe's manual capture) and
takes it when the tutor accepts; Stripe releases a hold that is never taken after about 7 days (if that
happens before the tutor accepts, the family is asked to pay again). Instant bookings, credits and plans are
taken at once. Cancellations, no-shows and dispute refunds go back to the card through Stripe. The rest of
this section (how bookings, refunds and payouts behave) is the same for both providers.

### Or: payments with Razorpay (UPI, cards, netbanking)

Used only when the Stripe keys are empty.

Families pay for lessons, and tutors for plans and lead credits, through Razorpay's own payment window:
TutorLink never sees card or UPI details. Each tutor charges in their own country's currency (₹ in India,
$ in the US, £ in the UK, € in the euro area…); a lesson's payment, refunds and the tutor's earnings stay
in that currency. Study Credits are kept in each family's own currency.

1. Create an account at <https://razorpay.com> (sign up, then the KYC for your business: PAN, bank
   account). You can test before KYC is finished.
2. **Test keys first.** In the Razorpay Dashboard switch to **Test mode**, then **Account & Settings →
   API Keys → Generate Test Key**. Put them in `.env.local` (never in chat or in the code):

   ```bash
   RAZORPAY_KEY_ID=rzp_test_...
   RAZORPAY_KEY_SECRET=...
   ```

   Restart the site. Card and UPI payments switch on by themselves once both are set. In test mode use
   Razorpay's test cards and the UPI id `success@razorpay`; no real money moves.
3. **Webhook** (so a payment still counts if someone closes the browser right after paying): Dashboard →
   **Webhooks → Add New Webhook**: URL `https://your-domain.com/api/pay/webhook`, a secret you make up,
   events `payment.authorized`, `payment.captured`, `payment.failed`, `refund.processed`, and every
   `payment.dispute.…` event (bank disputes). Put the same
   secret in `.env.local` as `RAZORPAY_WEBHOOK_SECRET=...`. (Webhooks need your real https domain; on your
   own computer the site still works, it just relies on the browser's confirmation.)
4. **Payments in other currencies** ($, £, € …): ask Razorpay to switch on **International payments**
   (Account & Settings → Payment methods). Until then, only tutors charging in ₹ can be paid. UPI is only
   for rupees.
5. **Going live:** after KYC, generate **Live** keys (`rzp_live_...`) and a live webhook, and replace the
   test values. To switch payments off in an emergency without removing the keys, set
   `PAYMENTS_DISABLED=1` and restart.

How it works on the site:
- **A lesson request** (the tutor approves each booking): the family pays and the money is only **held**.
  When the tutor accepts, it's taken. If the tutor declines or doesn't answer in time, the hold is released
  automatically (Razorpay returns it; nothing is charged). If the hold runs out before the tutor accepts,
  the lesson shows "Payment failed" and the family is asked to pay again.
- **Instant booking:** the payment is taken straight away.
- **Cancellations, no-shows and dispute decisions** refund through Razorpay to the card or UPI account that
  paid (Study Credits go back to Study Credits). A refund that can't be sent at once is retried by the
  scheduled job, never sent twice.
- **What tutors pay TutorLink** (plans, lead credits): in ₹ for tutors who charge in ₹, in US dollars for
  everyone else. Plans are paid a month at a time. Edit plans and credit packs in **Admin → Plans &
  credits**: prices in ₹ and $, commission, monthly credits, what's included; add new plans or packs,
  reorder, hide (tutors already on a plan keep it) or remove. Starter is always free and its commission
  is the platform fee. Changes apply to the next purchase or renewal.
- **Paying tutors** is done by hand (automatic payouts with Razorpay Route / RazorpayX need their own
  approval from Razorpay). Tutors add their UPI ID or bank account (or, outside India, written
  instructions) under **Earnings → How you get paid**. In **Admin → Payments → Payouts**, "Owed to tutors"
  shows what each tutor is owed per currency (paid lessons minus TutorLink's fee and refunds; "ready" once
  the dispute window has passed) and where to send it. Send the money from your bank or UPI app, then click
  **Record payout** with the UPI / bank reference: the tutor is emailed. If the money comes back, open the
  payout and choose **Mark as not received**; it's owed again. Recording payouts needs the
  `payments.refund` permission ("Refunds & payouts"); staff with only `payments.read` see account numbers
  masked.

## Going live

1. A server (VPS) with Node.js 20.9+, MongoDB as a replica set (step 1, or MongoDB Atlas), and an HTTPS
   proxy (nginx or Caddy) in front of `npm run start`.
2. The same settings as `.env.local` in the server's environment, with `NEXT_PUBLIC_SITE_URL` set to the
   real `https://` domain, and the providers' redirect URLs (step 7) pointing at it.
3. `npm ci && npm run build && npm run db:migrate && npm run start` (a process manager such as pm2 or
   systemd keeps it running). Open `https://your-domain.com/api/health` to check.

### Launch checklist

| | What | Why |
|---|---|---|
| ☐ | Your own domain with **https** (e.g. Caddy or certbot) | Emailed links (reset, confirm) only work with a real https address; phones need https for the camera in the classroom |
| ☐ | `NEXT_PUBLIC_SITE_URL=https://your-domain.com`, and `<that>/auth/callback` in each provider's console | Sign-in, email links and Google / Facebook / Apple return here |
| ☐ | Email from your domain (Resend or your domain's SMTP), `EMAIL_FROM` on that domain | Gmail sends at most ~500 a day and lands in spam more often |
| ☐ | The site runs with `npm run start` (the scheduler runs inside it), or `SCHEDULER=off` plus an outside cron calling `/api/cron` with `CRON_SECRET` | Lesson reminders on time |
| ☐ | Live classroom: LiveKit keys (step 9) | Video in lessons; without them lessons use the basic classroom |
| ☐ | Google / Facebook / Apple keys (step 7), if you want those buttons | Social sign-in |
| ☐ | Two-step login on every staff account (Admin → Security) | Protects the admin panel |
| ☐ | A daily backup of the database ([BACKUP.md](BACKUP.md), or Atlas backups), and of the `UPLOAD_DIR` folder when files are kept on disk | So data and files can be restored |
| ☐ | Your own LiveKit API key and secret (not `devkey` / `secret`) | Strangers can't make classroom tokens |
| ☐ | A lawyer reads Terms, Privacy and Safety for the countries you serve | The texts are a starting point, not legal advice |
| ☐ | Stripe live keys and webhook (step 10) (or Razorpay's, with international payments if tutors charge in $ / £ / €) | Until then only free lessons and trials can be booked |

Already in place: security headers on every page (no framing by other sites, HTTPS-only once seen,
no MIME sniffing, camera / microphone / screen only for this site), rate limits on sign-in, codes,
uploads and the classroom, a branded error page, and preview pictures when links are shared. Rate
limits are kept per server copy; if you run many copies at once, ask a developer to move them to a
shared store (for example Upstash Redis).

## What is not connected yet

These need an outside service and an account of your own before they can work. The site doesn't
pretend they work: the buttons say "not available yet" or the server refuses with a clear message.

- **Card payments** need your Stripe (or Razorpay) keys (step 10). Until they're set, trial lessons are free
  to book for everyone (families see "Free"; each tutor's own trial price applies once payments are on),
  paid regular lessons can't be booked, and buying Study Credits, lead credits or a paid tutor plan is
  switched off. Bookings, trials included, follow the tutor's "approve each booking" setting: a request
  until the tutor accepts it, or booked straight away with instant booking on.
- **Automatic payouts to tutors** (Razorpay Route / RazorpayX, which need Razorpay's approval). Until
  then, send payouts by UPI or bank transfer and record them in Admin → Payments → Payouts (see step 10).
- **Two-way video in the classroom** needs your LiveKit keys (step 9). Without them, lessons use the
  basic classroom (own camera, whiteboard and chat), or the tutor's Zoom / Google Meet link if you
  turned those on.
- **Text-message notifications** (Twilio).
