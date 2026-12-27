<!-- version: 2.105.4 -->
The barcode scan no longer leans on the browser's native barcode detector. The handover from the native detector to the bundled engine re-attached the camera stream to the already-running video and waited for a playing event that never came: the phone stopped scanning after three seconds with an error toast, and the wall iPad - with no native detector at all - showed the camera but decoded nothing. Every frame is decoded by the bundled zxing engine on every platform now, on the scan's own frame timer, covering every 1D and 2D format it knows. A camera that never delivers pixels still reports after about three seconds, and the dialog offers the manual-entry field.

There is nothing to prepare for this update, and the database keeps its structure.

Full release notes are available at https://github.com/artificialai223/yuvomi/releases/tag/v2.105.4