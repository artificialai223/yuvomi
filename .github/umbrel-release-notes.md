<!-- version: 2.105.2 -->
A quick fix for the barcode scan's confirmation beep: in some browsers the scan dialog's audio context started suspended, so the dialog stayed silent after recognising a code. It is now woken when the dialog opens and re-primed by its buttons, and the beep rings after every recognised code.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.2