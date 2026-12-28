<!-- version: 2.105.10 -->
The wall tablet decodes. The new diagnostic log caught the culprit on the iPad's first flush: the camera was up, 1080p at 30 fps, and the decoder died at compile time half a second later - the app's own Content Security Policy said script-src 'self', and WebKit refused to instantiate the WebAssembly module under it. The policy now also names wasm-unsafe-eval, which allows compiling a fetched WebAssembly module without opening eval for JavaScript.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.10