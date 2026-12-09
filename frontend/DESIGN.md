---
name: SecureStream
world: warm-ink editorial (original)
---

# Design

## Mode
Public pages: Persuade. Signed-in app and admin: Operate (quiet, dense).

## Visual world
A reading-room at night: warm near-black ink, off-white paper text, one small amber accent that echoes the moving watermark. Serif display voice, plain sans for everything functional.

## Colour (OKLCH, warm hue ~70-85, never blue-black)
Dark (showcase): bg 16% / surface 20% / surface-2 24% / border 31% / text 94% / muted 70%. Light: paper 97.5% / surface 99% / border 88% / text 21%. Accent amber: dark oklch(80% 0.135 78), light oklch(48% 0.12 65). Accent is used only for links, focus, the brand mark, progress and the watermark; primary buttons are inverse (text colour fill).

## Type
Display: Instrument Serif 400, tight line height (1.02-1.1), -0.01em. UI/body: Hanken Grotesk variable. Both self-hosted woff2, font-display swap. App headings use the serif at modest sizes; labels and tables use the sans.

## Shape and depth
Radii 4px (controls) and 8px (cards, media). 1px borders, flat cards, no shadows except dialogs.

## Motion
None by default. A short colour transition on interactive states. The demo video pauses off-screen and under prefers-reduced-motion, where the poster shows instead.

## Components
Buttons: primary inverse, secondary outlined, ghost. Badges: outlined pills. Notices: full 1px border with tint. Plans: three flat cards, the featured one with a stronger border. FAQ: native details elements.
