<!-- version: 2.105.11 -->
The wall tablet captures the barcode. With the decoder now alive, the log showed 178 decoded frames and still no finding while the panel's own canvas showed a crisp barcode: the decoder canvas used the readback-optimised 2D context. It now starts with a plain context and rotates through four capture strategies whenever a frame reads blank, reports the capture mode and pixel range in the panel and session log, and shows the decoder's exact frame. The camera tune also reads WebKit's numeric zoom and focusDistance capabilities, so the 2x zoom actually lands on the iPad, and logs the capabilities and applied settings.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.11