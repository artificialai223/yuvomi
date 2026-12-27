<!-- version: 2.105.8 -->
The barcode scan swaps engines: the decoder is now zxing-cpp, compiled to WebAssembly. A frame it cannot read costs single-digit milliseconds instead of 50-100, and the C++ line scanners cross the whole frame at many angles, so a tilted, hand-held label decodes where the JS engine needed 90-degree retries and still missed. The engine ships with the app under its own address - a pantry on a LAN no longer needs the internet to scan.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.8