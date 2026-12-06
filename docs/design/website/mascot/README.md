# Dovo the dove (D-155)

The website's mascot: a chubby carrier dove in lilac-grey felt with peach cheeks, a coral beak and
feet. One character in different outfits for each job (the waving pose wears its lime messenger bag). It replaces the
photographs and line drawings on the landing page (D-065, D-071); the wordmark and the three-pill
mark stay as they are.

## Files

- `concepts-v1.webp`: the concept sheet the owner chose from (a dove, a speech-bubble creature and a
  paper-bag creature). The owner picked the dove on 2026-12-06.
- `poses-v1.webp`: the pose sheet, six poses of the same dove made from the concept sheet.
- The masters, six poses cut out of the pose sheet and the face, each on a transparent background (lossless WebP):
  `dovo-wave` (waving, with the bag), `dovo-grocer` (apron and grocery bag), `dovo-trades` (hard
  hat, tool belt, wrench), `dovo-texting` (holding a phone), `dovo-receipt` (pointing at a
  receipt), `dovo-flying` (carrying a paper grocery bag), and `dovo-avatar` (the face, cropped from
  `dovo-texting`, for the phone's header).

`apps/website/scripts/presize-images.py mascot` makes the served files in
`apps/website/public/images` (`dovo-<pose>-<width>.webp`); `apps/website/src/lib/photos.ts`
(`MASCOT`) lists them with their sizes.

## How they were made

Through Treg, endpoint `reapi.image-gen.gpt-image-2-5` (model `gpt-image-2.5-flare-official`),
quality medium, 1536 × 1024, two calls at about $0.008 each, on 2026-12-06. The endpoint is a reseller's; its commercial-use terms for the output are not recorded here yet (docs/PENDING.md). D-065 item 4 had named the owner's OpenAI account for generated images. The poses were cut out
by connected shapes on the transparent sheet (not by grid cells, which let the flying dove's wing
into the next pose).

1. The concept sheet:

   > Character concept sheet: three ORIGINAL mascot characters standing side by side, evenly spaced,
   > each with a soft contact shadow, on a plain warm cream background (#F7EFE3). Material: soft
   > needle-felted wool plush toys with visible fuzzy felt texture, gentle studio lighting, shallow
   > depth of field, cute and friendly, big glossy round eyes with white highlights. No text, no
   > letters, no logos, no hats, no berets.
   >
   > LEFT: a chubby round little dove (carrier pigeon) with a soft lilac-grey felt body, pale peach
   > cheeks, a tiny coral beak, stubby wings, wearing a small lime-green messenger bag strapped across
   > its chest with a folded paper note peeking out of the bag.
   >
   > MIDDLE: a rounded speech-bubble shaped creature made of off-white cream felt with a small tail at
   > its lower left like a chat bubble, big eyes, two stubby arms hugging a tiny brown paper grocery
   > bag with leafy greens and a baguette sticking out.
   >
   > RIGHT: a small creature shaped like a brown kraft paper grocery bag with a folded top edge, big
   > eyes on the front, a leafy green sprout growing from its top, wearing a tiny lime-green tool belt
   > with a little wrench.
   >
   > All three share the same felt craft style and similar size, like a toy family.

2. The pose sheet, with the concept sheet as the reference image and a transparent background:

   > Use ONLY the dove character on the LEFT of the reference image (ignore the other two). Keep it
   > exactly the same character: chubby round needle-felted wool dove, soft lilac-grey felt body,
   > darker lilac wing tips, pale peach cheeks, tiny coral beak and coral feet, big glossy black eyes
   > with white highlights, same proportions and fuzzy felt texture.
   >
   > Make a pose sheet of SIX poses of this same dove arranged in a neat grid, 3 across and 2 down,
   > evenly spaced with generous empty space between them so each can be cut out. Transparent
   > background, no ground, no shadows, nothing touching. Every pose the same size, full body
   > visible, facing mostly forward.
   >
   > Top row: (1) waving hello with one wing, happy, wearing its small lime-green messenger bag across
   > its chest; (2) wearing a small apricot-coloured felt apron, hugging a brown paper grocery bag
   > with leafy greens, a baguette and a plain white carton with no label; (3) wearing a small
   > sunny-yellow hard hat and a lime-green tool belt, holding a little grey wrench.
   > Bottom row: (4) holding a small plain smartphone in both wings and looking down at it happily,
   > the screen facing away from the viewer; (5) holding a short curled blank paper receipt and
   > pointing at it with the other wing, proud; (6) flying with wings spread wide, carrying a small
   > brown paper grocery bag by its handles in its feet.
   >
   > No text, no letters, no numbers, no logos anywhere. No hats other than the hard hat in pose 3.

## Rules

- An original character: nothing from another brand's mascot (the direction borrows twin.so's
  feel, never its character, outfits, typeface or footer).
- Decorative everywhere: empty `alt`, `aria-hidden`, never the only place a fact is said.
- New poses (for example cleaning, or a larger hero pose) come from the same reference sheet so the
  character stays the same. The Treg balance was nearly spent after these two calls.
