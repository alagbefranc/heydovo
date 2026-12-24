# Hey Dovo — Launch track (the work that is not code)

These run alongside docs/BUILD_PLAN.md. Each has an owner, a point in the build where it must start, and a clear "done". Step 23 checks every line.

## Before step 4 (the website)
| Item | Owner | Done when |
|------|-------|-----------|
| Legal drafts updated with the decisions of 2026-11-27 | You + lawyer | Terms, Privacy, Refunds and Vendor Terms (EN/FR) approved, each with a version and effective date, and handed over for `apps/website` |

Status: English first drafts written by Claude from the decision log, for the lawyer (2026-12-01, D-064); waiting for the owner's facts ([OWNER]) and the lawyer. French follows the approved English.

Wording the drafts must now cover:
- Delivery fee: the customer pays the fee quoted; the platform absorbs increases and keeps decreases. Remove "at cost".
- Paying (the Vault and Dovo Points replace the prepaid wallet, D-089): the $50, 24-hour limit on PIN-approved card holds after a PIN change, above which the whole order goes by payment link; the block after a SIM change (72 hours, then the $50, 24-hour limit and OTP + PIN for the first spend, D-060); freezing an account ("this wasn't me") and how it is lifted (by the customer, or by staff for a fraud freeze); what happens on a chargeback (the first pauses ordering pending a review; a confirmed fraudulent one closes the account; there is no balance to return, D-089) (D-059). Saving a card is optional and paying by link always works; a PIN reset needs the passkey saved at account setup (D-079) or a code emailed to a confirmed email, and with neither, support checks identity before PIN-approved card payments work again (D-076). The Dovo Points terms, the saved-card agreement and the expiry text (docs/design/pilot-terms-drafts.md) go into the customer terms.
- Orders: the secure page, which shows the summary, is where the customer says yes; a yes in chat or on a call only makes Dovo text the link. PINs and codes are never typed in chat; the pickup code staff read at the counter is the one exception (D-074).
- Tracking links show status only. Pickup codes are sent only in the chat.
- Text commands for vendors: which take a one-tap link (ready on a delivery order, pausing the store) and which stay plain text, the pickup code staff still text, the step-up hour when actions from a number work only in the vendor portal, and that actions by text and in the dashboard are the same (D-074).
- Privacy: conversations kept 12 months; security events 24 months, vendor documents 12 months after the vendor closes, financial records 7 years, legal holds (D-059); dispute evidence 24 months [CONFIRM with the lawyer] (D-060); calls not recorded by default (D-059); what is erased and what is kept on closing an account, and why; data in backups; processors and countries (Telnyx as carrier and AI processor: the model that reads each masked text and the voice AI that hears callers directly, processed outside Canada, D-077; OpenAI for search embeddings only; Stripe, Uber, Cloudflare, including files kept in Cloudflare R2, placed in eastern North America by a best-effort location hint, D-058); the AI disclosure (an AI answers; secrets are hidden before it reads a text; on a call Telnyx's voice AI hears the caller directly; docs/design/telnyx-assistant.md section 6); what Telnyx keeps (every text's record, and voice conversations until we delete them after the call, D-078); website analytics.
- Meta Muse: how linking works, that links are texted to the phone, how to unlink.
- Couriers: Uber Direct only, and what is shared with it.

## Right after step 4 (the website is live)
Provider approvals take weeks and most ask for a live website with privacy and terms pages. Start them all the day the site is up.

| Approval | Owner | Needed before |
|----------|-------|---------------|
| Telnyx RCS agent: Google brand verification and Canadian carrier launch | You | step 8 testing on real phones |
| Telnyx SMS sender registration for the Canadian number | You | step 8 |
| WhatsApp: Meta business verification, display name, the customer templates and the vendor templates (services/messaging-gateway/CLAUDE.md) | You | step 8 for customers, step 17 for vendors |
| Telnyx Voice AI (the voice assistant) and Number Lookup access in Canada | You | step 6 (lookup), step 21 (voice) |
| Stripe: account activation, Connect account type, live mode | You | step 12 |
| Uber Direct: production access, webhook signing, billing terms | You | step 10 |
| Supabase: production project in a Canadian region, plan with point-in-time recovery | You | step 3 for staging, step 23 for production |
| Meta Muse connector submission | You + Claude | after step 22 |

Done when: every application is submitted, with its date and status kept in this table.

## Telnyx (D-072 to D-078)
Telnyx carries every SMS, RCS and WhatsApp message and every call and runs the conversation's model (docs/design/telnyx-assistant.md, approved by D-078); customers' iMessages go through Blooio on a second number, behind a flag (D-162).

| Item | Owner | Needed before | Done when |
|------|-------|---------------|-----------|
| The design's 12 questions for Telnyx (section 8, Q1 to Q12): what inference keeps and where models run, spend limits, key scope and audit log, opt-out keywords, button taps, message records, voice tool signatures and per-call tokens, voice retention, detaching, the greeting period | You | send now; Q8 and Q9 gate step 21; Q1, Q2 and Q7 gate real customers | answers kept here; an answer that contradicts the design goes back to the owner (D-078) |
| Inference outside Canada: Telnyx lists inference regions in the USA, the EU, Australia and the UAE, none in Canada (D-077); whether a Canadian region exists is Q2 | You + lawyer | real customers | the region chosen and named in the privacy assessment |
| The greeting period (D-075, D-077): until step 8, a greeting-only assistant with no tools answers the staging number. It reads staging texts unmasked, before any privacy notice or assessment exists, and nothing watches it automatically; the number is not advertised, but it is in this public repository | You + Claude | step 8 | detached at step 8, then deleted with its stored conversations at Telnyx |
| The shared Telnyx account (D-073 item 4): Hey Dovo stays in it, as the owner decided. Its users can read and export every text both ways, links and one-time codes included, change our settings and text from our number; D-076 (a passkey or emailed code for a PIN reset) limits what they gain. A managed sub-account would not isolate Dovo (its parent can read the key and the message bodies); only a standalone account would | You | real customers | few users, each with 2FA, the access list kept here; the drift check live (step 8; every 5 minutes, D-121) |
| Model approval (D-073 item 3, D-077): the evaluation suite picks among Telnyx-hosted models; a model from another provider needs the owner's OK | You | step 16 (staging), step 23 (production) | the staging model, then the production model and its provider approved by the owner; none is approved yet |
| Billing controls (design section 2): Telnyx shows no cap on AI spend, so our code enforces the budgets (D-078) | You | step 8 | balance alerts on; auto-recharge off or capped |
| Production resources (design section 8) | You + Claude | step 23 | production has its own profile, number and key (docs/ENV.md rule 6) |

## Money and reporting
| Item | Owner | Start | Done when |
|------|-------|-------|-----------|
| Tax on items and on the two fees; who remits; tax on commission | Accountant | now | written answer, values in config |
| The Vault and Dovo Points (D-089): that earned-only points are not a prepaid payment product; the points terms and Quebec's rules on points expiring; the Vault's privacy wording; the agreement for charging a saved card at a trades job's end. No customer money is held, so the wallet's FINTRAC, prepaid and segregated-account questions fall away | Lawyer | before step 12 | written advice; drafts in docs/design/pilot-terms-drafts.md |
| The tax treatment of a Dovo Points discount, and how it shows on the receipt (D-089) | Accountant | before step 12 | written advice |
| The monthly Dovo Points budget amount (D-089) | You | before step 12 | the amount in admin settings |
| CRA reporting for digital platform operators (yearly report on sellers) [CONFIRM that Hey Dovo is a reporting platform operator, the thresholds and the format] | Accountant | before step 9 | written answer on what to collect from vendors and when to file |
| Refund threshold for two approvals; chargeback account policy (decided: $100, D-026; the chargeback policy, D-059, except the open details listed there: a lost chargeback that is not fraud, what ends the pause, and the others) | You | before step 12 | values in config |

If the reporting rules apply: vendor-service collects each seller's legal name, address, tax number (business number, or SIN for an individual) and date of birth for individuals at onboarding (step 9), stores the tax number encrypted and visible to the finance role only; wallet-payments-service supplies amounts paid and fees per quarter; admin-service produces the yearly file and a copy for each vendor (step 19).

## Privacy and security (checked in step 23)
| Item | Owner | Done when |
|------|-------|-----------|
| Privacy officer named; contact published | You | name on the Privacy page |
| Privacy impact assessment, including transfers outside Canada and Quebec. It names Telnyx as carrier and AI processor, the model and its region (inference and calls are processed outside Canada, D-077), Blooio as the iMessage line's provider (messages kept in the United States, D-162), and the greeting period (D-075) (docs/design/telnyx-assistant.md section 6) | You + lawyer | signed before real customers |
| Data processing terms with Telnyx (carrier and AI processor; no training on our data, in writing, design section 6), OpenAI (search embeddings), Blooio (the iMessage line, D-162), Stripe, Uber, Cloudflare, Supabase, Sentry | You | signed or accepted, listed here |
| Breach response runbook and incident register | You + Claude | written in `docs/runbooks/`, rehearsed once |
| Penetration test | You | booked before step 23, passed with no Critical or High open |
| Identity check script for support (docs/ALGORITHMS.md §18) | You + lawyer | approved |

## Operations (built in step 3, proven in step 23)
| Item | Owner | Done when |
|------|-------|-----------|
| Production accounts: Cloudflare, Supabase, Stripe live, Telnyx, Uber Direct, OpenAI, Sentry; 2FA and named owners on each; one break-glass login | You | accounts exist; access list kept here |
| GitHub: `main` branch with protection, environments staging / prod with required reviewers (D-053; staging's are `dev` for Worker deploys and `staging-infra`, D-055), deploy secrets per environment | You + Claude | protections on; no shared secrets between environments |
| Monitoring and on-call: tool, who is on call, alert routes | You | a test alert reaches the on-call person |
| Backups and restore: recovery targets agreed, restore rehearsed in staging, timed drill before launch | Claude + You | drill meets the targets |
| Secret rotation: runbook per secret, one full rotation rehearsed | Claude + You | rehearsal done in staging |
| Production Terraform: applied through CI with manual approval, no secrets in state | Claude + You | plan reviewed and applied |
| Production hostnames: `vendors.heydovo.com` and `admin.heydovo.com`, the admin one behind Zero Trust (staging keeps the `-staging` names, D-054) (D-059) | Claude + You | both live, admin reachable only through Zero Trust |
| Production's Supabase project has supautils 4.0.1 or newer (it limits creating and dropping extensions to the privileged role; staging has it since 2026-12, D-219). Only if it does not: a support ticket asking for it (D-059; docs/SECURITY.md, Database) | Claude, then you | the database tests pass there, both extension tests included |
| Supabase dashboard login: 2FA, owner-only (D-059) | You | checked for staging and production |
| Telnyx voice assistant: no call recording, transcript retention set to the minimum Telnyx allows (D-059) [Q10]; each call's conversation deleted at Telnyx once our masked copy is stored (D-078) | You + Claude | set before step 21, the minimum kept here; the deletion tested at step 21 |
