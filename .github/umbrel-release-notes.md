<!-- version: 2.105.1 -->
This update fixes the barcode scan on the iPad: the camera ran, but a native decoder that never finds a code blocked the fallback decoder, so nothing was recognised. After about three seconds of empty frames the bundled fallback decoder takes over, and barcodes are read in every browser.

The scan dialog also gains an "Enter code manually" button: the code can be typed and looked up by hand at any time, even while the camera runs.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.1