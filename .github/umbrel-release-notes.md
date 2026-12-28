<!-- version: 2.105.13 -->
A second pair of eyes for the wall tablet. The frame dumps settled it: the tablet's front camera defocuses the printed digits below what zxing needs, while a phone scans the same code. A confirmed scan now harvests its HRI digits as glyph templates and posts them to the server, which merges them into a rescue pool; when the scan gives up, the modal reads the digits itself against that pool - bar band, glyph shapes, check-digit repair - and a hit lands in the confirm form. A miss falls back to the manual entry with a tip: hold farther, more light.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.13