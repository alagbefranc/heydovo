# Hey Dovo — Authentication, sessions and access

Who can sign in, how, how long a session lasts, how resets work, and who can do what.
Implemented in auth-security-service (customers, links, checks), Supabase Auth (vendor and staff logins), api-gateway (enforcement), and every service (ownership re-checks).

## 1. Who signs in, and how
| Actor | Proves identity with | Session |
|-------|----------------------|---------|
| Customer | Owning their phone number (OTP once at sign-up) + a 4–6 digit PIN for every wallet payment (the wallet is optional: paying by link always works, D-076) | **No passwords and no web login.** In chat, identity = verified phone number (E.164) or a linked WhatsApp BSUID. On a call, identity = the caller's number from Telnyx's signed start webhook, and only with full STIR/SHAKEN attestation; other callers get general answers only (D-078). On the web, only single-use secure links. |
| Vendor staff | Supabase Auth: email + password + **mandatory TOTP 2FA** | Supabase JWT, AAL2 required for everything, applying included (TOTP is enrolled before the application) |
| Platform staff | Cloudflare Zero Trust Access **and** Supabase Auth with mandatory 2FA | Access JWT + Supabase JWT at AAL2 |
| Meta Muse user | OAuth 2.1 with PKCE; our login page uses phone OTP | Scoped, revocable access token |
| Our services | Cloudflare service bindings (no public network path) | Per-entrypoint allow-list (section 6) |
| Providers (Telnyx, Stripe, Uber) | Webhook signatures + timestamps; the Telnyx voice assistant's tool calls also carry a per-call token and are accepted only during that signed call (D-078) | None |

## 2. Customers
**Sign-up** (first message): onboarding in docs/ALGORITHMS.md §10. The setup link verifies the phone by OTP, records terms + privacy consent, records the CASL choice, and sets the PIN. Until then the account can't order or pay. The wallet is optional (D-076); whether a PIN is then set only by people who choose a wallet is open [CONFIRM, D-076], and until it is answered the setup link sets the PIN as above. When the wallet is set up, right after the PIN is chosen, the phone may save a passkey (Face ID or fingerprint, one tap on our secure page; WebAuthn, its public key kept by auth-security-service), and the optional email setup asks for counts as a reset factor once the person confirms it from that mailbox (D-076). Both are optional.

**PINs and codes are never typed in chat (D-074).** The PIN is entered only on a secure page. One-time codes stay texted to the phone and are typed only on our page or the dashboard, never to Dovo (D-075). The pickup code is the one code still typed in chat (staff text "picked K7P2QX"). Reply codes and typed alert codes were replaced by links (D-074).

**Recognising a returning customer**: every inbound message is matched by the verified phone number (or linked BSUID). There is no login step in chat.

**Step-up (proof needed again)**
| Action | Required |
|--------|----------|
| Spend from wallet (order, hold, tip) | PIN on a secure page that shows order-booking's summary, every time; that page is the explicit YES on every channel (D-074). A "yes" in chat or on a call only makes our code text the link |
| Pay by link | Our summary page (order-booking's summary, the explicit YES, D-074), then Stripe Checkout (card 3-D Secure as Stripe decides; Apple Pay where Stripe offers it [CONFIRM Stripe settings], D-076). Always available: the wallet is optional, and a locked wallet (a reset block, waiting for support, the PIN-reset cooldown, a SIM-change block) never stops paying by link; while Frozen, new orders by payment link still work, though the freeze voids links already open; the chargeback pause is the exception, since it blocks ordering itself (D-076) |
| Cancel an order when the refund is less than paid, or answer the courier over-cap choice | A link our code sends, confirmed on our page (D-074). A free cancellation (a full refund, nobody loses money) works from chat without a page (D-075). A lone CANCEL, END or QUIT while the over-cap choice is open is the opt-out where carriers treat it so and also cancels that order with a full refund (D-060 item 3) |
| Change PIN | A PIN reset (below). Open (D-076): a voluntary change, where entering the current PIN would replace the second factor so it never needs support (proposed) [CONFIRM] |
| Add or change email or passkey | Secure link + OTP today. Open (D-076): both are texts that pass through Telnyx, so an account user or a SIM-swap thief could add their own factor first; proposed: needs the existing factor, and with none yet, the new one counts for a reset only after 72 hours, with an alert to the phone (and the old email, if any), and support can cancel it [CONFIRM] |
| Close account, privacy request | Secure link + OTP |
| Report "That wasn't me" | The alert's secure link (`not_me`), or a button whose reply reaches our code; it can only freeze. No code; asked in words, Dovo resends the link (`report_not_me`, D-074, D-078 rule 7) |
| Unfreeze the account after your own "That wasn't me" | Secure link (`unfreeze`) + OTP + PIN, with no staff (D-059); refused while a PIN-reset cooldown or a SIM-change block is active, and then only staff can lift it. Whether it also needs the passkey or emailed code is open (D-076; proposed: yes) [CONFIRM], and so is how a customer without a PIN unfreezes (D-076). A fraud freeze set by staff is lifted by one staff member with a reason, or two if the account has open fraud or chargeback flags (D-059). A freeze after a chargeback: only staff [CONFIRM] (docs/ALGORITHMS.md §18, §21) |
| Change address or language | Chat is enough; the next order summary shows the new address |
| First spend after 90 days inactive, after a PIN exposure (not a card exposure, D-051), after a PIN reset, or after a SIM-change block ends (it ends by itself after 72 hours if there are no other risk signals [CONFIRM which count], and the PIN-reset cooldown then follows, D-060; D-059, docs/ALGORITHMS.md §18) | OTP + PIN |

**PIN reset** (D-076): the texted `pin_reset` link opens our secure page, and the SIM-change check runs first (docs/ALGORITHMS.md §7); then, as before, OTP → new PIN twice, and the reset also needs a second factor that never goes through Telnyx: the passkey saved at wallet setup, checked on the page, or without one, a code emailed to the confirmed email (sent by notification-service through Cloudflare, never Telnyx). Whether a passkey replaces the texted OTP is open (D-076; proposed: yes, and with an emailed code the texted OTP stays) [CONFIRM]. A texted link and code alone never reset a PIN: both pass through Telnyx, whose account users can read them (D-073 item 4). This protection holds only once adding or changing the email or passkey is decided: today the texted link and code are enough to add one (the table above, open, D-076), and the first `setup` link, where the passkey and email are first saved, has the same race [CONFIRM, D-076].
- **Neither factor** (none set up, or both lost): Hey Dovo support checks the person's identity before the wallet unlocks, as after 90 days without activity (the `inactive_reset` block, docs/ALGORITHMS.md §7, §18). No new PIN is set until support has checked, and the old PIN stays in place, so nobody can replace a customer's PIN and lock them out. How the new PIN is then set without a texted link and code that an account user could race the customer to is open [CONFIRM, D-076].
- **Cooldown:** because carriers recycle numbers and SIMs can be swapped, after any PIN reset wallet spending above `pinResetCooldownCents` (default $50) is blocked for 24 h and the user is told on every channel we have (and by email if on file) (D-004).
- **Inactive accounts:** resets after 90+ days of inactivity also need an identity check by support (name, saved address, a recent order) before the wallet unlocks. That is today's check; D-076 leaves its replacement open, since all three are visible in the conversation records Telnyx keeps and the check needs something an account user cannot read [CONFIRM, D-076; docs/ALGORITHMS.md §18].
- **Limits, stated plainly (D-076):** a passkey passes for anyone whose face or fingerprint is enrolled on that phone (a shared family phone); an emailed code can be phished by a fake page texted from our number; and a SIM-swap thief is stopped only if the email account or the passkey's sync account does not itself recover by a text to the same number.
- The WebAuthn library for passkeys is a new dependency, asked first at the step that builds it (D-076).

**Lost phone or new number**: a message from a new number is a new person. Moving an old wallet balance needs a support case: OTP to the new number + identity check + staff approval (audited).

**Link sessions**: secure links are the only customer web "sessions". 256-bit token, single use, purpose-bound, short TTL (docs/ALGORITHMS.md §8). No cookies beyond what Turnstile and Stripe need.

## 3. Vendor staff
- **Sign-up**: the owner creates a Supabase account in the vendor portal with email + password, verifies the email and enrols TOTP (AAL2) before applying. Sign-up has Turnstile and rate limits per IP and per email, and an account can have only one open application.
  - An AAL2 user with no vendor membership can call only the applicant endpoints: apply, getApplication, and upload URLs for their own application.
  - `vendor.apply` creates the vendor in `applied` status, makes the caller its owner and writes `app_metadata { vendor_ids: [id], vendor_role: "owner" }`.
  - Until approval only the onboarding endpoints work: the profile, documents, the owner's and staff phones, and Stripe Connect onboarding. The owner's phone must be verified by OTP before approval. Not live until admin approval.
- **Passwords**: minimum 12 characters, no forced symbol rules, checked against known breached passwords (Supabase leaked-password protection [CONFIRM plan]). Never stored by us; Supabase handles hashing.
- **2FA**: TOTP is mandatory before applying, so every vendor route needs it, the applicant and onboarding ones included. api-gateway rejects tokens whose `aal` claim isn't `aal2`.
- **Team**: the owner invites staff by email with a role (owner, manager, staff) and locations. Vendor membership is written to the user's Supabase `app_metadata` (`vendor_ids`, `vendor_role`) by vendor-service only. Never use `user_metadata` for access decisions: users can edit it. Membership is written when the owner applies, before review, so membership alone never opens anything operational: the vendor's status is checked too (§8, docs/RLS_POLICIES.md).
- **Payout account**: setting up or changing where payouts go (Stripe Connect) needs the vendor owner role, AAL2 and a fresh 2FA within the last 10 minutes. `wallet.createConnectOnboardingLink` takes the verified actor from api-gateway, never a session token. Every payout account change is also emailed to the owner.
- **Login**: email + password + TOTP, Turnstile, rate limits (Supabase + Cloudflare WAF), same error for wrong email or wrong password.
- **Sessions**: short-lived access token (1 h [CONFIRM Supabase setting]), refresh-token rotation with reuse detection, sign-out after 12 h idle, "sign out of all devices", session list in Security settings.
- **Password reset**: request → single-use email link (1 h) sent through Cloudflare Email Service → new password → all sessions revoked → confirmation email. The request page always says "if that email exists, we've sent a link" (no account enumeration).
- **Lost 2FA device**: no self-service bypass. Owner confirms + support identity check → factor removed → must enrol a new factor on next login. Audited. For the owner account: support identity check with business documents.
- **Phone numbers for text actions** (accept, ready, picked, pause…): each staff number verified by OTP and tied to that staff account; removing staff removes the number. One person may be staff at two vendors; a text action from their number then needs an order ref when it is unclear which store it is for (D-059, docs/ALGORITHMS.md §17). Actions that neither cost money nor stop the store stay plain text (D-006); handing over needs the customer's pickup code, which staff text.
- **One-tap vendor links** (D-074): ready on a delivery order (it books the courier) and pausing the store work by a link our code texts to the verified staff phone, in place of the old reply codes. Opening it does nothing: it shows a page with one button behind Turnstile (D-075). One use, only for that order and action, valid until the order moves on; for a pause, which has no order, bound to that store's pause and short-lived. On WhatsApp and RCS a button whose tap reaches our code with its token works in its place [Q6 in docs/design/telnyx-assistant.md]. The dashboard does the same actions with the portal login.
- **Step-up hour** (docs/ALGORITHMS.md §14, D-034 as changed by D-074): after unusual text activity from a staff number, for the next hour vendor actions from that number work only in the vendor portal (signed in with 2FA), and texts get a reply saying so; as read so far, the one-tap links sent to that number are refused too for that hour [CONFIRM]. No step-up code is typed in chat any more.

## 4. Platform staff
- No self sign-up. The owner invites staff. Cloudflare Zero Trust Access protects the admin portal, with Google as the login method; then Supabase Auth with 2FA (D-060). The owner adds the Google login method in the Zero Trust dashboard, so its client secret never enters Terraform state; Terraform refers to it by id (D-060). The admin portal is `admin.heydovo.com` in production and `admin-staging.heydovo.com` in staging, behind Zero Trust in both; the vendor portal is `vendors.heydovo.com` (`vendors-staging.heydovo.com` in staging) (D-054, D-059).
- Roles: owner, support, finance, ops (matrix in section 7).
- Sessions: 8 h maximum, 30 min idle.
- **Step-up** (fresh 2FA within the last 10 minutes) for: refund approvals, settings and fee changes, feature flags, revealing masked personal data, staff role changes, payout runs.
- One break-glass owner account with credentials stored offline; every use alerts all owners.

## 5. Meta Muse (MCP)
OAuth 2.1 + PKCE. Login by phone OTP; the linked account is the same customer account. Tokens: short-lived access, rotating refresh, revocable from chat ("disconnect Muse") and admin. MCP tools never skip the PIN or payment link.

## 6. Service-to-service
- Internal Workers have no public route and `workers_dev` disabled; only api-gateway, webhook routes, secure-pages, portals and the MCP endpoint are public.
- Each service exposes **separate named entrypoints per caller group** (Workers RPC `WorkerEntrypoint` classes), and only those callers get a binding to that entrypoint. Examples: wallet exports `OrderBookingApi` (hold, capture, release, refund, createPaymentLink) and `AdminApi` (ledger views, refunds with approvals, payouts) and `AgentReadApi` (getBalance, createTopUpLink). The agent never receives a binding that can move money.
- messaging-gateway's model relay (the only path to Telnyx's inference) is bound only to agent-orchestrator; messaging-gateway is the only service holding the Telnyx key (D-078 rule 1).
- End-user context travels as a verified `actor` object (`{kind, id, vendorId?, role?, via}`) created by api-gateway or agent-orchestrator after authentication. Services still re-check ownership (and RLS enforces it again; docs/RLS_POLICIES.md).

## 7. Access matrix
✓ = allowed · own = only their own · — = never

| Resource / action | Customer | Vendor owner | Vendor manager | Vendor staff | Support | Finance | Ops | Owner (staff) |
|---|---|---|---|---|---|---|---|---|
| Own profile, addresses | own | — | — | — | view (masked) | — | — | view |
| Place order / booking | own | — | — | — | — | — | — | — |
| Wallet balance | own | — | — | — | view | view | — | view |
| Customer first name + address on an active order | own | ✓ | ✓ | ✓ | ✓ | — | ✓ | ✓ |
| Customer phone number | own | — | — | — | reveal + audit | — | — | reveal + audit |
| Vendor profile, hours, areas | — | ✓ | ✓ | view | view | — | ✓ | ✓ |
| Catalogue, services, prices | view | ✓ | ✓ | stock only | view | — | ✓ | ✓ |
| Order inbox: accept, ready, pickup code | — | ✓ | ✓ | ✓ | view | — | act | act |
| Earnings, statements, payout account | — | ✓ | view | — | — | view | — | view |
| Team management | — | ✓ | — | — | — | — | — | ✓ |
| Conversations + human takeover | own | — | — | — | ✓ | — | ✓ | ✓ |
| Request refund | own (via chat) | — | — | — | ✓ | ✓ | — | ✓ |
| Approve refund above threshold | — | — | — | — | — | ✓ (2nd person) | — | ✓ (2nd person) |
| Vendor approvals, document review | — | — | — | — | — | — | ✓ | ✓ |
| Settings, fees, flags | — | — | — | — | — | — | — | ✓ |
| Audit log | — | own activity | — | — | — | view | view | ✓ |
| Staff roles | — | — | — | — | — | — | — | ✓ |

## 8. Implementation checklist
- api-gateway verifies Supabase JWTs against the project's JWKS (asymmetric signing keys [CONFIRM enabled]), checks `aal2`, role and vendor membership from `app_metadata`, and checks the Zero Trust Access JWT for admin routes. One exception to the membership check: an AAL2 user with no vendor membership may call the applicant endpoints, and only those (§3).
- api-gateway also checks the vendor's status, not only membership: it comes from vendor-service (through auth-security's session check, cached briefly), never from the token. Operational routes need `approved`; the onboarding routes accept any status. A `paused` or `closed` vendor also keeps the read-only routes for its own in-flight orders and bookings, payouts, earnings and statements (money owed to it); every write still needs `approved`. The status travels in the actor, so RLS checks it again (docs/RLS_POLICIES.md).
- No access decisions in front-end code; the UI only hides what the API also blocks.
- Supabase secret / service-role keys are server-only (docs/ENV.md). Browsers get only the publishable key, and only in the vendor and admin portals.
- All auth, OTP, PIN and reset routes: Turnstile + strict rate limits + generic error messages.
- Tests: the full access matrix as automated tests (each cell allow and deny), token without `aal2` rejected, edited `user_metadata` ignored, expired/rotated refresh tokens rejected, reset revokes sessions, PIN-reset cooldown enforced, a PIN reset with neither a passkey nor a confirmed-email code sets no new PIN until support has checked (D-076), a one-tap vendor link acts only from its page's button, once, for its own order and action (D-074), an applicant limited to the applicant and onboarding endpoints, a vendor that is not approved refused on every operational route except those read-only routes for a paused or closed one.
