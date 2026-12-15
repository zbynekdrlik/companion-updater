## vdisplay Simple

Picks the NDI source a **vdisplay** box shows on its HDMI output (the vstack program display service, e.g. on the Besiedka PC), and shows what plays.

**Connection settings:** vdisplay host (a DNS name such as `besiedka.lan`, without `http://` or a port), port (default `8790`), and the screen (the HDMI connector key, e.g. `HDMI-A-1`). An empty screen means every screen of the box; the variables then show the first enabled one.

**Actions:**

- **Set NDI source**: the exact NDI name, picked from the sources the box sees now or typed. `(default)` means the fleet default source. The connection's screen, unless the action names one.
  - Only `video.ndi_source` changes; the rest of the box's settings stay as they are.
  - If someone else changed the settings at the same moment, the module reads them again and retries.
  - When several presses come quickly, the last one wins.
  - The picture switches after vdisplay finds the source, up to about 10 s.

**Variables:** `activeSourceName` (the NDI source playing now, `-` when none), `configuredSource`, `connected` (`yes`/`no`), `screen`, `health` (`ok`/`warn`/`bad`), `problems` and `version`.

**Feedback:** **NDI source is playing**: true when the screen plays that source now.

The connection status is green when vdisplay reports health ok, yellow with vdisplay's problems when it does not, and red when the box does not answer.
