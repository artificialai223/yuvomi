<!-- version: 2.105.6 -->
The barcode scan sees better at the wall. The stream now opens at 1080p, and a second and a half after it starts, one merged call asks the camera for everything it supports - continuous focus, up to 2x zoom, the focus distance, the frame rate, the native resolution - because WebKit only applies the extended constraints once the stream is running. The decoder follows the stream's resolution instead of decoding a stale canvas, and the confirmation window grew from two to six seconds, so a hand-held barcode still confirms across the wobble. An icon button left of the torch opens a diagnostics panel: a live mirror of the frame the decoder draws, the camera's settings, and the decode counters - a console for the wall tablet, which has no developer console of its own.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.6