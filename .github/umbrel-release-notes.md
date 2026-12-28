<!-- version: 2.105.12 -->
A frame dump for the wall tablet. The engine probes settled it: zxing-cpp decodes the frames it is handed, and the tablet still finds nothing in 178 of them while a phone scans the same code - so the question is what pixels actually reach the decoder. The scan modal now posts the exact frame it hands to the decoder as a PPM image: a "Dump frame" button in the field panel, plus an automatic dump on the first decode and when the scan gives up. The server writes them into the data directory as pantry-scan-frame-<n>.ppm and keeps the latest twelve.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.12