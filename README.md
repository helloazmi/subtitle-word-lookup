# Subtitle Word Lookup (SVT Play)

Click a word in an SVT Play subtitle and see its meaning from online dictionaries.

## Install (dev)
1. Open `chrome://extensions`, turn on **Developer mode**.
2. **Load unpacked** → pick this folder.
3. Reload any open SVT Play tab.

## Use
- **S** (or right-click the player): pause and make the subtitle clickable.
- **Click** a word → popup with the meaning.
- **Shift+click** another word → look up the phrase between them (e.g. *ge upp*).
- **Esc** or **S** again: close and resume.

## How it works
- SVT Play renders subtitles as DOM text in `[data-rt="subtitles-container"]`
  (fallback: the `<video>`'s text track cues).
- Lookup mode draws a clickable copy of the subtitle on top and hides the original.
- Lookups (in `background.js`, since SVT's CSP blocks cross-site fetches from the page):
  1. **Folkets lexikon** `folkets-lexikon.csc.kth.se/folkets/service?lang=sv&interface=en&word=…`
     (HTML; handles regular inflections like *huset* → *hus*).
  2. **Wiktionary** `en.wiktionary.org/api/rest_v1/page/definition/…` (JSON, `sv` section).
     If it says "past of gå" etc., the base form is looked up too (covers irregular forms like *gick*).
- The UI lives in a shadow DOM attached to the fullscreen element, so it also works in fullscreen.
