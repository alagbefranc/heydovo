Build an immersive cinematic launch page for Hey Dovo, the Canadian AI assistant that helps households shop locally and find home services by text.

Make the page feel like a neighbourhood commercial directed by the visitor’s scroll wheel. Open on a shopper in cobalt blue, reading a text with her arms full of bread and oranges. Pull back far enough to see who and what is around her. The fruit stand appears, then a bicycle, a stretch of pavement and finally a bakery counter on the other side of a wide serving window. The shopper is still there. Only the scale has changed.

Use the editorial type, clipped word reveals, machine-vision annotations and reversible camera movement of the supplied Autoit reference. Let the actual things Dovo finds for people carry the story.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
1. RESEARCH AND EXISTING PRODUCT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Use https://heydovo.com/ as the product source. Inspect the existing navigation, wordmark, favicon, local photography, service conditions, pricing, payment flow, Canadian launch status and household and business signup paths.

Research real sites in Refero if available. Study Zendesk for candid photography, Apple for scroll-linked camera movement, Linear for precise state changes, Stripe for pricing hierarchy and Intercom for short conversations. Study editorial film sites for type placement. Document only references you were able to inspect. When research access is limited, prioritize the supplied Autoit screenshots, the written direction and Hey Dovo’s public content.

Build the redesign on design/dovo-one-text in alagbefranc/heydovo. Keep the existing homepages, launch checks, analytics settings, channel permissions, vendor links, legal pages and server-side logic unchanged. Do not merge or deploy.

Deliver two versions. Apply the following integration rules to the GitHub version first.

• In apps/website add /cinema and /fr/cinema to the existing Next.js App Router. Compose the campaign film with LandingPage, its real BrandHeader, LanguageToggle, example order, product sections, pricing, FAQ, footer and localized /start actions. Use the site's copy and approved service terms everywhere. Use French-Canadian equivalents for every new English string. Respect the site's environment and availability checks.
• Keep the existing navigation and add a Pricing link to #money. Link the example directly to the real example order. Use the repository's theme tokens for the header, actions, text and canvas background. Use the editorial serif for film titles. Serve the film files from public/cinema with same-origin video permission only on the two preview routes.
• Use the rest of this brief for a separate standalone campaign concept based on the public launch page. It uses index.html, inline CSS and JavaScript, an assets directory and a local-only test signup server. Its alternate navigation, simulated transactions, example prices, contact form and launch copy belong only in that concept. Never connect these examples to live data.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
2. THE CREATIVE CONCEPT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

“One text away.”

Tell the story of a single list, from “bread and oranges tonight” to a delivery update. The camera starts close enough to see the shopper’s reaction. The visitor then discovers an entire street of people and shops within reach.

Use the last chapter to connect groceries with the other half of Dovo. The same number that helped with dinner can help when the kitchen tap leaks.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
3. BRAND IDENTITY
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Use the original three staggered bars, lowercase “hey dovo” wordmark and supplied favicon. Keep the logo proportions. Use the light variant over the film and the cobalt variant over paper.

• Cobalt #244FD7 for actions, the statement and pricing.
• Deep cobalt #1236AC for active controls.
• Paper #FAF8F1 for editorial sections.
• Ink #101C29 for body copy.
• Pine #0B1B16 for the shaded storefront, opening stage and closing invitation.
• Pale blue #D6E3FF for highlighted words and the early access pill.
• Sky #DBE6FF for the conversation stage.
• White #FFFFFF for text and tracking outlines.
• Orange #FFAD31 for visible keyboard focus.

Keep the warm oranges and loaf crusts of the footage. Preserve the cobalt overshirt as the link between the person and the brand. Keep type free of shadows, glass panels, scrims and gradient backgrounds. Blend only the outside edge of the footage into the solid stage. Leave the negative space for copy quiet.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
4. TYPOGRAPHY
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Use Newsreader regular and italic at weight 400 for the cinematic headings, closing statement and note titles. Use Funnel Display for the wordmark and functional section headings. Use Funnel Sans weights 400, 500 and 600 for body copy, prices and controls. Instrument Serif Italic can remain in short product-section accents. Use the supplied local WOFF2s with swap, Georgia and Arial fallbacks.

Set the desktop film headline at .94 line height, −.039em tracking. Measure at 100px when fonts are ready and on resize. Scale its measured width to 94.8% of the viewport. Cap at 19vw and 19svh for the opening or 21.5svh for captions. Keep the baseline close to the lower edge with room for descenders. Make emphasis a change of typeface style and colour, never a moving underline.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
5. OPENING EXPERIENCE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Start on the deep pine of the grocer’s painted wall. Use a full-bleed photographic scene immediately below the compact navigation, aligned with the bottom edge. Place a woman with a high puff of curls, gold hoops, cobalt overshirt and white top in the right third. She reads a blue phone while holding a kraft bag with baguettes, oranges and herbs. Behind her are peaches, flowers and green-painted timber. Preserve the dark left side.

Light her from the upper right like a candid late-afternoon 35mm food commercial. Keep the hand, screen edge, bag and face visible together. Show the poster immediately while the opening loop loads.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
6. HEADER AND NAVIGATION
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Keep a lightweight bar above the sticky story. Use clamp(20px, 2.4vw, 40px) horizontal padding and an 84px desktop height. Left-align the original mark with the 32px wordmark. Link to #top.

Centre How it works, Stores, Home services, Pricing and FAQ, targeting #how, #stores, #services, #pricing and #faq. On the right, link the pale-blue “Early access ↗” pill to #join. Put “Skip story ↓” below the bar on the right, linking directly to #approach. Include a keyboard skip link to #how.

Use 250ms hover transitions. Switch to paper with ink text after the film. Do not invent account, app-download, phone or contact links.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
7. HERO COPY
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Top left, set a maple leaf beside “COMING SOON TO CANADA”. Below, in about 18em of measure at 16–22px and 1.43 line height, use this copy.

“Groceries from your local shop. A plumber for a leaky sink. Text Hey Dovo for both. No app needed.”

Place “Try a sample text” with a circular play symbol under the copy. Go directly to the interactive conversation in #how.

Anchor this display line across the foot.

“Your neighbourhood, *one text away.*”

Set the final three words in pale-blue italic. Place “Scroll to explore” to the right with a 1px by 44px line. Alternate its scale from .25 to 1 over 2.4 seconds from the top edge. Provide a separate pause control for the opening loop.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
8. OPENING ANIMATION
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Stack two muted inline copies of the five-second opening. Start the second at zero when the first has .75 seconds left. Raise the incoming layer’s opacity linearly over .6 seconds of decoded playback. Hold the outgoing frame until the next has data. Pause and exchange roles. Stop when hidden, offscreen or intentionally paused.

Lift each word inside a clipped line over 1.1 seconds, cubic-bezier(.16,.8,.2,1), staggered by .09 seconds. Start below the baseline by a full line plus the descender clearance. Fade the supporting copy, header and scroll cue in over .9 seconds after .6 seconds.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
9. INTELLIGENT TRACKING OVERLAY
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Place a transparent canvas above the opening. Match the exact crop of the playing video. Use seven boxes on desktop and three on phones. Select distinct points from the phone, phone case, bag, herbs, oranges, bread, peaches and crate. Exclude the face and any personal information.

Redraw at 40ms intervals. Choose a new point every 350–1500ms with a few pixels of variation. Use fine white outlines and translucent interiors. Sample the underlying image to 5 × 5, enlarge with smoothing disabled and centre a compact label. Mix four-decimal values between .3000 and 2.6000 with words such as “Text”, “Bread”, “Herbs” and “Order”. Join selected pairs with hairlines. These are illustrative annotations. Never call them accuracy scores.

Hold a static arrangement for reduced motion. Remove the overlay with the opening title.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
10. SCROLL-CONTROLLED CINEMATIC FILM
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Build a 1300svh track containing one sticky 100svh stage at top zero, clipped on all sides. Use 12 viewport heights of travel. Scroll in either direction to control the same silent 30-second timeline. The first frame matches the opening portrait.

Use the supplied composite film. The moving shopper comes from the eight-second HappyWan source, with a separately rendered camera path through the street, foliage and bakery window. Preserve the motion of the person, changes of depth and physical framing of the final reveal. Avoid replacing this sequence with CSS enlargement of a still.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
11. CINEMATIC STORYBOARD
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

SCENE 01 — THE FIRST TEXT · 0–6 seconds

Begin on the phone and grocery bag. She reads, shifts her gaze and smiles. The text tracking marks subside. Start the move backwards.

“Hey Dovo, can I get bread and oranges tonight?”

Display “The first *text.*”

SCENE 02 — THE LOCAL MATCH · 6–12 seconds

Reveal flower buckets and fruit crates outside the shop. Keep the same woman and clothing. The produce explains what matched.

“Dovo checks nearby shops that are open and have what you need. Ask for the fastest or the cheapest.”

Display “Just around *the corner.*”

SCENE 03 — THE QUOTE · 12–18 seconds

Show more of the grocer’s display, the pavement and the striped awning. Let the shopper become one person in a wider scene.

“See what the shop charges, delivery at cost and the flat $2.50 fee. Nothing happens until you say YES.”

Display “One clear *price.*”

SCENE 04 — THE DELIVERY · 18–24 seconds

Bring the blue bicycle and tree-lined sidewalk into view. Follow the uninterrupted camera move into the near side of a serving window. Use the bike as a visual cue. A real courier is never implied to be on screen.

“Pay by wallet or secure link. Dovo texts you as your groceries travel from the shop to your door.”

Display “On the *way.*”

SCENE 05 — THE NEIGHBOURHOOD · 24–30 seconds

Finish inside a bakery. Bread, a cup of coffee, brass fittings and a warm timber counter now frame the shopper across the street. Let her remain visible through the window.

“Next time the kitchen tap leaks, text the same number for a licensed local plumber.”

Display “A whole *neighbourhood.*”

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
12. SCROLL ENGINE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Let H be the sticky stage height. Let s be scroll distance from the track start. Compute p = clamp((s − .12H) / (11.88H), 0, 1). Target time is 30p. At .12H show the beginning, at 6.06H show 15 seconds and at 12H hold the end.

Over the opening .12H fade the loop into the first decoded film image. Slide the clipped title down by 110% over .55H. Fade the intro copy and cue. Grow the covered frame by its final 2.5% during the first 2.4 seconds using smoothstep.

Ease with 1 − .86^(dt/16.667) in requestAnimationFrame. Use direct progress for reduced motion. Cap seeks just before the end of the last GOP so browsers never hang on the terminal sample. Keep only the most recent requested position and one in-flight seek. Draw decoded images to canvas. Retain the last good image during decoding. Make all overlays use decoded time. On an error, keep the poster and map captions to scroll directly.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
13. CAPTION TRANSITIONS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Use these windows for the visible copy. The six-second scene directions describe the camera action.

| Film time | Display line |
| --- | --- |
| 3.2–8.4s | The first *text.* |
| 8.4–13.8s | Just around *the corner.* |
| 13.8–19.2s | One clear *price.* |
| 19.2–24.6s | On the *way.* |
| 24.6–30s | A whole *neighbourhood.* |

In each window let u = (t − start)/(end − start). Enter between 6% and 22%, hold through 83% and exit between 83% and 95%. Use cubic ease-out for the clipped line and move the small paragraph 14px as it fades. Omit the final exit. Keep the last line visible until covered. Offer five accessible chapter controls with the current one visibly longer. Going back must reverse the same transitions.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
14. TRANSITION INTO THE PRODUCT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Introduce two transparent banks of photographic market produce. Fill the near layer with kale, citrus and oranges, the far layer with parsley and herbs. Anchor them at the start of the cobalt section. Keep their central dip low enough to frame the shop.

Use max(112vw, 1100px) for the front, raised 52%. Use max(140vw, 1400px) for the mirrored back, raised 70% at .92 opacity. Drift them by 9vh and 22vh respectively per viewport of distance. Clip horizontal overflow. On phones scale them to 160vw and 185vw. Remove drift for reduced motion.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
15. BRAND STATEMENT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Settle on cobalt. Place “THE HEY DOVO APPROACH” above the statement in Newsreader at clamp(36px, 5.6vw, 92px), 1.02 line height and −.015em tracking.

“One number for the people who keep *home running.*”

Under one fine rule, use three unboxed editorial columns.

I — “Use your own words.” Text a list, send a repair photo or describe the job on a call. Switch between English and French.

II — “Keep it local.” Compare nearby shops and trades by travel time. Ask for the best price or name a favourite.

III — “You get the last word.” Check price and timing, reply MORE or YES, or request a person with AGENT.

Reveal each element once from 28px below over one second at 20% intersection. Add a readable five-chapter transcript.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
16. INTERACTIVE SAMPLE CONVERSATIONS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Return to paper. Set “Start with *‘Hey Dovo.’*” beside an interactive message thread labelled “Demo only”. Adapt the sample-call role in Autoit to Dovo’s text-first experience. Use no fabricated voice recordings or phone number.

01 — Groceries. Ask for plantain, rice, onions and bread. Show two example stores. Corner Market is $24.91 + $6.50 delivery + $2.50 = $33.91. Green Grocer is $22.40 + $7.25 + $2.50 = $32.15.

02 — Plumbing. Ask for a kitchen sink repair. Compare two licensed providers. Call-out fees of $85 and $70 become $87.50 and $72.50 after the fee. Explain that repairs are quoted separately.

03 — Bakery. Request two baguettes and six croissants. Compare $23.20 + $5 + $2.50 = $30.70 with $20.75 + $6.25 + $2.50 = $29.50.

Use fictional providers and clearly identify prices as illustrative CAD. Keep every request local.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
17. PRODUCT SHOWCASE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Make the message exchange itself the product demonstration. Pair a large phone-like thread with four selectable numbered states.

01 Text what you need. “Send text” reveals the two example matches.
02 Pick a local match. Choosing a provider updates the quote.
03 Review your quote. Show the itemization. “Change” returns to the available matches. “YES” includes the current total.
04 Get updates by text. Show sample fulfillment and an explicit no-payment notice. Offer Start over and Try another.

“Read the full example” opens a large dialog using the same selected provider and price. Allow Escape, close and focus return. Switching scenario clears any prior choice. No pretend admin dashboard, real payment, customer address or vendor account.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
18. SERVICES AND CONNECTIONS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Use paired editorial photographs with 5:4 framing. Show the existing photos of local grocers and a tradesperson. Name local bakeries, halal butchers and African, Caribbean and Asian markets. “Try a grocery order” selects Groceries. For “A leaking sink? *Send a photo.*” cover plumbers, electricians, handypeople and cleaners. “Try a home repair” selects Plumbing.

Explain delivery through DoorDash Drive or Uber Direct. Cover text, RCS, WhatsApp, calls, wallet and PIN, one-time card link, Apple Pay and Google Pay as described on the public site. Explain these as service information. The prototype has no payment or messaging integration.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
19. PRICING AND FAQ
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Set “See the total. *Then say YES.*” on cobalt. Use three ruled rows. Service fee per order $2.50. App and subscription $0. Delivery at cost. Keep the store or pro’s own price distinct.

Follow with “Run a shop or *work a trade?*” and six illustrative portraits. Preserve no listing fee, 5% commission on product orders and 8% on service jobs. “Join as a business” selects Store or trade at #join.

Use accessible disclosures covering Canadian availability, contacting Dovo, nearby matches and MORE, secure payment options, delivery, AGENT handoff and Hey Dovo’s stated Canadian data policy. Preserve coming-soon language and avoid unsupported commercial claims.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
20. FINAL CALL TO ACTION
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Return to pine with a large three-bar mark and “Let’s bring Dovo to *your city.*” Link back to the sample. State that the list is free and no card is required.

Use Household and Store or trade modes. Collect the name or business name, email or Canadian phone, city, and affirmative permission for launch updates. Include an editable city for Somewhere else. Preserve the public city options. Validate both client and server. POST JSON to /api/waitlist. Normalize contact values and store consent time. Suppress duplicate role, contact and city combinations. Announce success only after storage. Keep entries available on failure. Tell offline visitors that saving requires the server.

Finish with the Hey Dovo wordmark, business, pricing, FAQ and back-to-top links, illustrative image credits, AI disclosure, currency and launch status.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
21. MOBILE EXPERIENCE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Below 921px use a menu button with aria-expanded. Support link selection, outside click and Escape. At 760px and below in portrait, move the copy to 84px from the top, 15px and 26ch. Use 14px on the smallest handsets. Hide the scroll cue. Keep Skip story available. Use three tracking squares. Use the dedicated moving portrait crop so phone, face and groceries stay together.

Set the mobile title across deliberate lines. Fit “neighbourhood,” to the narrowest viewport without cropping its comma. Use about 14–15vw with a height cap. Stack the editorial columns and the demo. Recompute the frame on orientation changes. Load the smaller clip on first touch or scroll.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
22. ACCESSIBILITY AND PERFORMANCE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Support keyboard controls, semantic headings, labelled fields, live feedback, focus return, visible focus and a skippable intro. In reduced motion disable autoplay, parallax, opening animation and eased travel. Keep the manual play control, a static overlay and a transcript on paper-equivalent contrast.

Preload the poster before fetching the full film. Use local same-origin assets, inline playback and short keyframe intervals. Stop background playback when hidden. Maintain a clear route to the product when video decoding is unavailable. Preserve security headers. Keep private data and server internals outside the public asset list.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
23. ASSET CREATION
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Use the files in the handoff.

• assets/opening.jpg — campaign portrait.
• assets/loop.mp4 — five-second, muted 24fps opening.
• assets/street.mp4 — 30 seconds, 1280 × 720, 24fps, 720 frames.
• assets/portrait.mp4 — responsive 592 × 640 moving crop of the same film, designed to occupy the central band of a phone screen.
• assets/produce.webp and assets/herbs.webp — two independent transparent foreground layers.
• assets/favicon.svg, inline mark, local WOFF2 fonts, two section photos and six portraits.

The supplied full-HD master is a composite. Its live-action source is the earlier eight-second AI-generated shopping scene. The wider street and bakery use generated photographic plates at distinct depths. The moving performance repeats within the shot.

For a future native 30-second replacement, use this image-to-video direction.

“Use the supplied shopper portrait as frame one and match the final bakery-window composition. Make one unbroken 30-second backwards dolly in Toronto’s late afternoon. Hold three seconds as the woman reads her phone and smiles. Keep her cobalt overshirt, high puff, hoops, hand positions, kraft bag, baguettes and oranges consistent. From seconds 3–12 reveal the flowers and wooden fruit crates. At 12–18 uncover the green striped awning and full shop. Continue past the bicycle and pavement into an open bakery serving window by second 24. Bring the brass fittings, croissant, cup and bread basket past the lens. Settle behind the counter at 30 seconds. Keep the shopper visible through the window. Give the plants, hands and fabric natural secondary movement. Protect the shaded upper-left copy area. No cuts, visible text, graphic overlays, speech or music.”

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
24. FINAL ACCEPTANCE CHECKS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

1. Verify the authentic mark, opening portrait and three key brand colours.
2. Pause and resume the opening. Watch a full crossfade and verify that no audio starts.
3. Check that the pixel patches match the objects, avoid faces and update at varied intervals.
4. Seek to 5.5s, 11s, 16s, 22s and 27.4s. Verify the correct image, paragraph, display line and chapter control at each.
5. Reverse to 11s. Verify the earlier scene and copy. Jump to the end and verify that the bakery remains visible under the foliage.
6. Test direct links, Skip story, the five chapter controls and keyboard navigation.
7. Compare both choices in each demo. Change provider, confirm a sample, inspect the transcript and reset.
8. Check $2.50, $0, delivery at cost and both commission rates.
9. Test valid and invalid signup, custom city, consent, duplicates, server failure and offline behaviour using fictional data.
10. Check 320px, 375px, 390px, 430px, tablet, short landscape and desktop widths. Inspect every title for clipping and overlap.
11. Verify reduced motion, a blocked film and a slow initial decode.
12. Deliver the opening, each chapter, the transition, demo, phone and final CTA screenshots plus the standalone HTML, film and source archive. Leave the original site and production branch untouched.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
FINAL CREATIVE DIRECTION
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Start with a person looking at her phone. End with a street full of people she can reach. Make the visitor remember the blue shirt, the oranges, the widening view and the simple act of sending a text.

Make it feel unmistakably Hey Dovo.
