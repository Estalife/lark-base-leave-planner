# lark-base-leave-planner

A company leave planner that uses Lark Base as its database. Staff open it inside the Lark client and are signed in automatically, with no separate login. From there they can check their leave balance, apply for or cancel leave on a team calendar, and approve their team's requests.

## Features

- **Leave balance**
  - Shows, for each leave type:
    - **Applicable balance:** what's left to apply for.
    - **Utilized leave** for the current year.
    - **Planned leave,** broken down by status.
    - **Outstanding allocation.**
  - Expanding the applicable balance shows each allocation month, how much it gave, and how much is left. Leave carried over from last year appears as one "Carried forward from {year}" row.
- **Apply leave**
  - A month calendar shows your leave, your team's approved leave and public holidays.
  - Type of leave lists the leave types you have an entitlement row for, and the panel shows the balance of the type you choose.
  - You pick the days on the calendar, each as a full day, morning (AM) or afternoon (PM). Days don't need to be back to back, so a long weekend around a public holiday is one request.
  - The request is checked as you pick days. If there isn't enough leave, the reason appears next to the total and Submit is disabled.
  - For future dates, you see your projected balance on that date.
  - You can attach one file of up to 3 MB. Leave types set to **Requires Attachment** need one before you can submit.
  - Clicking your own leave on the calendar shows its details. A pending request can be withdrawn straight away; approved leave needs a cancellation request, which your approver decides. Both need a reason.
- **Leave approvals**
  - Only approvers see this tab.
  - It lists the requests and cancellation requests waiting for you, with their remarks and attachments, next to a calendar of your team's approved leave.
  - Approvers can approve or reject a request (rejecting needs a reason), and approve or reject a cancellation request. Rejecting a cancellation puts the leave back to Approved.
  - The first approver to decide a request decides it. Nobody can decide their own leave, even if they're listed as their own approver.
- **English and Simplified Chinese**
  - The app follows the language set in Lark: Chinese when Lark is in Chinese, English otherwise.
  - Statuses are shown in Chinese but stored in the Base in English. Remarks the app writes to the Base, such as "Approved by …", stay in English.

## How leave is calculated

All figures come from Base records; no balance is stored.

- **Allocations come from the Leave entitlements table.** Each row is one leave type, for one person, for one work year.
  - **Accrual Denominator** sets how the yearly entitlement is spread:
    - `12`: monthly, on the 1st;
    - `6`: half-yearly;
    - `3`: quarterly;
    - `1`: all at the start of the year.
  - A part year is pro-rated using the row's start date. The first, pro-rated allocation also takes any rounding difference, so the allocations add up to the row's Pro-rated Entitlement and every later one is a full installment.
- **Expires on** sets how long each allocation stays in effect:
  - **Validity (months):** that many months from the date it's allocated, as set in the row's Validity (months).
  - **End Date:** until the row's End Date, inclusive.
  - There's no default. A row with Expires on blank, or Validity (months) with no months filled in, gives no leave until it's fixed.
- **Leave uses the allocation that expires first** among those in effect on each leave day. When a carried-forward allocation and the year's own allocation expire on the same day, the carried one is used first.
- **Approved and pending leave both hold their allocations.** A new request can only use what's left. To free up allocations held by future leave, cancel that leave first.
- **People can only apply for leave types they have an entitlement row for.** To offer a type such as unpaid leave, give the person a row for it.
- **Carry Forward Cap** (number) takes priority over Expires on. The row's leave stays in effect until its End Date (Validity (months) doesn't apply), and whatever is left, up to the cap, carries into the next year until 31 Dec of that year. Carried-forward days are used before the new year's own leave and can't carry again. 0 means nothing carries over; blank means no carry-forward, and Expires on applies.
  - The carried amount is worked out from the requests, not stored. Leave taken or booked late in the year lowers it.
  - Leave booked next year on carried days holds back this year's leave: you can't spend the same days twice.
  - Set Expires on to End Date on rows with a cap anyway, so the row doesn't say two different things.
- **The app doesn't correct setup mistakes.** A row with missing or contradictory settings gives no leave, or follows the priority above; fix the row in the Base.
- **Requires Attachment** set to Y means a request of that type must include a file. The row whose Start Date to End Date covers the leave's start date decides.

## Lark Base setup

The app uses five tables in one Base. Field names must match the ones below; capitalisation and spacing don't matter. To use different names, change them in [leave-config.json](leave-config.json).

| Table | Fields |
|---|---|
| Leave requests | Applicant, Leave type, Leave Periods (two-way link to Leave periods), Status, Application remarks, Approved at, Application approval/rejection remarks, Cancellation remarks, Cancellation approval/rejection remarks, Application attachment, Actioned By (person) |
| Leave periods | Leave Request (the other side of the link), Leave Period Start, Leave Period End, Start AM/PM, End AM/PM, and three lookups through the link: Applicant, Status, Leave Type |
| Employees | Lark user, Approvers (one or more people), Joined Date |
| Leave entitlements | Employee, Leave type, Work Year, Annual Entitlement, Start Date, End Date, Pro-rated Entitlement, Accrual Denominator, Validity (months), Expires on, Requires Attachment, Carry Forward Cap |
| Public Holidays | PH_ID (shown on the calendar), Title, Start date, End date |

**Options on Leave entitlements:** Expires on is a single choice of `Validity (months)` or `End Date`. Requires Attachment is a single choice of `Y` or `N`. These option names are set in `entitlementOptions` in [leave-config.json](leave-config.json).

**Optional on Leave entitlements:** a text field **Chinese name** gives the leave type's name in Chinese, shown when the app is in Chinese. Without it, leave types keep their Base name.

**Leave periods:** one row per run of back-to-back leave days of a request. A request on 25 March and 29 March has two rows. Start AM/PM is `PM` when the first day is afternoon only, End AM/PM is `AM` when the last day is morning only; otherwise `AM` and `PM`. A request's dates come only from its period rows. The app finds leave by searching this table by Applicant and dates, so the three lookups are required.

Leave Period Start and End are date fields with a time, so a Base automation can create calendar events. A full day is written as 00:00 to 23:59 (which Lark treats as all day), a morning as 00:00 to 12:00 and an afternoon as 12:00 to 23:59. The times are set in `periodTimes` in [leave-config.json](leave-config.json). Set the fields' date format to include the time to see them in the Base.

**Nothing is deleted:** cancelled, withdrawn and rejected leave keeps its period rows as history. A period no longer needed after a resubmission is unlinked from its request, not deleted.

**Status options** on Leave requests, all required: Pending approval, Approved, Rejected, Cancelled, Pending cancellation, Withdrawn (a pending request the employee pulled back). If one is missing, the app stops with an error naming it. Optional: Returned (lets approvers return a request for changes).

How a request moves between statuses:

| From | Action | Who | To |
|---|---|---|---|
| (new) | Submit | Applicant | Pending approval |
| Pending approval | Withdraw | Applicant | Withdrawn |
| Pending approval | Approve | Approver | Approved (sets Approved at) |
| Pending approval | Reject | Approver | Rejected |
| Pending approval | Return (only with a Returned option) | Approver | Returned |
| Approved | Request cancellation | Applicant | Pending cancellation |
| Pending cancellation | Approve cancellation | Approver | Cancelled |
| Pending cancellation | Reject cancellation | Approver | Approved (Approved at unchanged) |

Approved and Pending cancellation leave uses up entitlement; Pending approval holds it. The others don't count.

**Automations:** to act once per approval (a notification or calendar invite), trigger on **Approved at** changing rather than on Status becoming Approved. A rejected cancellation sets Status back to Approved but leaves Approved at as it was, so it doesn't fire again.

**Teams:** a person's team is their approvers plus everyone who shares one of those approvers.

## Lark app setup

1. In the [Lark Developer Console](https://open.larksuite.com/app), create a custom app and add the Web App feature.
2. Under **Permissions & Scopes**, enable these, then publish a version:
   - For **user** identity (reading only): `base:record:retrieve`, `base:record:read`, `base:field:read`, `bitable:app:readonly` (also used to open attachments).
   - For **app** identity (writing): `base:record:create`, `base:record:update`, `bitable:app` (also used to upload attachments).
3. Under **Security Settings**, add the app's address to both **Redirect URLs** and **H5 Trusted Domains**. Set the same address as the Web App's homepage.
4. Add the app to the Base as a collaborator that can edit. With advanced permissions, give it a role that can read, add and edit **Leave requests** and **Leave periods**.

**Who can change what.** People read the Base as themselves, but every change (submitting, withdrawing, cancelling, approving, rejecting) is written by the app, after the server checks who is acting and that the action is allowed. Give employees and approvers read-only roles on Leave requests and Leave periods, so nobody can change their own leave in the Base directly. Every change to a request records the person behind it in **Actioned By**; the Base's own Modified by and record history show the app.

The app reads the Base as the signed-in user, so each person needs read access to the Base. Its queries only ask for rows related to that person:

- **Employees:** their own row and their team's.
- **Leave entitlements:** their own rows.
- **Leave requests:**
  - their own requests;
  - their team's approved leave;
  - for approvers, the requests waiting for them.

To limit what people can open in the Base itself, use the Base's advanced permissions.

## Configuration

Copy [.env.example](.env.example) to `.env` and fill it in. `.env` is git-ignored; never commit it.

| Variable | What it is |
|---|---|
| `LARK_APP_ID`, `LARK_APP_SECRET` | From the app's **Credentials & Basic Info** page |
| `LARK_HOST` | Optional. Defaults to `https://open.larksuite.com`; use `https://open.feishu.cn` for Feishu tenants |
| `SESSION_SECRET` | At least 32 random characters, used to encrypt the sign-in cookie. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`. Changing it signs everyone out. |
| `LARK_BASE_APP_TOKEN` | The Base ID, from its address: `…/base/<APP_TOKEN>?table=<TABLE_ID>` |
| `LARK_BASE_TABLE_ID` | Leave requests table |
| `LARK_BASE_LEAVE_PERIODS_TABLE_ID` | Leave periods table |
| `LARK_BASE_EMPLOYEES_TABLE_ID` | Employees table |
| `LARK_BASE_ENTITLEMENTS_TABLE_ID` | Leave entitlements table |
| `LARK_BASE_PUBLIC_HOLIDAYS_TABLE_ID` | Public Holidays table |
| `PORT` | Local runs only; defaults to 3000 |

The time zone (default `Asia/Singapore`) and the field and status names are set in [leave-config.json](leave-config.json).

## Running locally

Requires Node.js 22 or later.

```sh
npm install
npm start                                  # reads .env
node --env-file=.env.development server.js # or another env file, e.g. a dev or staging Base
npm test                                   # unit tests; nothing is sent to Lark
```

This serves the app on `PORT` (default 3000). Login-free sign-in only works when the page is opened inside the Lark client, from an address registered in the Lark app's security settings.

## Deploying to Vercel

1. Import this repository into Vercel. No build settings are needed; [vercel.json](vercel.json) does three things:
   - serves `public/` as static pages;
   - sends `/api/…` to [api/index.js](api/index.js);
   - runs functions in Singapore (`sin1`).
2. Add the environment variables above, except `PORT`, in the Vercel project settings.
3. After the first deploy, add the Vercel address to the Lark app's redirect URL, H5 trusted domains and Web App homepage.

Vercel limits requests to 4.5 MB, which is why attachments are capped at 3 MB.

## Project structure

| Path | Contents |
|---|---|
| [server.js](server.js) | Request handler: sign-in, Lark Base queries, balance and approval logic, and the API |
| [entitlements.js](entitlements.js) | Allocation schedule, expiry, balances, projections and request checks |
| [leave.js](leave.js), [base-parse.js](base-parse.js) | Date helpers and Base value parsing |
| [leave-config.json](leave-config.json) | Field names, status and option names, which statuses are optional, time zone and calendar times |
| [public/](public/) | Pages: sign-in (`index.html`), Leave balance, Apply leave, Leave approvals, and the shared calendar |
| [public/i18n.js](public/i18n.js) | All text the app shows, in English and Chinese, used by the pages and the server |
| [api/index.js](api/index.js), [vercel.json](vercel.json) | Vercel entry point and routing |
| [test/](test/) | Unit tests: leave calculation and carry-forward, the approval flow and its permission checks, Base writes, parsing and translations |

## Security notes

- **Lark tokens stay out of page scripts.** The user's Lark token is kept only in an encrypted, HttpOnly session cookie. The app's own token, used for writes, never leaves the server.
- **Sign-in asks for read scopes only,** so the app can't write anything on a person's behalf.
- **The browser gets only what the pages display.** It never receives raw Base records.
- **Attachments are downloaded through the app,** which first checks that the user may see the request.
- **Logs mask sensitive values:**
  - Lark user, Base and table IDs show only their last 4 characters.
  - The app secret never appears.
