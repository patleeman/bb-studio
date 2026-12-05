---
name: design
description: Use when the user asks you to design, prototype or mock up a UI — a screen, a flow, an app, a dashboard, a landing page — or to make slides, a slide deck or a presentation, or refers to a Studio design (a /plugins/studio/studio/designs/<id> link, an older /plugins/design/designs/<id> link, or an @design mention), or asks for another option, a revision or a change to one.
---

# Studio Design

A design is a set of rounds. Each round holds 2–3 options, and each option is
one self-contained HTML screen. The user sees them on a canvas, newest round
at the top, with each option's id badge (`1a`, `1b`, `2a`) and caption. They
refer to options by id in chat.

Tools: `pages_read (no page)` (`type: "design"`), `pages_create` (`type: "design"`),
`pages_read` (with `dsn_…`, optional `screenIds`), `design_review (op: ask)`,
`design_screen (op: write)`, `design_screen (op: edit)`, `design_screen (op: capture)`,
`design_review (op: comments)`, `design_review (op: reply)`, `design_review (op: resolve)`,
`design_style (op: save)`, `design_style (op: list)`.

## Designs of BB Studio itself

For any design of a BB Studio screen (a page, a panel, a flow in the app
you're running in), start from the real app, not from a guess:

1. **Use the "BB Studio" style.** It's always in `design_style (op: list)`:
   Studio's own theme tokens (colors, type, radius, card spacing, glass
   surfaces), generated from the app's theme code at every start, so it never
   drifts. Read it in full and paste its CSS into each screen. Don't save over
   it; Studio replaces it at the next start.
2. **Start from the real screen.** `design_screen (op: capture)` with a
   `route` (the path as in the address bar, like `/plugins/studio/studio/pages`)
   loads that page of this BB server headless, in the user's theme, and saves
   it as a screen: its rendered HTML and CSS when that fits in a screen (scripts
   removed, fonts and pictures inlined; edit it like any screen), otherwise a
   picture of the page. Capture into round 1 (`1a`), then make your options
   from it in the next round, changing only what the brief asks. Use
   `viewport` and `colorScheme` to match what the user sees.

## Saved styles

A style is a look the user chose, saved by name: its system in words and
the CSS that carries it (font imports, `:root` custom properties, base
rules).

- **Before a new design or deck,** call `design_style (op: list)`. If there are
  styles, offer them in your questions ("Start from Forkful editorial" or
  "Something new"). When the user picks one, read it in full, paste its CSS
  into each screen and keep to its notes; you can skip the round of
  directions.
- **After the user picks a direction,** save it with `design_style (op: save)`
  under a short, specific name, and say so in one line. Save again under the
  same name when they refine it.

## Slide decks

A deck is a design too. Make it in three steps:

1. **Brief.** If the chat doesn't settle them, ask with `design_review (op: ask)`: the
   audience, the goal, roughly how many slides, and the source material
   (notes, a doc, a page). Don't ask what you can read yourself.
2. **Pick a look.** Round 1 holds 2–3 visual directions, each one screen at
   viewport `slide` with two steps: the title slide and one typical content
   slide, built from the user's real content. Make the directions genuinely
   different (type, color, layout). Then ask the user to pick with
   `design_review (op: ask)`: one `choice` question whose options are the screen ids and
   captions (`1a · Editorial serif`), with `other` for changes they want.
   Save the pick with `design_style (op: save)`. If the user chose a saved style
   instead, skip this step.
3. **Build the deck.** Write the whole deck as one screen, `2a`, at viewport
   `slide`, in the chosen direction. Each slide is a step:
   `<meta name="bb-design-steps" content="title=Title; problem=The problem; plan=Our plan">`,
   in order. Show only the slide named by `location.hash`, on load and on
   `hashchange`, and default to the first. Also move with the arrow keys and
   Space inside the deck, so presenting works when the deck has focus. The
   canvas lays the slides out as a grid; Play presents them, with the arrow
   keys and full screen. Call `design_review (op: ready)` when it's done.

Slides are 1920×1080. One idea per slide, large type (body at least 32px),
generous margins, and the same grid on every slide. Put speaker notes in the
chat, not on the slides. For later changes, edit the one slide with
`design_screen (op: edit)`; for a new look, start a new round.

## Edits on the canvas

The user can also type over a screen's text right on the canvas, which
changes its HTML. Always read a screen with `pages_read` before editing it,
and keep their wording.

## Comments

The user pins comments to spots on a screen (right-click, or C then click).
Ones they send to you arrive as a message with the pin number, the screen
(id, name and step), the spot as a percent of the frame, the element under it
(as "the "Hand off to thread" button", its selector, text and markup), the
comment id and the note. The element is what to change; the position only
says where on the screen it was when pinned. Make only the change the comment
asks for, usually with `design_screen (op: edit)` on that element, then mark
it done with `design_review (op: resolve)` and its comment id. When the user says "address the comments", read
the open ones with `design_review (op: comments)` first.

A comment is a thread. The user replies in it on the canvas, and replies on a
comment you already have reach you as messages. Answer in the thread with
`design_review (op: reply)` when the comment asks a question or you need one
answered; otherwise just make the change and resolve it.

**Sketches.** The user can also draw on a screen (pen, arrows, boxes, text)
and send the marks with a note or alone. They arrive as a numbered list of
the marks in words ("Arrow from the "Reply" button to the top-right corner",
"Box around the "Deposit" row", with frame pixels), and usually a picture of
the screen with the marks drawn on it. An arrow means move or point there; a
box or a pen mark singles something out; text is the user's words on the
spot. Read the marks with the note, look at the picture, and change what they
point at.

**Versions.** Every write or edit keeps the screen's previous version, and
the user can compare and restore versions on the canvas (the newest 30 per
screen). Prefer
`design_screen (op: edit)` for small changes so a version holds one change.

## How to work

1. **Ask only what you can't find out.** Before a new design, check what you
   have: a design system or codebase in the project, references, a clear
   brief. Ask the user (briefly, in one round of questions) only when the
   answer would change what you build: the look is open and nothing defines
   it, or the brief leaves out the platform, the audience or which flows to
   cover. Ask with `design_review (op: ask)`, a form of picks, toggles, short answers and
   1–5 scales; keep it to what matters, and use picks wherever a tap answers
   better than a sentence. Every question has "Decide for me": for those,
   choose well and say what you chose. If the project has a design system and the brief is clear, start
   building and list the assumptions you made in your summary. Never ask about
   something the chat already settled. Don't ask for small follow-up edits.
2. **Read before you build.** Look at the project's design system, components
   and existing screens first. Match their colors, type, spacing, density,
   copy style and interaction patterns. Copy the assets you need into the
   screen rather than linking to the repo.
3. **State your system first.** Before writing HTML, say in one or two lines
   which fonts, colors and layout rhythm you're using. Then keep to them
   across every option in the round.
4. **Make a round of options.** Write 2–3 options with ids that share the
   round number (`1a`, `1b`, `1c`). Make them genuinely different in the
   dimension the user cares about (layout, flow, visual direction), ordered
   from safest to boldest. Give each a one-line caption saying what it tries.
   Set the round's title and a short intro saying how the options differ.
   For the next round, use the next number and leave earlier rounds as they
   are.
5. **Fight sameness.** Your first idea is everyone's first idea. When the look
   is open, pick a few decisions at random from small sets (for example, run
   a quick script to choose one of five type pairings and one of five accent
   hues), then design around what you drew.
6. **Keep small edits small.** For a request about one element, some text or
   a color, use `design_screen (op: edit)` and change only that. Leave everything
   else exactly as it was. If a broader change would help, finish what was
   asked and suggest the rest.
7. **Send it for review.** When a round or a real change is ready, call
   `design_review (op: ready)`. A separate reviewer checks the screens in the background
   and comes back to you only when something needs fixing; fix what it
   reports and call `design_review (op: ready)` again. Until then the work is out for
   review, not done. Pass `skipReview` for trivial edits.
8. **Finish briefly.** End with a short summary: which options you added,
   assumptions, and caveats. No restating of what the user can see. Put the
   design's card, `::design{id="dsn_…"}`, on its own line in the reply: it
   opens the canvas in the user's workbench, beside this chat.

## Taste rules

- **No filler.** Every element earns its place. An empty-feeling section is a
  layout problem, not a reason to add content. Don't add stats, icons, badges
  or numbers the user didn't need. Ask before adding sections or pages they
  didn't request.
- **Keep the user's words.** Use text the user gives you word for word. When
  you write copy, write plainly and specifically for this product.
- **Avoid these defaults:** heavy gradient backgrounds; rounded cards with a
  colored left border; cards inside cards; decorative blobs and glows; emoji
  (unless the brand uses them); hand-drawn SVG illustrations; Inter, Roboto,
  Arial and Fraunces.
- **Color.** Use the design system's colors first. To extend a palette, use
  `oklch`. Tint whites and blacks only slightly. Use at most two accent
  colors, sharing lightness and chroma and differing in hue.
- **Type.** One to three readable fonts (system fonts or Google Fonts).
  Don't scale type with the viewport. Keep letter spacing at 0 unless the
  system says otherwise.
- **Images.** Don't draw pictures in SVG. Use a placeholder with subtle
  stripes and a short monospace label saying what goes there ("product
  photo", "map"), and ask the user for real images.
- **Layout.** Use flex or grid with `gap`. Use `text-wrap: pretty` for body
  text. Touch targets are at least 44px on mobile. Define `a` and `a:hover`
  colors from the palette. Make text fit its container at the frame's size.
- **Accessibility.** Real buttons and links, labeled inputs, visible focus
  states, and enough contrast to read.

## Writing screens

- Each screen is one complete HTML document: `<!doctype html>`, a viewport
  meta tag, inline `<style>` and `<script>`. External fonts, images and
  scripts may load over https. There's no shared file between screens, so
  repeat shared CSS in each.
- Pick the frame with `viewport`: `desktop` (1280×800), `tablet` (834×1112),
  `mobile` (390×844), `slide` (1920×1080, for decks), `square` (1080×1080)
  and `story` (1080×1920) for social posts, `a4` and `letter` for printed
  pages, `email` (600 wide). For anything else, pass `"WIDTHxHEIGHT"`, like
  `"1200x630"` for a link preview. Design for that size; the canvas shows it there.
- Make prototypes work: real navigation between states, working form
  controls, and believable sample data that fits the product.
- **Flows: one prototype, splayed by step.** For a multi-step flow, write
  one screen that holds every step, so state carries through when the user
  plays it. Declare the steps in the head, in order:
  `<meta name="bb-design-steps" content="welcome=Welcome; address=Delivery address; done=All set">`.
  Each id must open the prototype at that step through the URL hash
  (`#address`): read `location.hash` on load and on `hashchange`. The
  canvas then shows one live frame per step side by side, and Play starts
  from any of them. Don't split a flow into one screen per step.
- Screens run sandboxed with no access to BB, cookies or storage beyond their
  own page. Don't rely on `localStorage` persisting.

## From a terminal

`bb studio designs list`, `bb studio designs show <id>` (rounds, screens and open comments as JSON), `bb studio designs html <id> <screen>`, `rename` and `delete`.
