<!-- version: 2.105.14 -->
The rescue learned from its own field log. The kiosk's frame dumps showed the harvest picking bar tails and shadow streaks as glyphs on a defocused label, and a tilted label fusing the digit row into one band. The engine now elects the digit band by glyph shape rather than ink density, slides a gate-sized window across fused bands, harvests only glyph-width digits, and logs its decision trail into the scan diagnostics - the next field failure is diagnosable without a frame dump.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.14