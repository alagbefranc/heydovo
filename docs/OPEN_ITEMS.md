# Open items to confirm before or during the build

The to-do list of what is left from finished build steps, for the owner and for Claude, is docs/PENDING.md.

Search the repo for `[CONFIRM]` too. Resolve these before the related build step.

- Company legal name, address, privacy officer, support contacts.
- Launch city and launch region polygon.
- Supabase Canadian region availability for the project. (Done: `heydovo-staging` runs in Canada (Central), D-053.)
- `getStaffByPhone` (vendor-service): which database actor it runs as, settled with vendor-service's RLS baseline at step 9 (D-054).
- Tax handling: GST/HST/PST/QST per province and marketplace-facilitator obligations (accountant). Include: whether the $2.50 service fee and the delivery fee are taxable and at what rate; who remits tax on items (vendor or platform); whether GST/HST applies to the commission charged to vendors.
- Wallet: replaced by the Vault and Dovo Points (D-089); no customer money is held. Open instead: the points terms, Quebec's rules on points expiring, that earned-only points are not a prepaid payment product, the Vault's privacy wording and the agreement for charging at a trades job's end (lawyer); the tax treatment of a points discount (accountant); the monthly points budget amount (owner).
- Stripe: Connect account type, Checkout minimum expiry; saving a card and charging it for one order with the customer on our page, and Apple Pay saved where supported (D-089, at step 12). The refund window for wallet closure falls away (D-089).
- Telnyx RCS: agent approval (Google brand verification + Canadian carrier launch), timeline, which Canadian carriers support business RCS on iPhone, links tappable on iPhone.
- Telnyx SMS: Canadian number type (long code vs toll-free) and sender registration requirements. (Staging: a Toronto local number, `+14375633122`, D-072.)
- Telnyx (D-072 to D-078): the design docs/design/telnyx-assistant.md is approved with its eight new rules (D-078). Open: Telnyx's answers to its 12 questions (section 8), the [CONFIRM Cloudflare] on AI Gateway in front of Telnyx's inference, and aligning the docs before steps 8, 16, 21 and 22.
- Telnyx WhatsApp: Meta business portfolio + business verification (raises the 250 limit), display name and business profile, Embedded Signup on our Telnyx number (voice verification), EN/FR UTILITY template approvals (list in messaging-gateway), current Meta/Telnyx per-message prices.
- Telnyx Voice AI: assistant tool webhooks, signature header names, number lookup for SIM-swap risk.
- Uber Direct approval and production access (our only courier at launch); its webhook signing key (the method, HMAC-SHA256 of the raw body in `x-uber-signature`, is built, D-127).
- Maps/geocoding provider: geocoding is Mapbox, permanent mode (D-103, built at step 7). Still open: its pricing at the pilot's volume and the token's scope (owner), the privacy terms naming Mapbox (lawyer). Travel times for quotes use Mapbox too, decided at step 11 (D-104 item 6).
- Models: the conversation's model is a Telnyx-hosted one, chosen by our evaluations among those Telnyx runs itself, with a fallback; the owner approves it before production (D-073 item 3, D-077, D-078). OpenAI stays for search embeddings (dimensions) through AI Gateway. Budgets: $50 a month for staging, enforced in our code for the conversation (D-078 rule 2); whether AI Gateway can sit in front of Telnyx's inference is [CONFIRM] (docs/design/telnyx-assistant.md). Still open: the models, and production's budget.
- Cloudflare Email Service sending limits; Cloudflare remote MCP packages.
- argon2id parameters within Workers CPU/memory limits (benchmark).
- Trade insurance minimum and required licences per province.
- Payout day and dispute buffer.
- Figma link for the design tokens.
- Supabase: asymmetric JWT signing keys enabled, access-token lifetime, leaked-password protection on our plan, custom claims via `app_metadata`.
- Hyperdrive: confirm transaction-local `set_config` works as expected with its connection pooling (test).
- Cloudflare Zero Trust identity provider for staff; OpenAI key stored in Worker secret vs AI Gateway provider keys. (Partly done: Google is the login method for the admin portal's Zero Trust Access, added by the owner in the Zero Trust dashboard, D-060. The conversation needs no OpenAI key: its model is reached through messaging-gateway's relay with the Telnyx key, D-077, D-078. Still open: where the OpenAI key for search embeddings (catalogue-quotes-service) is stored.)
- PIN-reset cooldown amount (default $50) and support identity-check procedure.
- Policy numbers in brackets in the legal drafts (refund windows, notice periods).
- Delivery fee wording: the customer pays the fee quoted, and the platform absorbs increases and keeps decreases (legal check); how long an Uber Direct quote stays valid (step 10: delivery-service uses each quote's own `expires` from Uber, never a constant; Uber's docs say 15 minutes and the test app's quotes expire within 16 minutes of issue, checked 2026-12-04, docs/PENDING.md "Delivery (step 10)").
- Uber Direct billing cycle for reconciling delivery payables.
- Existing landing page: where it lives. (Done: the page live at heydovo.com, imported at step 4, D-064, D-065.)
- Website: what each provider needs to see on it for approval (RCS brand verification, WhatsApp business verification, Stripe, SMS sender registration); security.txt contact address; analytics consent under Law 25.
- French shortcut words RAMASSAGE (PICKUP), PLUS (MORE) and REPRENDRE (START) reviewed by a native speaker. (Done: they are silent synonyms only, never shown to customers, so they need no native-speaker check; the check matters for templates, D-059.)
- Telnyx keywords: support for custom opt-in/opt-out words, and whether Telnyx or the carriers treat CANCEL, END or QUIT as opt-out words by default. (Partly done: CANCEL is not a shortcut; a message that is only CANCEL, END or QUIT is handled as an opt-out where Telnyx or the carriers do, and Dovo then confirms what happened; "cancel my order" goes to the agent, D-059. A lone CANCEL, END or QUIT while an over-cap choice is open is the opt-out and also cancels that order (full refund, the vendor paid for prepared items), with one confirmation that says both, D-060. Still to check with Telnyx: custom words, and which of these words Telnyx and the carriers treat as opt-outs. Still open for the owner: where a lone CANCEL is not treated as an opt-out (WhatsApp, RCS, or SMS where Telnyx and the carriers do not), read so far as an ordinary reply: the obvious word "cancel" for the over-cap choice, matched in code, and anywhere else a message for the agent like "cancel my order" [CONFIRM], docs/ALGORITHMS.md §4, §19.)
- Hostnames for vendor-portal and admin-portal (each on its own hostname, not a path on heydovo.com). (Done: `vendors.heydovo.com` and `admin.heydovo.com` in production, the admin one behind Zero Trust; staging keeps `vendors-staging.heydovo.com` and `admin-staging.heydovo.com`, D-054, D-059.)
- Telnyx webhook time limit (the secret-masking check must finish before the ack).
- SIM-change lookup: Telnyx Number Lookup availability in Canada, and the block length after a reported change (default 72 hours). (Partly done: 72 hours, ending by itself if there are no other risk signals, D-059; when it ends, the PIN-reset cooldown follows, D-060. Still open: availability in Canada; which signals count as other risk signals [CONFIRM], see "Blocks" below.)
- RCS: whether the sender of an inbound RCS message is verified (it decided whether RCS commands need a reply code; reply codes were replaced by one-tap links, D-074). (Done: treated like SMS (spoofable) unless Telnyx confirms senders are verified, D-059.)
- Delivery: the absorb cap per order (default $5.00), what happens when nobody decides on an over-cap order (default: book after 10 minutes), and whether to book the courier at acceptance instead of at ready (docs/ALGORITHMS.md §19). (Partly done: no reply follows D-022 as changed by D-037: book and absorb up to $15 in total, above that cancel with a full refund and pay the vendor; at launch the courier is booked at `order.ready`, and booking at vendor acceptance (D-059) is a post-launch change that needs first the same protection on an accept (D-060 asked for a reply code on an SMS accept; codes are now links, D-074) and a way for the over-cap choices to work at acceptance, D-060. Still open: the absorb cap amount; after launch, Uber Direct's scheduled pickup [CONFIRM], docs/ALGORITHMS.md §11.)
- Blocks: the support identity check; whether a SIM-change block ends by itself after 72 hours; whether lifting a freeze needs two staff; review deadlines (docs/ALGORITHMS.md §18). (Partly done: a SIM-change block ends by itself after 72 hours if there are no other risk signals, the PIN-reset cooldown then follows (D-060), and the first spend afterwards needs OTP + PIN; the customer lifts their own freeze (secure link + OTP + PIN) with no staff; a fraud freeze set by staff needs one staff member and a reason, two if the account has open fraud or chargeback flags, D-059. The identity check uses the card that paid the customer's most recent completed order, and a customer with none gets name and address with the 72-hour block (D-081 C1, D-091 item 1) and other risk signals are security kinds only (D-081 C17). Still open: review deadlines; how many staff lift a customer's own "That wasn't me" freeze, or a freeze after a chargeback (read so far: two, the rule before D-059, while a fraud freeze set by staff needs one; D-081 C17 leaves it as written) [CONFIRM].)
- Refunds: the amount from which a refund needs two approvals; chargeback account policy (docs/ALGORITHMS.md §20, §21). (Partly done: $100, with a $500 per-staff daily cap and no staff for policy refunds, D-026; the first chargeback pauses ordering pending a support review, and a confirmed fraudulent chargeback closes the account, D-059; there is no balance to return, and the freeze when the balance is lower than the dispute and `closeWallet`'s staff approval fall away (D-089). At that closing the saved cards are removed from Stripe at once and unspent Dovo Points are cancelled (D-091 item 4). Still open: what ends the pause and the policy for a lost chargeback that is not fraud; the other chargeback questions in D-059's "Open", docs/ALGORITHMS.md §21.)
- Vendors: default alert recipients (owner and managers); whether one person may be staff at two vendors; which roles may pause a store; French vendor words; whether substitutions should also work by text (docs/ALGORITHMS.md §17). (Partly done: alerts go to the owner and managers by default; one person may be staff at two vendors, and vendor-mode actions then need an order ref when it is unclear which store; the owner and managers may pause a store; substitutions work by text through vendor mode, D-059. Still open: the French vendor words other than REPRENDRE; for staff at two vendors, an action with no order (PAUSE, RESUME, an item out of stock) cannot carry an order ref, read so far: Dovo asks which store [CONFIRM].)
- Retention: security events 24 months, vendor documents 12 months after closing, financial records 7 years, legal holds (docs/ALGORITHMS.md §22). (Partly done: these defaults are approved, and legal holds override them, D-059; dispute evidence is kept 24 months, and its R2 backup copies expire then, D-060. Still open: the lawyer's check of the 24 months [CONFIRM with the lawyer].)
- Voice: Telnyx-side recording and transcript retention controls. Photos: no OCR at launch (docs/ALGORITHMS.md §23). (Done: no call recording by default, Telnyx transcript retention set to the minimum; no OCR at launch, the vision model is told never to read numbers out of a photo and never to repeat long numbers from images, and its replies still go through the output filter, D-059.)
- Operations: monitoring tool and on-call, recovery targets, Supabase plan with point-in-time recovery, production accounts (docs/LAUNCH.md). (Point-in-time recovery approved, D-059.)
- CRA reporting for digital platform operators: whether it applies, and what to collect from vendors (docs/LAUNCH.md).
- Terraform: whether the Cloudflare and Supabase providers support write-only secret arguments (docs/SECURITY.md).

## WhatsApp templates to submit to Meta
Outside WhatsApp's 24-hour window a message must be a Meta-approved UTILITY template, in English and French. Approval takes 24 to 48 hours per template and a rejected name cannot be reused for 30 days, so submit these as soon as the WhatsApp Business Account exists (docs/LAUNCH.md), well before step 8. The text of each is in `packages/contracts/src/templates`; the French still needs a native speaker's check before it is submitted.

Text written (32 keys, 31 Meta templates):

| Template key | Meta template name | Note |
|--------------|--------------------|------|
| `order.confirmed` | `order_confirmed` |  |
| `order.accepted` | `order_accepted` | new name |
| `order.ready_pickup` | `order_ready_pickup` |  |
| `delivery.picked_up` | `order_out_for_delivery` |  |
| `delivery.arriving` | `delivery_arriving` | new name |
| `order.delivered` | `order_delivered` |  |
| `delivery.short_delay` | `delivery_short_delay` | new name |
| `delivery.no_courier` | `delivery_no_courier` | new name (D-241) |
| `order.cancelled` | `order_cancelled_refund` |  |
| `refund.issued` | `refund_issued` |  |
| `booking.confirmed` | `booking_confirmed` | new name (D-149) |
| `booking.on_the_way` | `booking_on_the_way` |  |
| `booking.final_quote` | `final_quote_ready` |  |
| `wallet.low_balance` (goes at step 12, D-089) | `wallet_low_balance` |  |
| `pin.locked` | `pin_locked` |  |
| `security.was_this_you` | `security_was_this_you` | new name; replaces `pin.reset_alert` (`pin_changed`), with "Yes, it was me" / "That wasn't me" buttons |
| `security.frozen` | `account_frozen` | was `account.frozen` |
| `security.unfrozen` | `account_unfrozen` | new name; was `account.unfrozen` |
| `muse.linked` | `muse_linked` |  |
| `muse.link_sent` | `muse_link_sent` | new name |
| `vendor.new_order` | `vendor_new_order` |  |
| `vendor.new_booking` | `vendor_new_booking` |  |
| `vendor.order_reminder` | `vendor_order_reminder` |  |
| `vendor.accepted_ready_prompt` | `vendor_order_accepted` |  |
| `vendor.order_cancelled` | `vendor_order_cancelled` |  |
| `vendor.paused` | `vendor_store_paused` |  |
| `vendor.resumed` | `vendor_store_resumed` | new name |
| `vendor.stepup_code_required` | `vendor_security_alert` | was `vendor.step_up`; shares one template with the next row; never contains the code |
| `vendor.sms_locked` | `vendor_security_alert` |  |
| `vendor.payout_sent` | `vendor_payout_sent` |  |
| `vendor.document_expiring` | `vendor_document_expiring` |  |

"New name" means the name is not yet in the list in services/messaging-gateway/CLAUDE.md.

Text not written yet, but Meta approval will be needed (written at the step shown, `packages/contracts/src/templates/todo.ts`): `booking.reminder` (`booking_reminder`, step 17) and `review.request` (`review_request`, step 15), which the messaging-gateway list already names; and `booking.started`, `booking.done`, `order.vendor_declined`, `order.substitution_offer`, `order.unclaimed_reminder`, `delivery.failed` (step 13), `dispute.update` (step 15), `vendor.payout_failed`, `vendor.payout_account_changed`, `vendor.phone_frozen`, `vendor.staff_alert`, `vendor.approved` (step 17), `vendor.block_lifted` (step 19), and `delivery.over_cap_offer` (`delivery_over_cap_offer`, step 13, D-022). To keep the 24 to 48 hours off the critical path, write and submit each of these one step ahead of the step that sends it. `muse.unlinked` is written (D-217) and now needs Meta's approval.

A one-time code is not a UTILITY message: if codes are ever sent by WhatsApp they need an AUTHENTICATION template. `marketing.footer_stop` is not a template of its own: it is the last line of MARKETING templates (CASL), which need marketing consent.

## Database (step 3b security pass, 2026-11-30; owner decisions)
Found on Supabase's Postgres 17.12 image (the version staging runs); to confirm on staging when the migrations are applied there.
- **Any database role can create and drop extensions (closed on staging).** Found 2026-12-23: heydovo-staging now has supautils 4.0.1, which refuses both to a service's role, and the two tests there must pass from now on (D-219). The pinned test image still has 4.0.0, so in CI they stay known gaps until the image is raised. On any other database of ours, production or a restored copy, a run of the tests fails while the gap is there. Before 4.0.1: Supabase's supautils runs `CREATE` and `DROP EXTENSION` for the extensions on its list (PostGIS, pgvector, pg_trgm, dblink, http, pg_net and more) as its superuser, for whoever asks. A service's runtime role could drop PostGIS or pgvector with `CASCADE`, removing other services' columns, or add `http`/`pg_net` for outbound requests from the database. Nothing inside the database can stop it (an event trigger is skipped). Pinned by two tests in infra/db/tests (TODO only before 4.0.1). Options: ask Supabase whether the list can be limited to the privileged role; meanwhile every service sends single parameterised statements only (no multi-statement text), a scheduled check alerts if the extension list or the `public` schema changes, and point-in-time recovery covers a dropped column. (Done: these mitigations are approved, D-059. The support ticket D-059 also names is needed only if production comes with an older version, D-219; docs/LAUNCH.md.)
- **A runtime role can change its own password and role settings** (plain Postgres: any role may). With one injected statement an attacker could set a password they know, or a setting that breaks the service. Proposed: Supabase network restrictions so the database accepts connections only from Cloudflare (Hyperdrive) and CI, and the role-password job rotates the password and resets the settings each run; a test checks the settings are empty today. (Done: approved, D-059; the network restrictions are applied with the step 3 role-password job, which also connects from CI.)
- **Supabase's platform roles read every schema** (`postgres`, `supabase_read_only_user`, `supabase_etl_admin`), outbox rows with pickup codes included. Proposed: record it in docs/THREAT_MODEL.md as accepted (they are Supabase's and the owner's own access), with the dashboard login under 2FA. (Done: accepted and recorded in docs/THREAT_MODEL.md; the dashboard login uses 2FA and is owner-only, D-059.)

## Backups for R2 documents and evidence (step 3, D-057)
- infra/CLAUDE.md and BUILD_PLAN step 3 ask for "R2 versioning" for vendor documents and dispute evidence; R2 has no object versioning. Its bucket locks stop deletes and overwrites, but would also stop the deletions that account erasure and retention need (docs/ALGORITHMS.md §22). Options: (a) a nightly copy of `docs` and `evidence` into a backup bucket with a lifecycle that expires copies after the retention period, with erasure deleting from both; (b) bucket locks only on evidence of open disputes (a prefix), released when the dispute closes; (c) no R2 backup, relying on the services to re-request a lost document. Proposed: (a). To decide before the backups part of step 3. (Done: option (a), D-059; the backup copies of dispute evidence expire at 24 months, D-060, which the lawyer still checks (see "Retention" above, docs/ALGORITHMS.md §22).)

## Email for heydovo.com (step 3, D-060)
- Where `support@`, `privacy@` and `vendors@` go. (Done: the owner's inbox, like `ops@`, D-062.)
- The five forwards (`ops@`, `support@`, `privacy@`, `vendors@`, `admin@`) live in the Email Routing dashboard, not Terraform: Cloudflare's account-owned API tokens cannot manage Email Routing. When they can, turn `manage_email_rules` on in infra and import the dashboard rules first, so nothing is created twice.
- The DMARC policy. It is `p=none` (monitoring only) today. A stricter policy (`quarantine`, then `reject`) stops others sending as heydovo.com, but it also refuses mail the owner sends "as" a heydovo.com address from another mailbox. (Recommended: `reject` once notification-service's Email Service sending is set up, step 17, and every sender is aligned.)

## Monitoring (step 3, D-061)
- Health of internal services: ops-monitor checks public `/health` routes only. Services without a public route (most of them) need a health entrypoint ops-monitor can reach through service bindings, added to the binding allow-list, as each service is built (the guarded ones too: wallet, auth-security, messaging-gateway).

## Security design items raised in review
Decided or designed on 2026-11-27 and written into the docs: the spending hold after a PIN reset; PIN approvals that the wallet redeems itself; reply codes by SMS only for commands that cost money or stop the store (later replaced by one-tap links, D-074); no pickup code on the tracking page; staff approval proof on refunds; an allowed-caller table for auth-security; masking for captions, voice and Meta Muse arguments; Meta Muse linking with OTP and PIN, with links texted to the phone; no secrets in Terraform state; a reply filter that lets real addresses through.

Accepted by choice, to keep the conversation low-friction:
- On SMS the sender's phone number is the identity for chat, and it can be faked. The commands that cost money or stop a store (ready on a delivery order, pause, a cancellation that costs money) take a one-tap link our code texts, never a typed word (reply codes were replaced by links, D-074). Plain accept and decline, RESUME, address changes, disputes and reviews do not; they rely on the confirmation message, the dashboard and the step-up rule (steps 8, 16).

## Staff records on staging (step 6, D-084)
- The workflow's 6a gate ("Confirm email" and "Secure email change" on, no other sign-in providers) is a required tick box the person starting the run sets; it is not verified. Reading Supabase's auth settings through the Management API with the existing `SUPABASE_ACCESS_TOKEN` would verify it, but that is a new outbound call. [CONFIRM] (infra/CLAUDE.md, D-084 reading 4)
- When a mapped sign-in's email differs from its stored `staff_roles.email`, the workflow stops and never changes the stored email. Whether it should update it instead. [CONFIRM] (infra/CLAUDE.md, D-084 reading 4)
