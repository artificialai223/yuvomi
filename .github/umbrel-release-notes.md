<!-- version: 2.105.9 -->
The scan modal keeps a diary. The wall tablet's kiosk cannot open a console, and when the barcode scan went quiet - straight to the manual entry, no camera picture, no word about why - nothing recorded it. The modal now buffers what happens in a session and posts it to the server when the session ends: the decoder goes down, a code is confirmed, the dialog closes. The disk is the console - one line per flush in the data directory, rotated at 2 MB.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.9