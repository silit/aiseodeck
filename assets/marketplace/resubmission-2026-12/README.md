# The second resubmission, December 2026

What goes into Webflow's submission form for AI SEO Deck after the review of 30 November 2026 (ticket #1225904). `docs/listing.md` says which field each text goes into and what the other fields hold; `docs/resubmission-2-checklist.md` is the list that is ticked before Submit.

The files:

- `notes.txt`: the Developer notes (4,903 characters, all ASCII; the field takes 5,000). They start with the new scope justification, because the form hides its scope field while the scopes are unchanged, and then say why the last review read old files.
- `demo-video-scenes.json`: the scenes and captions of the demo video (42 scenes, 4 minutes 5 seconds, 1920 x 1080), built by `scripts/demo-video/build_stills.py` from captures of the live app and the testing site of 1 December 2026. The video is unlisted on YouTube: https://youtu.be/eY5kpZCPZ8w (it plays for a viewer who is not signed in; checked on 2 December 2026). Review point 3 is at 1:57 to 2:36, point 1 at 2:36, point 4 at 2:53 to 3:40.
- `review.zip`: the review ZIP of panel 2.1.1, the file for "Source map artifact". 143,545 bytes, SHA-256 `b13de270a7ed7bdc32d7743d0cd55ca2d36efa5a9f4aae257d273f579b9bac6e`. It holds the seven files of `bundle.zip` (139,517 bytes, SHA-256 `28d3d348930ca24c57f494c9641439b2dce98bf68e4e52283486e2d5d1ba6fdd`, published for internal testing on 1 December 2026) and a README that names both checksums. It is kept here so that it can be downloaded from a public address: `https://github.com/silit/aiseodeck/raw/main/assets/marketplace/resubmission-2026-12/review.zip`.

The long description and the access text are the ones of `../resubmission-2026-11/`; nothing in this build contradicts them. The five screenshots are the ones in `../screenshots/`, made again on 1 December 2026 from this build.
