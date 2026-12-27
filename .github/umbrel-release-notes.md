<!-- version: 2.105.3 -->
Two fixes for the pantry barcode scan: a native detector that threw on every frame no longer blocks the bundled fallback decoder from taking over, and if even that fails the dialog offers the manual-entry field instead of dying quietly. The camera flip is now stored per account, so every member - the wall tablet included - keeps its own flip across sessions instead of falling back to the rear camera each time.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.3