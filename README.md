# MetaScrub

Remove AI metadata from images, entirely in the browser.

MetaScrub strips C2PA Content Credentials, XMP, EXIF, IPTC (including the
`trainedAlgorithmicMedia` Digital Source Type), PNG text chunks such as Stable Diffusion prompts,
comments, ICC profiles and trailing data from **JPEG, PNG and WebP** files. It's a static site
with no build step, no dependencies and no server.

## Features

- **Lossless**: the file is parsed into its segments and chunks, metadata blocks are dropped, and
  the compressed image data is copied byte for byte.
- **Removes everything by default**: keeping the color profile or orientation tag is opt-in.
- **Verified**: every output is parsed again and rejected if anything removable is left.
- **AI marker report**: shows what was found (C2PA, IPTC AI source type, Firefly, OpenAI,
  Midjourney, Stable Diffusion, Google, and others).
- **No traces**: the Content Security Policy blocks all network requests (`connect-src 'none'`).
  The page uses no cookies, storage or analytics. ZIP entries use a fixed 1980 timestamp. Random
  output file names are the default.
- Batch processing, drag and drop, paste, and download all as a ZIP.
- Optional re-encode mode. AVIF, GIF and BMP are always re-encoded to PNG.

## Limits

Metadata removal doesn't affect invisible pixel watermarks (for example SynthID) or
classifier-based detection. Platform rules and local laws on disclosing AI content still apply.

## Run locally

The CSP uses `'self'`, so serve the folder over HTTP rather than opening the file directly:

```sh
npx serve .            # or: python -m http.server 8000
```

## Tests

```sh
node --test test/scrub.test.js
```

## Deploy to GitHub Pages

1. Create a new repository on GitHub and push this folder to it:
   ```sh
   git init
   git add .
   git commit -m "MetaScrub"
   git branch -M main
   git remote add origin https://github.com/<you>/<repo>.git
   git push -u origin main
   ```
2. In the repository, go to **Settings → Pages → Build and deployment**. Choose
   **Deploy from a branch**, then **main** and **/ (root)**, and save.
3. After a minute the site is live at `https://<you>.github.io/<repo>/`.

## Project layout

```
index.html        page markup
css/style.css     styles (light + dark)
js/scrub.js       format parsers and stripping (works in the browser and Node)
js/zip.js         minimal ZIP writer
js/app.js         UI
test/             Node tests
```
