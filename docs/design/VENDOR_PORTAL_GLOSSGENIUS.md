# GlossGenius → Hey Dovo vendor portal: screen-for-screen mapping

**Since D-207 (2026-12-23)** sign-in, sign-up and the setup follow Understory and Airbnb, and the dashboard will follow Understory: this file stays the reference for opening hours (flow 9970) and for what the others lack. Research only (2026-12-08). Source: Refero site 830 (glossgenius.com), web. Every flow id 9925–9987 is GlossGenius (9931 and 9937 belong to another site); 9920–9924 and 9988+ are other sites. Screens: each flow at https://refero.design/flows/<id> (screens are not stored in the repo).

Per-screen measurements (Refero's screen specs: layout, sizes, radii, shadows, type) for the first 20 screens: docs/design/VENDOR_PORTAL_GLOSSGENIUS_SPECS.md. Refero has no style (token or code system) for GlossGenius; styles cover marketing sites only.

Ground rules applied throughout (from apps/vendor-portal/CLAUDE.md, docs/design/VENDOR_PORTAL.md, D-167, D-176, D-180):
- We take **structure, layout, components, states and the copy pattern**. We do not take their branding, purple or teal, photos, or wording.
- **No blue.** GlossGenius uses violet toggles, lilac tiles and a teal success page. All of that becomes ink, `--color-soft` greys and lime only on the one next step.
- **Vendors never take payment in the portal.** Customers pay on our secure pages, and only wallet-payments-service moves money. So checkout, cash, tips, the card terminal, gift cards, invoices, refunds and financing have no equivalent.
- **No AI features** without the owner's OK. That rules out "Genius AI" email writing, the AI Growth Analyst, AI suggested services and "Generate description".
- Customer data: first name, items, and the address only when needed. **Never phone numbers.** GlossGenius's client list with email and phone cannot be copied.
- Astryx components only. Pictures are D-207's photographs (people over painted colour, objects), no longer sketches or illustrations. Funnel Display for the one headline.

Common GlossGenius patterns we adopt everywhere (these are the "feel"):
1. **App shell**: a light left sidebar (icon and label, collapsible groups with an indented submenu), a top-left account or location pill, and a help "?" at the top right. The page sits in a white rounded panel on a grey canvas.
2. **Page header**: the title on the left and one dark "Add" pill on the right. Search sits under the title. Bulk-action pills stay disabled until a row is selected.
3. **Right-side drawer (side sheet)** for detail and for create and edit forms: title, X, the fields, and a full-width primary button pinned to the bottom. The list stays visible behind it.
4. **Centred confirm modal** for destructive actions: a question as the title, one line of consequence, an optional checkbox, then "No" (outline) and the action (filled).
5. **Toast**: a dark pill at the bottom centre with a check icon, past-tense text and an X. Used after every save.
6. **Empty state**: a dashed box with an icon, "No X yet", one line and two buttons (Add X, Learn more). Under it sit three "How it works" cards.
7. **Full-screen wizard**: a small step label, one question as the heading, the fields, a segmented progress line, then Back (left) and "Skip this step" and Next (right).
8. **Success screen**: a big headline, one or two lines, and two buttons (the area's page in secondary, the next step in primary).
9. **Settings**: top tabs (Personal / Team / Business / Subscription), then a left sub-list inside the tab and the form on the right. Notification rows use a checkbox per channel.
10. **Unsaved changes**: a "You have unsaved changes" bar, and a "Save / Don't save" modal when you leave.

---

## 1. Flow-by-flow mapping

### A. Getting in and onboarding

**9925 New account signup & onboarding**: https://refero.design/flows/9925
Steps: marketing landing → start free trial form → form confirmed → verify phone (prompt) → phone alternatives (resend, use email) → verify email → email code → confirm and alternatives → add payment card for trial → "What's your specialty?" chip grid → how you heard of us → existing software → "Not using any" → work setting accordion → work setting picked → free data-transfer offer → welcome video modal → video expanded → dashboard with "Let's get started" (0/3).
- **Ours: Sign-up and the questionnaire (D-023, D-180).** Order: email and password → email code → 2FA enrolment (TOTP, D-176) → questions, one per screen with chip tiles → Home with "Get started".
- **Take:** the split card (form on the left), the 3×3 chip tile grid with an "Other" field, the segmented progress line, a Next that stays disabled until a choice is made, and the masked "We sent a code to a•••@…" line with "Resend" and "Use another way".
- **Change:**
  - No card step: vendors pay nothing up front.
  - No phone verification at sign-up: phone is the Security page's "verify your mobile for text commands", added after sign-in.
  - The right-hand photo becomes an ink sketch or nothing.
  - The tile set: Grocer, Specialty store (with kind: bakery, butcher, halal, Caribbean, Asian, African, Latin, etc.), Plumber, Electrician, Handyperson, Cleaner, Other. Then "How did you hear about us?".
  - No "existing software" or "work setting" questions; add them only if the owner wants the data.
  - The data-transfer offer becomes the Home card "Import your catalogue" (bulk upload). It is self-serve, not done by staff, unless the owner wants that.
  - No welcome video.
- Copy: "What do you sell?" / "This helps us set up the right pages for you." / "How did you hear about Hey Dovo?"

**9926 Sign-in and initial onboarding**: https://refero.design/flows/9926
Steps: marketing hero → login (empty) → login (filled) → verify phone → verify email instead → code entered → calendar with onboarding modal → calendar ready.
- **Ours: Sign-in is already built to Uber's pattern (D-176). Keep it.** We take only the idea that the first landing after sign-in shows the Get started progress (the "2/3" badge at the top of the collapsed rail).

**9927 Password reset and recovery**: https://refero.design/flows/9927
Steps: login error → recovery form → email filled → "Check your email" → reset form → rule errors → strong password and terms → "can't reuse" error → success → back to login.
- **Ours: Reset password (not built; "No Forgot password? until a reset flow exists", D-176).** When it is built, take the five states: request, check your email, new password with live rules, the server reuse error, success with "Sign in". The request screen gives the same answer whether or not the account exists (no enumeration). Use the Uber single-column layout, not theirs.
- Copy: "Check your email" / "If there's an account for that address, we've sent a link. It works for 30 minutes."

**9970 Booking Setup Wizard**: https://refero.design/flows/9970 (**the core onboarding pattern, D-180**)
Steps: Home "Let's get started" → "Where do you provide your services?" (fixed location toggle with address, house-call toggle) → address filled → business hours (a checkbox per day with from/to selects) → saved toast "Business address has been updated" → time picker → times updated → booking experience (auto-approve select, card-required select) → auto-approve options → card options → final → "Almost there, add your services" (AI suggestions with +) → added list (Added badge, edit, delete) → success page "Now you can take bookings!" with [Go to Services] [Set up payments] → Home with progress updated.
- **Ours: the four Get started wizards (D-180):**
  1. Business details and documents.
  2. Where and when: the address or service area, hours, pickup and delivery.
  3. Catalogue or services.
  4. Payouts.
- **Take, nearly 1:1:**
  - The whole-screen white card on grey, the wordmark top left and X top right.
  - The small grey step label ("Set up your store") above a one-question heading.
  - Toggle rows with a title and helper line that reveal fields.
  - The day rows: checkbox, from-select, "to", to-select.
  - The 4-segment progress line above the footer.
  - Back (outline, left); "Skip this step" (text) and Next (filled, right).
  - The toast on each saved sub-step.
- **Change:**
  - Toggles are ink, not violet.
  - Next is lime, the one next step.
  - "Fixed location" and "house calls" become:
    - for a **store**: "Customers can pick up at your store" (address) and "We deliver" (Uber Direct, radius map);
    - for a **trade**: "Where do you work?" (a service-area map and radius).
  - The "booking experience" step becomes **"How do you take orders?"** (stores) or **"How do you take jobs?"** (trades). Example questions: "How long can you hold a pickup order?" and "How long do you need to accept a new order?", only if those are vendor-settable [CONFIRM with ALGORITHMS §14 and §18].
  - **There is no card-required or deposit question.** Payment is ours.
  - "AI suggested services" becomes **"Common services for plumbers"**, a fixed list per trade kind with + (D-180). There is no Regenerate and no sparkle icon.
  - The success page has no photo: an ink sketch, then "You're set up to take orders once you're approved." with [Go to Catalogue] [Set up payouts →(lime)].
- Copy (store, step 2): label "Set up your store", heading "Where can customers find you?". Toasts: "Address saved", "Hours saved".

**9971 Publish Booking Site**: https://refero.design/flows/9971
Steps: Get started → business name → name updated → theme gallery → theme applied → colour palette → font pairing → font applied → mobile preview → claim subdomain → confirm → full-screen "site created" → post-creation buttons.
- **Ours: none at launch.** Customers reach vendors by texting Dovo; there is no vendor booking site. If the owner later wants a public store page (heydovo.com/s/<store>), take the two-column wizard with a live preview on the right and the URL claim with rules ("lowercase letters and numbers, up to 35"). No themes, palettes or fonts, since our brand is fixed. **Owner decision.**

### B. Home

**9925 step 20, 9970 steps 1 and 15, 9971 step 1: Home "Let's get started"**
- **Ours: Home before approval (D-180).**
  - Menu item "1/4 Get started" at the top of the sidebar.
  - Header "Welcome, Ama".
  - A grey panel "Let's get started", "You're 3 steps away from your first order", and a segmented bar with "1/4 done" at the top right.
  - One white card per step: a small ink sketch where they have a gradient tile, the title, one line and a Start pill. A finished card shows "All set ✓".
  - Below the panel: "Import your catalogue" (their "Import your data for free") and the **application status card** in place of their "free trial 13 days left" card ("Under review", "Approved", "Needs changes" with the reason and a Fix button).
- **After approval:** the panel and the Get started item disappear. Home becomes the Shopify-pattern home (urgent orders first, then today's numbers), keeping GlossGenius's "Welcome, Ama" header and the white panel. Their "Your next steps" tiles (download app, invite members, create appointment) become at most two optional cards: "Verify your mobile to run orders by text" and "Add your team".
- Their top-right "My booking site ↗" becomes nothing (or "View your store page" if a public page is ever built).

### C. Calendar → Orders and Jobs

**9975 Cancel unconfirmed appointment**: https://refero.design/flows/9975
Steps: week calendar → appointment popover → right details panel ("Unconfirmed appointment", client, date, service card, provider, Notes/Forms, Edit and Checkout at the bottom) → ⋮ action menu → confirm modal "Are you sure you want to cancel this appointment?" with a "Send the client a notification…" checkbox, [No] [Cancel appointment] → toast "Appointment canceled successfully!".
- **Ours: Order detail drawer, then Decline with a reason** (VENDOR_PORTAL screens 2, 4, 9).
- **Take:**
  - The list stays on the left while the **detail opens as the right drawer** on desktop (a full page on the phone).
  - Drawer header: a status title ("New order · 6 min to accept"), ⋮ and X.
  - The customer block (initial avatar and first name only).
  - A date heading.
  - An item card with the coloured left bar (our bar is ink or grey, never colour-coded).
  - Activity in Notes/Forms's place.
  - The action bar pinned to the bottom.
  - The ⋮ menu for secondary actions.
  - The centred confirm modal, then a toast.
- **Change:**
  - Their bottom bar [Edit] [Checkout] becomes [Decline] [Accept (lime)], then [Mark ready (lime)], then [Confirm pickup].
  - **There is no Checkout.**
  - "Cancel appointment" becomes **Decline** with a **reason list** (our bottom sheet on the phone; on desktop the centred modal grows to hold radio rows).
  - **No "notify the client" checkbox.** Dovo always tells the customer, and the modal says so in one line ("We'll let Sam know and offer another store.").
  - A substitute exit sits in the modal ("Out of one item? Offer a substitute instead").
  - Toast: "Order declined".

**9972 Create multi-service appointment**: https://refero.design/flows/9972
Steps: week grid → pick a slot → "New appointment" drawer (event type, date, start and end, client, provider, services +, house call, repeating, deposit toggles, [Book appointment]) → choose client → services popover → multi-select → review → confirm modal with notify toggle → toast "Appointment created successfully!" → block on the grid.
- **Ours (trades only): "Block time" on the Jobs calendar.** The drawer has an event type of "Busy" or "Time off", date, start and end, repeat, a note, and [Block time].
- Customers do not book from the portal; bookings come from Dovo. So there is **no client picker, no services, no deposit, no notify modal**.
- A **quote** for a job is not created here. It lives in the job's drawer (QuoteComposer): price lines, a note, customer photos, [Send quote]. Sending a quote changes no money; the customer approves and pays on our secure page.
- Toast: "Time blocked".

**9973 Multi-service Appointment Display**: https://refero.design/flows/9973
Steps: calendar combined view → ⚙ calendar display settings popover → switch to separate cards → calendar updated.
- **Ours: optional.** A ⚙ popover on the Jobs calendar for "Show: Week / Day" and "Show blocked time". Low priority.

**9974 Add waitlist entry from schedule**: https://refero.design/flows/9974
Steps: week schedule → open the waitlist panel (empty) → entry form → provider, services, valid until → client and notes → notify confirm → toast "Client has been added to waitlist" and card.
- **Ours: none.** There is no vendor-side waitlist; demand comes through Dovo. Only the **empty right-panel pattern** is reused (for "Upcoming jobs" next to the calendar).

**9926 steps 7–8, 9972 step 1, 9975 step 1: Calendar week view**
- **Ours:**
  - **Stores: the Orders inbox is a list, not a calendar** (Shopify pattern, VENDOR_PORTAL screen 1). We take GlossGenius's toolbar shape:
    - a location pill (top left), which is also the **Open / Paused** status;
    - date navigation becomes the status tabs (New, In progress, Ready, Done);
    - their ⚡ quick-sale and + become **nothing**, since vendors never create orders.
  - **Trades: Jobs has two views, List and Week.**
    - The Week grid copies their layout: a sticky hour column, day columns, hatched "closed" hours (their wavy pattern becomes a grey hatch), and blocks sized to duration.
    - A block shows the time, the customer's first name and the job type.
    - Status shows by fill and icon, never hue: solid ink for confirmed, outline for awaiting your quote, hatched for blocked.
  - Trade bookings are behind BOOKINGS_ENABLED (D-177), so the calendar ships when bookings do.

**9976 Appointment Checkout**: https://refero.design/flows/9976 (cart, payment method, tip, collect cash, processing, completed)
- **No equivalent.** Vendors never take payment. Only the **"Completed" summary panel** (step 15: items, subtotal, total, timestamp) informs the read-only "Order summary" block in our order drawer (items, substitutions, the vendor's subtotal; no tip, no payment method). We show our commission and the vendor's net only on Earnings, not on each order [CONFIRM what staff may see].

### D. Payments → Earnings (owner only)

GlossGenius's Payments submenu has Gift Cards, Invoices, Payouts and Sales history.

**9978 Sales refund handling**: https://refero.design/flows/9978
Steps: Sales table (appointment time, client, status pill, amount) → "Completed appointment" drawer → ⋮ (Book again, Refund) → Issue refund modal → "Refund completed" → panel shows the refund line.
- **Ours: Earnings → "Orders paid" (Sales history).**
- **Take:** the plain table (date and time, customer first name, status pill with icon, amount right-aligned in tabular figures), with the row opening the read-only drawer.
- **Change:**
  - **No Refund action.** Refunds and adjustments come from Dovo or the admin through wallet-payments-service.
  - A dispute or refund shows as a line in the drawer ("Refunded $4.20 · missing item · by Hey Dovo") and a pill.
  - The drawer's ⋮ has only "Open order".

**9977 Invoice creation and draft save**: https://refero.design/flows/9977
- **No equivalent** (vendors don't bill customers). The **blocked-action modal** pattern ("Send invoice?" → payment not set up → save as draft) is reused for **"Set up payouts first"**: when an unapproved or no-payout store tries to go live, a modal explains it and offers [Set up payouts].

**9962 Client quick sale (cash), 9963 Add item to client cart, 9964 Send sale receipt**
- **No equivalent** (cash, cart, receipts). Receipts go to customers from Hey Dovo, not from vendors.

**Payouts (sidebar item, no capture)**
- **Ours: Earnings → Payouts** (VENDOR_PORTAL screen 11): the next payout first, then a payouts table (Fourthwall pattern), in GlossGenius's white panel and table style.

**9981 Sales report export**: https://refero.design/flows/9981
Steps: Reports tile list → right "Sales" config drawer (staff, date range presets, start and end) → preset list → dates filled → [Email] [Download] → toast "Report downloaded".
- **Ours: Earnings → Statements.**
- **Take:** the report tiles (Statement, Tax summary, Orders CSV), each opening a **right drawer** with a location select (in their staff select's place), date-range presets ("Last month", "This quarter", "2026"), start and end, then [Download] (lime) and an optional [Email it to me], then the toast "Statement downloaded".
- Uses `wallet.getVendorStatement`, owner only.

### E. Clients → none (or a read-only Customers page)

**9961 Client creation, 9965 Client ban, 9966 Delete client**: https://refero.design/flows/9961, https://refero.design/flows/9965, https://refero.design/flows/9966
- **Default: no Customers page.** It is not in the CLAUDE.md Pages list. Vendors can't add customers, and we never show phone or email.
- **Patterns reused elsewhere:**
  - The client **list with a search, then a right detail panel with icon tabs** (Appointments / Notes / …) is the shape of our **Team member drawer** and the **Product drawer**.
  - The **⋮ menu then confirm modal then status badge then toast** of the ban flow is our **"Remove from team"** and **"Hide product"**.
  - The delete modal pattern is our **"Delete product?"**.
- If the owner wants a "Regulars" view (first name, number of orders, last order), it would copy 9966 step 1 minus the email and phone columns. **Owner decision.**

### F. Catalog → Catalogue (stores) / Services (trades)

GlossGenius's Catalog submenu has Services, Packages, Memberships and Resources (Beta).

**9928 Add Service, 9929 Create new service, 9930 Add suggested service, 9932 Manage Services, 9933 Create Service Category**: https://refero.design/flows/9928, https://refero.design/flows/9929, https://refero.design/flows/9930, https://refero.design/flows/9932, https://refero.design/flows/9933
Steps:
- empty state "No services yet" [Add service] [Learn more], suggested chips, "How it works" cards;
- New service form (basic details, image upload and crop, name, duration, price, category, description with "Generate description") → saving → list with toast;
- suggested service + → created;
- list rows (image, title, duration · price, colour tag, edit and delete), with Suggested and Categories in a right rail;
- delete modal "Delete this service?" → toast "Service removed";
- "Add category" right drawer (one field, Cancel and Add) → category list with counts.
- **Ours, trades: Services.** The same list rows (name, "Call-out $89 · from $120/hr", category), the empty state, suggestions as a **fixed list per trade** with +, the right-hand **Categories** rail, the add-category drawer, and the delete modal and toast.
  - The form fields: name, what's included, pricing type (fixed price / call-out fee + hourly / quote after visit), price in dollars (stored in cents), typical duration, and photos (optional).
  - **No "Generate description".**
- **Ours, stores: Catalogue → Products.** The same list and empty state ("No products yet" [Add product] [Bulk upload]), and the same categories rail and drawer. Their "How it works" cards become three: "Add products", "Set prices and stock", "Customers order by text".

**9958 Add product to inventory**: https://refero.design/flows/9958
Steps: empty Inventory → **Add product right drawer** (image upload, use segmented For both / For retail / For services, brand, name…, [Save]) → crop → filled → table with toast "Successfully added 1 product."
- **Ours: the product create and edit drawer** in Catalogue. Take the drawer, the image slot with [Upload image], the segmented control, and the pinned Save.
- The segmented control becomes **"Available: In stock / Out of stock / Hidden"**. Fields: name, size or unit, price, category, barcode (optional), and "Substitutes allowed" (yes/no).
- **We merge Inventory into Catalogue.** One product list with a stock state; there is no separate inventory page.
- Toast: "Product added".

**9934, 9935, 9936 Packages; 9938, 9939, 9987 Memberships**: https://refero.design/flows/9934, https://refero.design/flows/9938, https://refero.design/flows/9987
- **No equivalent.** No bundles or subscriptions are sold by vendors (and memberships move money).
- Reused patterns:
  - the **"Select items" modal** with checkboxes, search and a disabled-until-picked Add: our **substitution picker** and "add products to a category";
  - the **image upload and crop modal**: our product image;
  - the **"Review before saving" modal** (settings that can't be changed later): we use it when a vendor changes the **pickup / delivery mode** if it affects open orders [CONFIRM].

**9940 Resource creation and assignment**: https://refero.design/flows/9940
- **No equivalent** (rooms and equipment). Skip.

### G. Team

GlossGenius's Team submenu has Staff, Payroll, Commissions and Time tracking.

**9956 Add team member and configure access**: https://refero.design/flows/9956
Steps:
- Staff list ("Staff ①", search, disabled bulk pills Edit Services / Edit Schedule / Edit Roles & Permissions, a table of name, role and ⋮);
- the "Let's build your team" modal with tabs; the new-member form → [Send invitation] → toast "Team member invited successfully!";
- an exit-without-role confirm;
- the Assign Role side panel with role descriptions → assign → the permissions editor → toast "Role assigned to 1 team members";
- Services tab; Schedule tab → Manage schedule panel (day rows) → "Copied to all" toast → "outside business hours" warning → toast "Work schedule updated";
- the completion screen "Well done building up your team!" with three link cards and [Got it];
- the list with an "Invite pending" badge.
- **Ours: Team (VENDOR_PORTAL screen 10).**
- **Take:**
  - the list header with a count chip;
  - the search;
  - the table (person, role, **Phone verified / Not verified** badge, locations, ⋮);
  - the **Invite** flow as a right drawer (name, email, role, locations, [Send invite]);
  - the **Assign role panel with a description per role** (Owner, Manager, Staff, already the Stripe pattern);
  - the "Invite pending" badge, the success toasts, and the **completion screen** with link cards.
- **Change:**
  - Role permissions are **fixed per role**, not edited per person (no permission editor).
  - No Services tab.
  - No staff schedule. An "on duty" list per location is in **Team → Alerts** (ALGORITHMS §17).
  - The completion cards become "Ask Kwame to verify their mobile", "Choose who gets new-order alerts", and [Done].
  - Never an owner verifying someone else's phone.
- Toasts: "Invite sent to Kwame", "Role updated".

**9957 Assign services to staff**: https://refero.design/flows/9957
- **Ours:** reuse the **checkbox slide-over with Select all and Assign** for **"Locations for this person"**. Toast "Locations updated".

**9959, 9960 Commissions; Payroll; Time tracking (settings-01)**: https://refero.design/flows/9959, https://refero.design/flows/9960
- **No equivalent.** Hey Dovo's commission is ours (5% / 8%), not paid by the vendor to staff. There is no payroll and no time tracking.

### H. Marketing

**9967 Create and send email campaign, 9968 AI-assisted Email Composer, 9969 Email campaign composer**: https://refero.design/flows/9967, https://refero.design/flows/9968, https://refero.design/flows/9969
- **No equivalent and AI out.** Vendors must not message customers directly (we never share contacts). Only the **image too large validation** (9969 step 2) is reused in our ImageUploader: "That photo is over 5 MB. Try a smaller one." [CONFIRM the limit].

### I. Insights

**9980 Staff Performance Analytics**: https://refero.design/flows/9980
Steps: Analytics (This month ▾, All staff ▾) → a big net revenue number with a stacked split bar and legend → a 2-column grid of metric cards (Projected, Service, Retail, Client retention) → the staff select → per-person metrics.
- **Ours: Insights.**
- **Take:**
  - the header with the **period select and a location select** (their staff select's place);
  - the **one big number card** (Funnel Display) with a split bar: "Sales this month", split into pickup and delivery, in grey and ink shades only;
  - the **grid of metric cards** with an (i) tooltip: Orders, Average order, Accepted on time %, Declined, Out-of-stock rate, Rating.
- **Change:** no gratuities or retail-vs-service split. No projected revenue unless it is simple arithmetic [CONFIRM].

**9979 Analytics with AI Growth Analyst**: https://refero.design/flows/9979
- **Out without the owner's OK** (a new AI provider and a product decision). The "Get ideas to grow…" prompt bar is not drawn.

### J. Account, referral, settings

**9982 Referral link copy and confirmation**: https://refero.design/flows/9982
- **Ours: none by default** (no vendor referral program is decided). If the owner wants one, take the read-only link field, the Copy button that turns into "Copied" and the toast "Link copied". **Owner decision.** The copy-then-toast pattern is reused for "Copy order number".

**9983 Sign out from business account**: https://refero.design/flows/9983
- **Ours:** the account pill menu (top left) holds your name, the store switcher, "Settings", "Help" and "Sign out". Sign-out is already built (D-167).

**9984 Personal details & avatar update**: https://refero.design/flows/9984
Steps: Settings → Personal → Personal details form → avatar upload and crop → "unsaved changes" bar → "Save / Don't save" modal → toast "Personal details updated successfully".
- **Ours: Settings → You → Your details** (name, language EN/FR). We take the **unsaved-changes bar and the leave modal** on every settings form. Toast: "Saved".

**settings-03 My preferences (screen only)**: https://refero.design/pages/476714bc-ef40-4a05-8267-f7624a9fff6d
- Shows the Settings tabs (Personal / Team / Business / Subscription), a left sub-list (Personal details, My preferences, Security), and a "My Notifications" matrix (Appointments × Email / Text / Push checkboxes; "Notify me of new reviews" toggle).
- **Ours: Settings → You → Notifications.** Rows: New orders, Orders handled by someone else, Reviews, Payouts. Columns: Email, Text, WhatsApp [CONFIRM which channels]. Checkboxes and toggles in ink (theirs are violet).

**settings-01 Team / time tracking; settings-02 Billing history (screens only)**
- Business and team settings live in tabs. Billing history is GlossGenius billing the salon. **We have no subscription tab**, since vendors pay no subscription (commission only).

**9985 Subscription cancellation and verification**: https://refero.design/flows/9985
- **Ours: "Close your store" (later).** If built: a confirm modal, then a short form, then a "Pause instead?" offer (pausing is our real feature), a reason list, then a done screen. Not at launch. **Owner decision.**

**9986 Account Deletion Request**: https://refero.design/flows/9986 (help article, then a Jotform form; not their app)
- **Ours:** account deletion goes through Help ("Ask us to close your account") until there is a flow. Its warnings ("This can't be undone"; past payouts and tax records are kept as the law requires) are taken as copy guidance.

---

## 2. The menu

**GlossGenius left sidebar (desktop, top to bottom):**
1. `0/3 Get Started` (until done)
2. Calendar
3. Payments ▾: Gift Cards, Invoices, Payouts, Sales history
4. Clients
5. Catalog ▾: Services, Packages, Memberships, Resources (Beta)
6. Team ▾: Staff, Payroll, Commissions, Time tracking
7. Marketing
8. Insights ▾: Analytics (AI Beta), Reports
9. Inventory
10. GlossGenius Financing
11. GeniusShop (Beta)
12. Upcoming

Bottom: Refer and get $30, Settings, wordmark. Top bar: an account or location pill (top left) and "?" (top right). On the calendar the sidebar collapses to an icon rail with the "2/3" progress badge on top.

**Hey Dovo vendor portal (derived; same order logic: setup, the daily work, money, what you sell, people, how you're doing):**

| # | Item | Submenu | Role | GlossGenius slot |
|---|------|---------|------|------------------|
| 1 | `1/4 Get started` | (until approved) | owner, manager | Get Started |
| 2 | Home | | all | (their welcome page) |
| 3 | **Orders** (stores) / **Jobs** (trades) | Jobs: List, Calendar | all | Calendar |
| 4 | Earnings ▾ | Payouts, Orders paid, Statements, Disputes | owner | Payments |
| 5 | **Catalogue** ▾ (stores) / **Services** ▾ (trades) | Products, Categories, Bulk upload / Services, Categories | manager+ | Catalog (+ Inventory merged in) |
| 6 | Team ▾ | People, Alerts | owner (Alerts: manager+) | Team |
| 7 | Reviews | | manager+ | Marketing's slot |
| 8 | Insights | | manager+ | Insights |

Bottom: **Help** (with "Running orders by text") and **Settings**. Top left: the account pill with the **location and status** (Open / Paused, with Pause and Resume, as StoreStatusBar). Top right: "?".

Settings tabs (their Personal / Team / Business / Subscription become):
- **You**: Your details, Notifications, Security (2FA, sessions, your mobile for text commands, activity log).
- **Business**: Business details and documents, Hours and closures, Service area, Pickup and delivery, Bank account (Stripe Connect, owner).

There is no Subscription tab.

Phone: the bottom nav has 4 items (Home, Orders/Jobs, Catalogue/Services, More), as in VENDOR_PORTAL. "More" opens the rest of this list.

Dropped from their menu: Clients, Marketing, Inventory (merged), Financing, Shop, Upcoming, Referral, Gift cards, Invoices, Packages, Memberships, Resources, Payroll, Commissions, Time tracking, Reports (it becomes Statements).

---

## 3. Our portal, page by page

Copy is in Hey Dovo's voice: plain, warm, short, sentence case. It adapts theirs and never copies it.

| Page | GlossGenius source | Key copy |
|------|--------------------|----------|
| Sign-up: account | 9925 steps 2–3 | "Join Hey Dovo" / "Email" / "Create a password" / [Continue] |
| Sign-up: email code | 9925 steps 6–8 | "Check your email" / "We sent a 6-digit code to a•••@gmail.com." / "Resend code" |
| Sign-up: 2FA | (our D-176 code step) | "Add a second step" / "Scan this with your authenticator app." |
| Sign-up: what you sell | 9925 step 10 (chip grid) | "What do you do?" / "This helps us set up the right pages for you." / tiles Grocer · Specialty store · Plumber · Electrician · Handyperson · Cleaner · Other |
| Sign-up: how you heard | 9925 steps 11–12 | "How did you hear about Hey Dovo?" |
| Home (before approval) | 9925 step 20, 9970 step 15 | "Welcome, Ama" / "Let's get you set up" / "You're 3 steps away from your first order" / "1 of 4 done" / cards: "Your business" · "Where and when" · "Your products" (or "Your services") · "Getting paid", each [Start] / "All set" / "Import your catalogue: have a spreadsheet? Upload it and we'll add your products." / status "We're reviewing your application. This usually takes 1–2 business days." [CONFIRM timing] |
| Wizard 1: business and documents | 9970 steps 2–3 (form style) | label "Set up your store" / "Tell us about your business" / "Legal name", "Business number", "Licence (with expiry)" / toast "Business details saved" |
| Wizard 2: where and when | 9970 steps 2–7 | "Where can customers find you?" / toggles "Customers can pick up here" · "We deliver" / "When are you open?" / day rows / toasts "Address saved", "Hours saved" |
| Wizard 3: catalogue or services | 9970 steps 12–13, 9930 | Store: "Add a few products to start" / [Add product] [Upload a spreadsheet]. Trade: "What jobs do you take?" / "Common jobs for plumbers" with + / "Added" list with edit and delete |
| Wizard 4: payouts | 9970 step 14 button "Set up payments" | "Where should we send your money?" / "We use Stripe to pay you. It takes about 5 minutes." / [Continue to Stripe] |
| Wizard success | 9970 step 14, 9971 step 12 | "That's done" / "You can take orders once you're approved. Next, set up payouts." / [Go to Catalogue] [Set up payouts] |
| Home (approved) | 9925 step 20 header + Shopify home | "Good afternoon, Ama" / "2 orders need you" / today's numbers |
| Orders inbox | 9975 step 1 toolbar; list is Shopify | tabs "New · In progress · Ready · Done" / empty "No new orders right now. We'll let you know the moment one comes in." |
| Order detail drawer | 9975 steps 2–3, 9976 step 15 (summary) | header "New order · 6 min left" / "Sam · Pickup at 4:30 pm" / items / "What happened" / [Decline] [Accept] |
| Decline | 9975 steps 4–5 | "Decline this order?" / reasons / "We'll tell Sam and find another store." / [Keep order] [Decline] / toast "Order declined" |
| Substitute | 9938 step 3 select modal (pattern) | "Out of something?" / "Pick a swap. We'll ask Sam before anything changes." / [Offer swap] / toast "Swap sent to Sam" |
| Pickup code | (none; ours) | "Enter Sam's pickup code" / "Customer has no code?" |
| Jobs calendar (trades) | 9972 step 1, 9975 step 1 | "This week" / block "9:00 · Sam · Leaky tap" / + [Block time] |
| Block time drawer | 9972 step 3 | "Block time" / "Busy" · "Time off" / "Repeat" / [Block time] / toast "Time blocked" |
| Quote composer | 9977 step 5 (line items) | "Send a quote" / lines / "Sam will see this and approve it in a secure link." / [Send quote] / toast "Quote sent" |
| Catalogue: products | 9928 steps 1 and 7, 9932, 9958 | "Products" [Add] / empty "No products yet. Add your first, or upload a spreadsheet." / row "Basmati rice · 10 lb · $18.99 · In stock" |
| Product drawer | 9958 step 2 | "Add product" / segmented "In stock · Out of stock · Hidden" / [Save] / toast "Product added" / delete modal "Delete this product?" "Customers won't see it anymore." [Keep] [Delete] / toast "Product deleted" |
| Categories drawer | 9933 | "Add category" / "Name" / [Cancel] [Add] |
| Bulk upload | 9925 step 17 (offer), then our BulkUpload | "Upload your catalogue" / "Use our template. We'll show any rows that need fixing." |
| Services (trades) | 9928, 9930, 9932 | "Services" / "Call-out $89 · then $120/hr" / suggestions "Common jobs" |
| Availability | 9970 steps 4–7, 9956 step 12 | "Hours and closures" / "Add a closure" / "Pause new orders" / "Copied to every day" toast |
| Service area map | 9970 step 2 (location toggle) | "Where do you work?" / "Up to 15 km from your address" |
| Pickup and delivery | 9970 step 8 (selects with helper lines) | "How do customers get their order?" / "Pickup" · "Delivery by Uber Direct" · "Your own delivery" / "Hold pickup orders for" select |
| Earnings: payouts | sidebar item; panel style 9978 | "Next payout $412.80 · Friday" / table / "Payouts arrive 2 business days after release." [CONFIRM] |
| Earnings: orders paid | 9978 steps 1–2 | table "Date · Customer · Status · Amount" / drawer read-only |
| Earnings: statements | 9981 | tiles "Statement" · "Tax summary" / drawer "Location", "Dates" / [Download] / toast "Statement downloaded" |
| Disputes | 9978 step 4 (modal shape, read-only) | "Sam says an item was missing" / [Reply] / "We'll decide within 3 days." [CONFIRM] |
| Reviews | (no flow; settings-03 "new reviews" toggle) | "Reviews" / "4.8 from 112 orders" / [Reply] / toast "Reply posted" |
| Insights | 9980 | "This month ▾" "All locations ▾" / "Sales $3,420" / cards |
| Team: people | 9956 steps 1, 19–20 | "Team ②" [Invite] / badges "Verified mobile" · "Not verified" · "Invite pending" |
| Invite drawer and role panel | 9956 steps 2–9 | "Invite someone" / role cards with one line each / [Send invite] / toast "Invite sent to Kwame" |
| Team: invite done | 9956 step 18 | "Kwame's invited" / cards "Ask Kwame to verify their mobile" · "Choose who gets alerts" / [Done] |
| Team: alerts | settings-03 matrix | "Who hears about new orders" / rows people × Text · WhatsApp · Email |
| Settings: your details | 9984 | "Your details" / unsaved bar "You have unsaved changes" / modal "Save your changes?" [Don't save] [Save] / toast "Saved" |
| Settings: notifications | settings-03 | "Notifications" / "New orders", "Reviews", "Payouts" × channels |
| Settings: security | settings-03 sub-list (Security) | "Two-step sign-in: on" / "Your mobile for text commands" / "Where you're signed in" / "Activity" |
| Help: running orders by text | (none; ours) | "Run your orders by text" / YES, NO, READY, PICKED, PAUSE, RESUME / "Text and this dashboard show the same orders." |

---

## 4. Gaps: our pages and states GlossGenius has nothing for

| Ours | Why GlossGenius has none | What to use |
|------|--------------------------|-------------|
| New-order card with an accept countdown | Salons get bookings, not orders to accept in minutes | Our own rule (VENDOR_PORTAL screen 1), styled as a GlossGenius white row; the countdown moves the card up |
| "First action wins" notice | No text-command channel | VENDOR_PORTAL screen 3: neutral card, who, channel and time, [OK], then the next action |
| Activity with who and how (by text, WhatsApp, dashboard, automatic) | Their Notes/Forms is free text | Shopify timeline (VENDOR_PORTAL); sits in the drawer where Notes/Forms is |
| Courier status (Uber Direct) | No delivery | PayPal tracking card (VENDOR_PORTAL): a sentence, then 4 steps |
| Pickup code entry | No pickup | Our CodeInput (the D-176 six-box pattern), in the order drawer |
| Substitution | No out-of-stock | Our SubstitutionDialog; GlossGenius's select-items modal (9938 step 3) for the picker shape |
| Store open / paused, Pause and Resume | No pause | Wise paused state and our StoreStatusBar in GlossGenius's location-pill slot; confirm modal in 9975's shape: "Pause new orders?" "Orders in progress stay here." [Keep open] [Pause] |
| Running orders by text, step-up hour, "This wasn't me" | No text commands | VENDOR_PORTAL screen 7 and the Intercom banner |
| Phone verification for text commands | Theirs is a sign-in step | Settings → Security, using 9925's verify-phone screen shape (number, then code, resend) |
| Disputes thread | None in captures | Our DisputeThread; the drawer pattern |
| Reviews with reply | Only a notification toggle | Our ReviewList and ReplyBox in a GlossGenius list and drawer |
| Documents with expiry | None | Wizard 1 fields; an expiring licence shows as a Home card "Your food handler licence expires in 14 days" [Upload new] |
| Application status (under review / needs changes) | Their trial card | Same slot and card shape (9925 step 20, right column) |
| Service area map | Only an address and a house-call toggle | Our ServiceAreaMap inside the 9970 step 2 layout |
| French | English only | All copy in EN and FR (native check pending, VENDOR_PORTAL open questions) |

---

## 5. Decisions (taken 2026-12-08 by the owner's standing instruction, best fit; D-180)
1. **Sidebar:** light, as GlossGenius: `--color-soft` rail, ink wordmark and icons, the page in a white panel. The ink sidebar of the 2026-11-28 drawing is dropped.
2. **Jobs calendar:** built with the trades pages, behind BOOKINGS_ENABLED (D-177); while it is off, trades see the Jobs list only.
3. **Customers page:** none. A list of customers is data we do not need to show (docs/SECURITY.md, least data); the order drawer shows the first name only.
4. **Public store page:** none; customers reach stores through Dovo, not a site.
5. **Vendor referral:** none for now. **Close your store:** yes, in Settings → Business, in 9985's shape (reason, what happens, confirm), when vendor-service has the method; until then it is a "Contact us" line.
6. **Sign-up questions:** two only ("What do you do?" and "How did you hear about Hey Dovo?"); the product principle is the least friction.
7. **"How you take orders":** vendors set only what docs/ALGORITHMS.md §14 and §18 already make vendor-settable; everything else is shown read-only with its value.
8. **Insights:** no projected sales; only numbers we can state as facts.

## 6. Reference lock (refero-design skill: styles first, our tokens kept)
Refero has no style for GlossGenius (styles cover marketing sites). The closest style is **Fresha, "soft light, direct action"** (Refero style 5a1db32b-7e29-429b-aae5-bfc3c98e94f7): GlossGenius's direct competitor, with black-and-white controls on white and pale grey, which our ink and lime fit. Others considered: Era (warm paper, lime highlighter; rejected because it is editorial and too warm for a work tool) and Shopify (dark, cinematic; rejected for a daily dashboard).

- **Primary direction:** GlossGenius structure (sections 1 to 5), with Fresha's control and type discipline.
- **Our tokens, unchanged:** the colours of packages/ui (ink `#0F0F0F`, soft `#EFEFEF`, muted text, see-through hairline; lime only on the one next step; no blue, D-178), Funnel Display and Funnel Sans, the `--space-*` scale, `--radius-card` 12px, `--radius-pill`, no shadows except on floating things (CRAFT_RULES).
- **Borrowed from Fresha, as rules:**
  - Actions are pills, not boxes. Use a 48 px ink pill for the main action (lime when it is the one next step) and a white pill with a hairline for secondary actions, both with 16 px semibold sentence-case labels. Use 36 px chips for filters and categories.
  - Type steps:
    - 28/36 semibold for page and section headings;
    - 16/22 for body and controls (600 for names, 500 for labels, 400 for prose);
    - 14/20 for captions and metadata in muted text;
    - 13/16 semibold for badges and counts, with tabular numerals.
  - Tracking is one step tighter: about −0.2 px at 19 px and up, and −0.1 px below.
  - Hierarchy comes from size and weight, never from uppercase eyebrows.
  - One neutral fill (`--color-soft`) serves both the cards and the sidebar band. Elements are told apart by geometry, not added borders.
  - Lift only on small floating things (toasts, popovers, the drawer edge); cards stay flat.
  - Spacing rhythm: 8 inside a group, 12 from a title to its text, 16 for field insets and grid gaps, 24 between cards, 32 for page gutters and card padding, 48 between columns.
  - Metadata lines use a middle dot ("Pickup · 4:30 pm · 3 items"), with the number right-aligned on the name's baseline.
- **Rejected:** Fresha's lavender and pink light fields, gradient numerals, photography and Roobert; GlossGenius's purple, teal and photographs.
