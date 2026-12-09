# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
Two audiences. Senders: employees and company admins who share confidential video (client previews, internal reviews) and need to know who watched it. Recipients: people outside the company, arriving from an invitation email, who must prove their address with a one-time code before watching.

## Product Purpose
SecureStream sends confidential video to anyone with accountability. Every viewer is identified, every view is measured, and a leaked copy can be traced to the person who leaked it. Success: a sender shares in minutes and trusts the trail; a recipient gets in with no account and no friction.

## Positioning
Per-recipient links, emailed one-time codes, and a watermark that carries the viewer's own email and the time across the picture while it plays. A generic video host cannot truthfully say a screen recording names its source.

## Operating Context
Upload goes to private storage; a processor transcodes to an HLS ladder (1080p/720p/360p) with poster and thumbnail. Companies sign in with their own identity provider (OIDC per email domain) or an emailed link. Plans: Free, Pro, Business, with seats, storage, minutes and share-link limits.

## Capabilities and Constraints
Visual and UX pass only: routes, API calls, auth and billing logic stay as they are. Self-hosted assets only (the nginx CSP has no font or third-party media origins; media-src allows 'self'). No new dependencies without a reason. Pricing figures are not shown on the public pages (they come from billing).

## Brand Commitments
Name: SecureStream. Calm, premium, editorial identity inspired in feel (not in assets) by claude.com. Must not reuse Anthropic's or Claude's name, logo, fonts, illustrations, copy or exact colours.

## Evidence on Hand
No customers, testimonials or benchmarks exist; none are shown. The landing page demo video is a real recording of this product (seeded dev data).

## Product Principles
- Accountability over secrecy theatre: show who, when and how far.
- The recipient never needs an account.
- Say only what the product does today.
- Tools stay quiet; the marketing pages carry the voice.

## Accessibility & Inclusion
WCAG AA contrast, keyboard-complete, visible focus, reduced-motion respected (video paused, no animation), light and dark schemes.
