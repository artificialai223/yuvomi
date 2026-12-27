<!-- version: 2.105.7 -->
The barcode scan looks harder. It samples twice as many frames - every 125ms instead of 250 - and zxing's barcode readers now sweep every row of the frame instead of 25 rows around the middle, with a 90-degree retry for a code held sideways: a tilted, hand-held label near the edge of the view no longer slips between the scan rows. The confirmation fires sooner - about two fifths of a second of holding the barcode - and the diagnostics panel gained a decode-time counter, the number that says whether the decoder keeps up with the faster tick.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.7